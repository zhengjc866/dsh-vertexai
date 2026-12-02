/**
 * Wire transports, SSE stream translators, error classification, endpoint probing,
 * and model discovery for Vertex AI & Agent Platform API.
 *
 * Every outbound request routes through {@link ProxyTransportManager} and attaches
 * mandatory {@link attributionHeaders}.
 *
 * @module dsh-vertex/transports
 */

import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import {
  attributionHeaders,
  CONTEXT_WINDOW_EXCEEDED_CODE,
  EMPTY_RESPONSE_CODE,
  isContextWindowExceededError,
  isQuotaExceededError,
  LlmError,
  QUOTA_EXCEEDED_CODE,
  type BuiltinLlmFailureCode,
  type ContentBlock,
  type FinishReason,
  type GenerateOptions,
  type LlmDiscoveredModel,
  type ProviderRequestId,
  type ReplayEnvelope,
  type StreamChunk,
  type TokenUsage,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm';
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment';
import { brandString } from '@deepseek-ai/dsh-brand';
import { idleWatchdog, timeoutOf } from '@deepseek-ai/dsh-timeout';
import { EventSourceParserStream } from 'eventsource-parser/stream';
import type { ResolvedVertexAuth } from './auth.ts';
import type { ResolvedVertexConfig } from './config.ts';
import {
  buildGeminiGenerationConfig,
  buildGeminiSafetySettings,
  buildGenerateContentPayload,
  buildInteractionsPayload,
  buildOpenAICompatPayload,
  defaultInteractionsInputFormat,
  isValidThoughtSignature,
  sanitizeSurrogates,
  type InteractionsInputFormat,
  type PreparedRequestContext,
  type VertexReplayBlock,
  type VertexReplayState,
} from './convert.ts';
import { normalizeGeneratedMediaType } from './images.ts';
import type { ProxyTransportManager, ResolvedProxyPolicy } from './proxy.ts';
import {
  DEFAULT_VERTEX_MODELS,
  estimateVertexCostUsd,
  resolveEffectiveApiMode,
  type VertexApiMode,
  type VertexGeneratedImageRecord,
  type VertexGenerateImageRequest,
  type VertexGenerateImageResponse,
  type VertexModelConfig,
  type VertexTestResponse,
  type VertexTestStep,
} from './shared.ts';

function vertexHostBase(location: string): string {
  const loc = location.trim() || 'global';
  return loc.toLowerCase() === 'global'
    ? 'https://aiplatform.googleapis.com'
    : `https://${loc}-aiplatform.googleapis.com`;
}

function baseHasVersion(baseURL: string): boolean {
  try {
    const pathname = new URL(baseURL).pathname;
    return /\/v\d+(?:beta\d*)?(?:\/|$)/.test(pathname);
  } catch {
    return false;
  }
}

function joinApiBase(baseURL: string | undefined, location: string, apiVersion: string): string {
  if (baseURL && baseURL.trim()) {
    const clean = baseURL.trim().replace(/\/+$/, '');
    return baseHasVersion(clean) ? clean : `${clean}/${apiVersion}`;
  }
  return `${vertexHostBase(location)}/${apiVersion}`;
}

export function buildEndpointUrl(
  mode: Exclude<VertexApiMode, 'auto'>,
  modelId: string,
  config: ResolvedVertexConfig,
  auth: ResolvedVertexAuth,
): string {
  const apiVersion = config.apiVersion;
  const location =
    config.location && config.location !== 'global'
      ? config.location
      : auth.location || config.location || 'global';

  if (mode === 'interactions') {
    const apiBase = joinApiBase(config.baseURL, location, apiVersion);
    if (auth.project) {
      return `${apiBase}/projects/${encodeURIComponent(auth.project)}/locations/${encodeURIComponent(location)}/interactions`;
    }
    return `${apiBase}/interactions`;
  }

  if (mode === 'openapi') {
    if (config.baseURL) {
      const clean = config.baseURL.replace(/\/+$/, '');
      if (/\/chat\/completions$/i.test(clean)) return clean;
      if (/\/endpoints\/openapi$/i.test(clean)) return `${clean}/chat/completions`;
      return `${clean}/chat/completions`;
    }
    if (!auth.project) {
      throw new LlmError(
        'dsh-vertex: Vertex Model Garden OpenAI-compatible endpoint requires a GCP project ID',
        'INVALID_CONFIG',
      );
    }
    const base = `${vertexHostBase(location)}/v1`;
    return `${base}/projects/${encodeURIComponent(auth.project)}/locations/${encodeURIComponent(location)}/endpoints/openapi/chat/completions`;
  }

  // generate-content
  const apiBase = joinApiBase(config.baseURL, location, apiVersion);
  if (modelId.startsWith('projects/') || modelId.startsWith('publishers/')) {
    return `${apiBase}/${modelId}:streamGenerateContent?alt=sse`;
  }
  if (auth.method === 'api-key') {
    return `${apiBase}/publishers/google/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse`;
  }
  if (!auth.project) {
    throw new LlmError(
      'dsh-vertex: Vertex generateContent requires either a GCP project ID (Service Account / ADC) or Express Mode API key',
      'MISSING_CREDENTIAL',
    );
  }
  return `${apiBase}/projects/${encodeURIComponent(auth.project)}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse`;
}

function mergeRequestHeaders(
  auth: ResolvedVertexAuth,
  config: ResolvedVertexConfig,
): Record<string, string> {
  return {
    ...config.headers,
    ...auth.headers,
    'content-type': 'application/json',
    accept: 'text/event-stream, application/json',
    ...attributionHeaders(),
  };
}

function classifyHttpFailure(status: number, bodyText: string, headers: Headers): LlmError {
  let detail = bodyText.trim();
  let googleStatus = '';
  try {
    const parsed = JSON.parse(bodyText) as { error?: { message?: string; status?: string } };
    if (parsed?.error?.message) detail = parsed.error.message;
    if (parsed?.error?.status) googleStatus = parsed.error.status;
  } catch {
    // keep raw text
  }
  const combined = `${googleStatus} ${detail}`.trim();

  const retryAfterRaw = headers.get('retry-after');
  let providerRetryAfterMs: number | undefined;
  if (retryAfterRaw) {
    const sec = Number(retryAfterRaw);
    if (Number.isFinite(sec) && sec > 0) {
      providerRetryAfterMs = sec * 1000;
    }
  }
  const requestIdRaw = headers.get('x-goog-request-id') || headers.get('x-request-id');
  const requestId = requestIdRaw ? brandString<ProviderRequestId>(requestIdRaw) : undefined;

  let code: BuiltinLlmFailureCode;
  if (status === 401 || status === 403 || googleStatus === 'UNAUTHENTICATED' || googleStatus === 'PERMISSION_DENIED') {
    code = 'AUTH';
  } else if (status === 429 || googleStatus === 'RESOURCE_EXHAUSTED') {
    code = isQuotaExceededError(combined) ? QUOTA_EXCEEDED_CODE : 'RATE_LIMIT';
  } else if (status === 400 && isContextWindowExceededError(combined)) {
    code = CONTEXT_WINDOW_EXCEEDED_CODE;
  } else if (status === 400 || status === 404 || status === 413 || status === 422) {
    code = 'INVALID_REQUEST';
  } else if (status >= 500) {
    code = 'SERVER';
  } else {
    code = `HTTP_${status}`;
  }

  return new LlmError(
    `Vertex API error (${status}${googleStatus ? ` ${googleStatus}` : ''}): ${detail.slice(0, 600) || `HTTP ${status}`}`,
    code,
    {
      status,
      ...(providerRetryAfterMs !== undefined ? { providerRetryAfterMs } : {}),
      ...(requestId !== undefined ? { requestId } : {}),
    },
  );
}

async function* iterateSseJson(
  response: Response,
  signal: AbortSignal,
  pulse: () => void,
): AsyncGenerator<Record<string, unknown>> {
  if (!response.body) {
    throw new LlmError('Vertex API returned empty response body', 'STREAM_CLOSED');
  }

  const sseStream = response.body
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(new EventSourceParserStream());
  const reader = sseStream.getReader();

  try {
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      pulse();
      const data = value.data?.trim();
      if (!data) continue;
      if (data === '[DONE]') break;
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch (err) {
        throw new LlmError(`Malformed SSE JSON chunk from Vertex API: ${data.slice(0, 200)}`, 'MALFORMED_RESPONSE', {
          cause: err,
        });
      }
      if (parsed && typeof parsed === 'object') {
        yield parsed as Record<string, unknown>;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function normalizeFinishReasonFromGoogle(reason: string | undefined, hasToolCalls: boolean): FinishReason {
  if (hasToolCalls && (!reason || reason === 'STOP')) {
    return { kind: 'tool-calls' };
  }
  switch (reason) {
    case undefined:
    case 'STOP':
      return { kind: 'stop' };
    case 'MAX_TOKENS':
      return { kind: 'max-tokens' };
    default:
      return {
        kind: 'error',
        failure: {
          message: `Vertex generation stopped with reason: ${reason}`,
          code: 'INVALID_RESPONSE',
        },
      };
  }
}

function extractInteractionsText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    let out = '';
    for (const part of value) {
      out += extractInteractionsText(part);
    }
    return out;
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
    if (obj.content !== undefined) return extractInteractionsText(obj.content);
  }
  return '';
}

function extractArgumentsChunk(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object' && Object.keys(raw as Record<string, unknown>).length > 0) {
    return JSON.stringify(raw);
  }
  return '';
}

export interface GeneratedImagePart {
  bytes: Uint8Array;
  mediaType: ReturnType<typeof normalizeGeneratedMediaType>;
  thoughtSignature?: string;
}

export interface SavedGeneratedImageResult {
  attachment?: ImageAttachmentRef;
  hostPath?: string;
  filePath?: string;
  fileName?: string;
}

export interface VertexUsageMeta {
  imageOutputTokens?: number;
}

export type OnGeneratedImage = (
  image: GeneratedImagePart,
) => Promise<SavedGeneratedImageResult | undefined>;

export interface VertexStreamHooks {
  onGeneratedImage?: OnGeneratedImage;
  onUsageMeta?: (meta: VertexUsageMeta) => void;
}

const MAX_IMAGE_REFERENCES = 14;
const DATA_URL_BASE64_RE = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/;

function decodeBase64Bytes(raw: string): Uint8Array | undefined {
  const cleaned = raw.replace(/\s+/g, '');
  if (!cleaned) return undefined;
  const buf = Buffer.from(cleaned, 'base64');
  return buf.byteLength > 0 ? new Uint8Array(buf) : undefined;
}

function extractInlineImageFromPart(part: Record<string, unknown>): GeneratedImagePart | undefined {
  const inline = (part.inlineData ?? part.inline_data) as Record<string, unknown> | undefined;
  let rawMime: string | undefined;
  let rawData: unknown;

  if (inline && typeof inline === 'object') {
    rawMime = typeof inline.mimeType === 'string'
      ? inline.mimeType
      : typeof inline.mime_type === 'string'
        ? inline.mime_type
        : undefined;
    rawData = inline.data;
  } else if (part.type === 'image') {
    rawMime = typeof part.mime_type === 'string'
      ? part.mime_type
      : typeof part.mimeType === 'string'
        ? part.mimeType
        : undefined;
    rawData = part.data;
  }

  if (typeof rawData !== 'string') return undefined;
  const bytes = decodeBase64Bytes(rawData);
  if (!bytes) return undefined;

  const sig = isValidThoughtSignature(part.thoughtSignature)
    ? part.thoughtSignature
    : isValidThoughtSignature(part.signature)
      ? part.signature
      : undefined;

  return {
    bytes,
    mediaType: normalizeGeneratedMediaType(rawMime),
    ...(sig ? { thoughtSignature: sig } : {}),
  };
}

function parseGoogleUsageMetadata(
  u: Record<string, unknown> | undefined,
): { usage: TokenUsage; meta: VertexUsageMeta } | undefined {
  if (!u) return undefined;
  const prompt = Number(u.promptTokenCount ?? 0);
  const cached = Number(u.cachedContentTokenCount ?? 0);
  const candidatesTokens = Number(u.candidatesTokenCount ?? 0);
  const thoughts = Number(u.thoughtsTokenCount ?? 0);
  const total = Number(u.totalTokenCount ?? prompt + candidatesTokens + thoughts);

  let imageOutputTokens = 0;
  const details = u.candidatesTokensDetails;
  if (Array.isArray(details)) {
    for (const item of details) {
      if (!item || typeof item !== 'object') continue;
      const d = item as Record<string, unknown>;
      if (String(d.modality ?? '').toUpperCase() === 'IMAGE') {
        imageOutputTokens += Number(d.tokenCount ?? 0);
      }
    }
  }

  return {
    usage: {
      inputTokens: Math.max(0, prompt - cached),
      outputTokens: candidatesTokens + thoughts,
      totalTokens: total,
      ...(cached > 0 ? { cacheReadTokens: cached } : {}),
      ...(thoughts > 0 ? { reasoningTokens: thoughts } : {}),
    },
    meta: imageOutputTokens > 0 ? { imageOutputTokens } : {},
  };
}

function formatSavedImageMarkdownLink(saved: SavedGeneratedImageResult): string | undefined {
  const rawPath = saved.filePath ?? saved.hostPath;
  if (!rawPath) return saved.fileName;
  const normalized = rawPath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/ /g, '%20');
  const label = saved.fileName || 'generated-image';
  return `[${label}](file:///${normalized})`;
}

async function emitGeneratedImageBlocks(params: {
  image: GeneratedImagePart;
  index: number;
  onGeneratedImage?: OnGeneratedImage;
}): Promise<{
  chunks: StreamChunk[];
  blockEntry: {
    index: number;
    kind: 'image' | 'text';
    text: string;
    thoughtSignature?: string;
    synthetic?: boolean;
  };
  savedLink?: string;
}> {
  const saved = params.onGeneratedImage ? await params.onGeneratedImage(params.image) : undefined;
  const savedLink = saved ? formatSavedImageMarkdownLink(saved) : undefined;

  if (saved?.attachment) {
    return {
      chunks: [
        { type: 'block-start', index: params.index, blockType: 'image' },
        { type: 'block-end', index: params.index, block: { type: 'image', attachment: saved.attachment } },
      ],
      blockEntry: {
        index: params.index,
        kind: 'image',
        text: '',
        ...(params.image.thoughtSignature ? { thoughtSignature: params.image.thoughtSignature } : {}),
      },
      ...(savedLink ? { savedLink } : {}),
    };
  }

  const fallbackText = savedLink
    ? `Generated image saved: ${savedLink}`
    : `Generated ${params.image.mediaType} image (${params.image.bytes.byteLength} bytes).`;
  return {
    chunks: [
      { type: 'block-start', index: params.index, blockType: 'text' },
      { type: 'text-delta', index: params.index, text: fallbackText },
      { type: 'block-end', index: params.index, block: { type: 'text', text: fallbackText } },
    ],
    blockEntry: {
      index: params.index,
      kind: 'text',
      text: fallbackText,
      synthetic: true,
      ...(params.image.thoughtSignature ? { thoughtSignature: params.image.thoughtSignature } : {}),
    },
  };
}

function buildCompanionImageSummaryChunks(
  index: number,
  savedLinks: readonly string[],
): { chunks: StreamChunk[]; text: string } {
  const label = savedLinks.length === 1 ? 'Generated image' : 'Generated images';
  const text = `${label}: ${savedLinks.join(', ')}`;
  return {
    text,
    chunks: [
      { type: 'block-start', index, blockType: 'text' },
      { type: 'text-delta', index, text },
      { type: 'block-end', index, block: { type: 'text', text } },
    ],
  };
}

/**
 * Stream from Agent Platform Interactions API (`/interactions`).
 * Supports both steps-based (`step.start` / `step.delta` / `step.stop` / `interaction.completed` / `steps`)
 * and legacy turns-based (`content.start` / `content.delta` / `content.stop` / `interaction.complete` / `outputs`) streams.
 */
async function* translateInteractionsSse(
  response: Response,
  options: GenerateOptions,
  signal: AbortSignal,
  pulse: () => void,
  hooks?: VertexStreamHooks,
): AsyncGenerator<StreamChunk> {
  interface ActiveBlockState {
    harnessIndex: number;
    kind: 'text' | 'reasoning' | 'tool-call' | 'image';
    text: string;
    thoughtSignature?: string;
    synthetic?: boolean;
    toolCallId?: ToolCallId;
    toolCallName?: string;
    toolCallArgs?: string;
    closed: boolean;
  }

  const blocksByContentIndex = new Map<number, ActiveBlockState>();
  const orderedBlocks: ActiveBlockState[] = [];
  const savedImageLinks: string[] = [];
  let nextHarnessIndex = 0;
  let interactionId: string | undefined;
  let usage: TokenUsage | undefined;
  let usageMeta: VertexUsageMeta | undefined;
  let completionStatus: string | undefined;

  const ensureBlock = (
    contentIdx: number,
    kind: 'text' | 'reasoning' | 'tool-call',
    meta?: { toolId?: string; toolName?: string },
  ): { state: ActiveBlockState; startChunk?: StreamChunk } => {
    const existing = blocksByContentIndex.get(contentIdx);
    if (existing && !existing.closed) {
      return { state: existing };
    }
    const harnessIndex = nextHarnessIndex++;
    const created: ActiveBlockState = {
      harnessIndex,
      kind,
      text: '',
      ...(meta?.toolId ? { toolCallId: brandString<ToolCallId>(meta.toolId) } : {}),
      ...(meta?.toolName ? { toolCallName: meta.toolName } : {}),
      ...(kind === 'tool-call' ? { toolCallArgs: '' } : {}),
      closed: false,
    };
    blocksByContentIndex.set(contentIdx, created);
    orderedBlocks.push(created);
    return {
      state: created,
      startChunk: {
        type: 'block-start',
        index: harnessIndex,
        blockType: kind,
      },
    };
  };

  const closeBlock = (state: ActiveBlockState): StreamChunk | undefined => {
    if (state.closed) return undefined;
    state.closed = true;
    let block: ContentBlock;
    if (state.kind === 'text') {
      block = { type: 'text', text: state.text };
    } else if (state.kind === 'reasoning') {
      block = { type: 'reasoning', text: state.text };
    } else if (state.kind === 'tool-call') {
      block = {
        type: 'tool-call',
        id: state.toolCallId ?? brandString<ToolCallId>(`call_${state.harnessIndex}`),
        name: state.toolCallName ?? 'unknown',
        arguments: state.toolCallArgs || '{}',
      };
    } else {
      return undefined;
    }
    return {
      type: 'block-end',
      index: state.harnessIndex,
      block,
    };
  };

  async function* emitInteractionImage(img: GeneratedImagePart): AsyncGenerator<StreamChunk> {
    const emitted = await emitGeneratedImageBlocks({
      image: img,
      index: nextHarnessIndex++,
      onGeneratedImage: hooks?.onGeneratedImage,
    });
    if (emitted.savedLink) savedImageLinks.push(emitted.savedLink);
    orderedBlocks.push({
      harnessIndex: emitted.blockEntry.index,
      kind: emitted.blockEntry.kind,
      text: emitted.blockEntry.text,
      ...(emitted.blockEntry.thoughtSignature ? { thoughtSignature: emitted.blockEntry.thoughtSignature } : {}),
      ...(emitted.blockEntry.synthetic ? { synthetic: true } : {}),
      closed: true,
    });
    for (const chunk of emitted.chunks) yield chunk;
  }

  async function* materializeStepOrContent(
    idx: number,
    item: Record<string, unknown>,
    closeAfter: boolean,
  ): AsyncGenerator<StreamChunk> {
    const itemType = item.type;
    if (itemType === 'user_input' || itemType === 'function_result') return;

    const inlineImg = extractInlineImageFromPart(item);
    if (inlineImg) {
      yield* emitInteractionImage(inlineImg);
      return;
    }

    if (itemType === 'text' || itemType === 'model_output') {
      const txt = extractInteractionsText(item.content ?? item.text);
      if (closeAfter && !txt) return;
      const { state, startChunk } = ensureBlock(idx, 'text');
      if (isValidThoughtSignature(item.signature)) state.thoughtSignature = item.signature;
      if (startChunk) yield startChunk;
      if (txt) {
        state.text += txt;
        yield { type: 'text-delta', index: state.harnessIndex, text: txt };
      }
      if (closeAfter) {
        const endChunk = closeBlock(state);
        if (endChunk) yield endChunk;
      }
      return;
    }

    if (itemType === 'thought') {
      const txt = extractInteractionsText(item.summary ?? item.content ?? item.text);
      const hasSig = isValidThoughtSignature(item.signature);
      if (closeAfter && !txt && !hasSig) return;
      const { state, startChunk } = ensureBlock(idx, 'reasoning');
      if (hasSig) state.thoughtSignature = item.signature as string;
      if (startChunk) yield startChunk;
      if (txt) {
        state.text += txt;
        yield { type: 'reasoning-delta', index: state.harnessIndex, text: txt };
      }
      if (closeAfter) {
        const endChunk = closeBlock(state);
        if (endChunk) yield endChunk;
      }
      return;
    }

    if (itemType === 'function_call') {
      const callId = typeof item.id === 'string' && item.id ? item.id : `call_${idx}`;
      const callName = typeof item.name === 'string' && item.name ? item.name : 'unknown';
      const { state, startChunk } = ensureBlock(idx, 'tool-call', { toolId: callId, toolName: callName });
      if (isValidThoughtSignature(item.signature)) state.thoughtSignature = item.signature;
      if (startChunk) yield startChunk;
      const argsStr = extractArgumentsChunk(item.arguments);
      if (argsStr) {
        state.toolCallArgs = (state.toolCallArgs ?? '') + argsStr;
        yield {
          type: 'tool-call-delta',
          index: state.harnessIndex,
          id: state.toolCallId!,
          name: callName,
          argumentsDelta: argsStr,
        };
      } else if (closeAfter) {
        yield {
          type: 'tool-call-delta',
          index: state.harnessIndex,
          id: state.toolCallId!,
          name: callName,
          argumentsDelta: '{}',
        };
      }
      if (closeAfter) {
        const endChunk = closeBlock(state);
        if (endChunk) yield endChunk;
      }
    }
  }

  for await (const event of iterateSseJson(response, signal, pulse)) {
    const eventType = event.event_type;

    if (eventType === 'interaction.start' || eventType === 'interaction.created') {
      const interaction = event.interaction as { id?: string } | undefined;
      if (interaction?.id) interactionId = interaction.id;
      continue;
    }

    if (eventType === 'error') {
      const errObj = event.error as { code?: string; message?: string } | undefined;
      const msg = errObj?.message || 'Agent Platform Interactions API returned an error';
      throw new LlmError(msg, isQuotaExceededError(msg) ? QUOTA_EXCEEDED_CODE : 'SERVER');
    }

    if (eventType === 'content.start' || eventType === 'step.start') {
      const idx = typeof event.index === 'number' ? event.index : orderedBlocks.length;
      const item = (eventType === 'step.start' ? event.step : event.content) as Record<string, unknown> | undefined;
      if (item) {
        yield* materializeStepOrContent(idx, item, false);
      }
      continue;
    }

    if (eventType === 'content.delta' || eventType === 'step.delta') {
      const idx = typeof event.index === 'number' ? event.index : 0;
      const delta = event.delta as Record<string, unknown> | undefined;
      if (!delta) continue;
      const dType = delta.type;

      if (dType === 'text') {
        const txt = extractInteractionsText(delta.text ?? delta.content);
        if (txt) {
          const existing = blocksByContentIndex.get(idx);
          if (existing && existing.kind === 'reasoning' && !existing.closed) {
            existing.text += txt;
            yield { type: 'reasoning-delta', index: existing.harnessIndex, text: txt };
          } else {
            const { state, startChunk } = ensureBlock(idx, 'text');
            if (startChunk) yield startChunk;
            state.text += txt;
            yield { type: 'text-delta', index: state.harnessIndex, text: txt };
          }
        }
      } else if (dType === 'thought_summary' || dType === 'thought') {
        const txt = extractInteractionsText(delta.text ?? delta.thought ?? delta.summary ?? delta.content);
        if (txt) {
          const { state, startChunk } = ensureBlock(idx, 'reasoning');
          if (startChunk) yield startChunk;
          state.text += txt;
          yield { type: 'reasoning-delta', index: state.harnessIndex, text: txt };
        }
      } else if (dType === 'thought_signature') {
        const sig = delta.signature;
        if (isValidThoughtSignature(sig)) {
          const existing = blocksByContentIndex.get(idx) ?? orderedBlocks[orderedBlocks.length - 1];
          if (existing) {
            existing.thoughtSignature = sig;
          }
        }
      } else if (dType === 'arguments' || dType === 'arguments_delta' || dType === 'partial_arguments') {
        const argsChunk = extractArgumentsChunk(
          delta.partial_arguments ?? delta.arguments_delta ?? delta.delta ?? delta.arguments,
        );
        if (argsChunk) {
          const callId = typeof delta.id === 'string' && delta.id ? delta.id : `call_${idx}`;
          const callName = typeof delta.name === 'string' && delta.name ? delta.name : 'unknown';
          const { state, startChunk } = ensureBlock(idx, 'tool-call', { toolId: callId, toolName: callName });
          if (isValidThoughtSignature(delta.signature)) state.thoughtSignature = delta.signature;
          if (startChunk) yield startChunk;
          state.toolCallArgs = (state.toolCallArgs ?? '') + argsChunk;
          yield {
            type: 'tool-call-delta',
            index: state.harnessIndex,
            id: state.toolCallId!,
            name: state.toolCallName!,
            argumentsDelta: argsChunk,
          };
        }
      } else if (dType === 'function_call') {
        const callId = typeof delta.id === 'string' && delta.id ? delta.id : `call_${idx}`;
        const callName = typeof delta.name === 'string' ? delta.name : 'unknown';
        const { state, startChunk } = ensureBlock(idx, 'tool-call', { toolId: callId, toolName: callName });
        if (isValidThoughtSignature(delta.signature)) state.thoughtSignature = delta.signature;
        if (startChunk) yield startChunk;
        const argsStr =
          extractArgumentsChunk(delta.partial_arguments ?? delta.arguments) ||
          (!state.toolCallArgs ? '{}' : '');
        if (argsStr) {
          state.toolCallArgs = (state.toolCallArgs ?? '') + argsStr;
          yield {
            type: 'tool-call-delta',
            index: state.harnessIndex,
            id: state.toolCallId!,
            name: callName,
            argumentsDelta: argsStr,
          };
        }
      } else if (dType === 'model_output') {
        const txt = extractInteractionsText(delta.content ?? delta.text);
        if (txt) {
          const { state, startChunk } = ensureBlock(idx, 'text');
          if (startChunk) yield startChunk;
          state.text += txt;
          yield { type: 'text-delta', index: state.harnessIndex, text: txt };
        }
      } else if (dType === 'image' || delta.inline_data || delta.inlineData) {
        const inlineImg = extractInlineImageFromPart(delta);
        if (inlineImg) {
          yield* emitInteractionImage(inlineImg);
        }
      }
      continue;
    }

    if (eventType === 'content.stop' || eventType === 'step.stop') {
      const idx = typeof event.index === 'number' ? event.index : -1;
      const state = blocksByContentIndex.get(idx);
      const stopStep = eventType === 'step.stop' ? (event.step as Record<string, unknown> | undefined) : undefined;
      if (state) {
        if (stopStep) {
          if (isValidThoughtSignature(stopStep.signature)) {
            state.thoughtSignature = stopStep.signature;
          }
          if (state.kind === 'reasoning' && !state.text) {
            const summaryTxt = extractInteractionsText(stopStep.summary ?? stopStep.content ?? stopStep.text);
            if (summaryTxt) {
              state.text = summaryTxt;
              yield { type: 'reasoning-delta', index: state.harnessIndex, text: summaryTxt };
            }
          } else if (state.kind === 'text' && !state.text) {
            const bodyTxt = extractInteractionsText(stopStep.content ?? stopStep.text);
            if (bodyTxt) {
              state.text = bodyTxt;
              yield { type: 'text-delta', index: state.harnessIndex, text: bodyTxt };
            }
          } else if (state.kind === 'tool-call' && !state.toolCallArgs) {
            const argsStr = extractArgumentsChunk(stopStep.arguments);
            if (argsStr) {
              state.toolCallArgs = argsStr;
              yield {
                type: 'tool-call-delta',
                index: state.harnessIndex,
                id: state.toolCallId!,
                name: state.toolCallName ?? 'unknown',
                argumentsDelta: argsStr,
              };
            }
          }
        }
        const endChunk = closeBlock(state);
        if (endChunk) yield endChunk;
      }
      continue;
    }

    if (
      eventType === 'interaction.complete' ||
      eventType === 'interaction.completed' ||
      eventType === 'interaction.status_update'
    ) {
      const interaction = event.interaction as Record<string, unknown> | undefined;
      if (interaction) {
        if (typeof interaction.id === 'string') interactionId = interaction.id;
        if (typeof interaction.status === 'string') completionStatus = interaction.status;

        const rawItems = Array.isArray(interaction.steps)
          ? interaction.steps
          : Array.isArray(interaction.outputs)
            ? interaction.outputs
            : undefined;

        if (rawItems) {
          if (orderedBlocks.length === 0) {
            for (const [outIdx, outItem] of rawItems.entries()) {
              if (!outItem || typeof outItem !== 'object') continue;
              yield* materializeStepOrContent(outIdx, outItem as Record<string, unknown>, true);
            }
          } else {
            // Backfill thought signatures from final `steps`/`outputs` if omitted from deltas
            const modelItems = rawItems.filter(
              (it): it is Record<string, unknown> =>
                Boolean(it && typeof it === 'object') &&
                (it as Record<string, unknown>).type !== 'user_input' &&
                (it as Record<string, unknown>).type !== 'function_result',
            );
            for (const [i, block] of orderedBlocks.entries()) {
              if (block.thoughtSignature) continue;
              const matchItem =
                block.kind === 'tool-call' && block.toolCallId
                  ? modelItems.find((it) => it.type === 'function_call' && it.id === block.toolCallId) ??
                    modelItems[i]
                  : modelItems[i];
              if (matchItem && isValidThoughtSignature(matchItem.signature)) {
                block.thoughtSignature = matchItem.signature;
              }
            }
          }
        }

        const u = interaction.usage as Record<string, unknown> | undefined;
        if (u) {
          const totalIn = Number(u.total_input_tokens ?? 0);
          const cached = Number(u.total_cached_tokens ?? 0);
          const rawOut = Number(u.total_output_tokens ?? 0);
          const thought = Number(u.total_thought_tokens ?? 0);
          const imgOut = Number(u.total_image_tokens ?? 0);
          const reportedTotal = Number(u.total_tokens ?? 0);
          const thoughtAlreadyFolded =
            thought > 0 &&
            reportedTotal > 0 &&
            Math.abs(reportedTotal - (totalIn + rawOut)) < Math.abs(reportedTotal - (totalIn + rawOut + thought));
          const billedOut = thoughtAlreadyFolded ? rawOut : rawOut + thought;
          const total = reportedTotal > 0 ? reportedTotal : totalIn + billedOut;
          usage = {
            inputTokens: Math.max(0, totalIn - cached),
            outputTokens: billedOut,
            totalTokens: total,
            ...(cached > 0 ? { cacheReadTokens: cached } : {}),
            ...(thought > 0 ? { reasoningTokens: thought } : {}),
          };
          usageMeta = imgOut > 0 ? { imageOutputTokens: imgOut } : undefined;
        }
      } else if (typeof event.status === 'string') {
        completionStatus = event.status;
      }
    }
  }

  for (const state of orderedBlocks) {
    const endChunk = closeBlock(state);
    if (endChunk) yield endChunk;
  }

  if (savedImageLinks.length > 0) {
    const idx = nextHarnessIndex++;
    const summary = buildCompanionImageSummaryChunks(idx, savedImageLinks);
    orderedBlocks.push({
      harnessIndex: idx,
      kind: 'text',
      text: summary.text,
      synthetic: true,
      closed: true,
    });
    for (const chunk of summary.chunks) yield chunk;
  }

  if (completionStatus === 'failed') {
    throw new LlmError('Agent Platform interaction ended with status "failed"', 'SERVER');
  }
  if (orderedBlocks.length === 0) {
    throw new LlmError('Agent Platform Interactions stream completed with no output blocks', EMPTY_RESPONSE_CODE);
  }

  if (usageMeta) hooks?.onUsageMeta?.(usageMeta);
  if (usage) {
    yield { type: 'usage', usage };
  }

  const hasToolCalls = orderedBlocks.some((b) => b.kind === 'tool-call');
  const reason: FinishReason =
    completionStatus === 'incomplete'
      ? { kind: 'max-tokens' }
      : hasToolCalls || completionStatus === 'requires_action'
        ? { kind: 'tool-calls' }
        : { kind: 'stop' };

  const replayState: ReplayEnvelope = {
    response: {
      kind: 'dsh-vertex',
      version: 1,
      provider: options.provider,
      model: options.model,
      apiMode: 'interactions',
      ...(interactionId ? { interactionId } : {}),
    } satisfies VertexReplayState,
    blocks: orderedBlocks.map(
      (b): VertexReplayBlock => ({
        type: b.kind,
        ...(b.thoughtSignature ? { thoughtSignature: b.thoughtSignature } : {}),
        ...(b.synthetic ? { synthetic: true } : {}),
      }),
    ),
  };

  yield { type: 'finish', reason, replayState };
}

/**
 * Stream from Vertex AI native `:streamGenerateContent?alt=sse`.
 */
async function* translateGenerateContentSse(
  response: Response,
  options: GenerateOptions,
  signal: AbortSignal,
  pulse: () => void,
  hooks?: VertexStreamHooks,
): AsyncGenerator<StreamChunk> {
  interface EmittedBlock {
    index: number;
    kind: 'text' | 'reasoning' | 'tool-call' | 'image';
    text: string;
    thoughtSignature?: string;
    synthetic?: boolean;
    toolCallId?: ToolCallId;
    toolCallName?: string;
    toolCallArgs?: string;
    closed: boolean;
  }

  const blocks: EmittedBlock[] = [];
  const savedImageLinks: string[] = [];
  let currentBlock: EmittedBlock | undefined;
  let toolCounter = 0;
  let finishReasonStr: string | undefined;
  let usage: TokenUsage | undefined;
  let usageMeta: VertexUsageMeta | undefined;

  const closeCurrent = (): StreamChunk | undefined => {
    if (!currentBlock || currentBlock.closed) return undefined;
    currentBlock.closed = true;
    const block: ContentBlock =
      currentBlock.kind === 'text'
        ? { type: 'text', text: currentBlock.text }
        : currentBlock.kind === 'reasoning'
          ? { type: 'reasoning', text: currentBlock.text }
          : {
              type: 'tool-call',
              id: currentBlock.toolCallId!,
              name: currentBlock.toolCallName!,
              arguments: currentBlock.toolCallArgs || '{}',
            };
    const chunk: StreamChunk = {
      type: 'block-end',
      index: currentBlock.index,
      block,
    };
    currentBlock = undefined;
    return chunk;
  };

  for await (const payload of iterateSseJson(response, signal, pulse)) {
    const candidates = payload.candidates as Array<Record<string, unknown>> | undefined;
    const candidate = candidates?.[0];
    const content = candidate?.content as { parts?: Array<Record<string, unknown>> } | undefined;

    if (Array.isArray(content?.parts)) {
      for (const part of content.parts) {
        const isThinking = part.thought === true;
        if (isThinking && typeof part.text !== 'string') {
          if (isValidThoughtSignature(part.thoughtSignature)) {
            const target = currentBlock ?? blocks[blocks.length - 1];
            if (target) target.thoughtSignature = part.thoughtSignature;
          }
          continue;
        }
        const inlineImg = extractInlineImageFromPart(part);
        if (inlineImg) {
          const endChunk = closeCurrent();
          if (endChunk) yield endChunk;
          const emitted = await emitGeneratedImageBlocks({
            image: inlineImg,
            index: blocks.length,
            onGeneratedImage: hooks?.onGeneratedImage,
          });
          if (emitted.savedLink) savedImageLinks.push(emitted.savedLink);
          blocks.push({ ...emitted.blockEntry, closed: true });
          for (const chunk of emitted.chunks) yield chunk;
        } else if (typeof part.text === 'string') {
          const targetKind: 'text' | 'reasoning' = isThinking ? 'reasoning' : 'text';
          if (!currentBlock || currentBlock.kind !== targetKind) {
            const endChunk = closeCurrent();
            if (endChunk) yield endChunk;
            currentBlock = {
              index: blocks.length,
              kind: targetKind,
              text: '',
              closed: false,
            };
            blocks.push(currentBlock);
            yield {
              type: 'block-start',
              index: currentBlock.index,
              blockType: targetKind,
            };
          }
          if (isValidThoughtSignature(part.thoughtSignature)) {
            currentBlock.thoughtSignature = part.thoughtSignature;
          }
          currentBlock.text += part.text;
          yield {
            type: targetKind === 'reasoning' ? 'reasoning-delta' : 'text-delta',
            index: currentBlock.index,
            text: part.text,
          };
        } else if (part.functionCall && typeof part.functionCall === 'object') {
          const endChunk = closeCurrent();
          if (endChunk) yield endChunk;

          const fn = part.functionCall as { id?: string; name?: string; args?: unknown };
          const rawId = fn.id?.trim() || `${fn.name || 'call'}_${Date.now()}_${++toolCounter}`;
          const toolCallId = brandString<ToolCallId>(rawId);
          const toolName = fn.name || 'unknown';
          const argsStr = JSON.stringify(fn.args ?? {});

          const toolBlock: EmittedBlock = {
            index: blocks.length,
            kind: 'tool-call',
            text: '',
            toolCallId,
            toolCallName: toolName,
            toolCallArgs: argsStr,
            ...(isValidThoughtSignature(part.thoughtSignature) ? { thoughtSignature: part.thoughtSignature } : {}),
            closed: true,
          };
          blocks.push(toolBlock);

          yield { type: 'block-start', index: toolBlock.index, blockType: 'tool-call' };
          yield {
            type: 'tool-call-delta',
            index: toolBlock.index,
            id: toolCallId,
            name: toolName,
            argumentsDelta: argsStr,
          };
          yield {
            type: 'block-end',
            index: toolBlock.index,
            block: {
              type: 'tool-call',
              id: toolCallId,
              name: toolName,
              arguments: argsStr,
            },
          };
        } else if (isValidThoughtSignature(part.thoughtSignature)) {
          const target = currentBlock ?? blocks[blocks.length - 1];
          if (target) target.thoughtSignature = part.thoughtSignature;
        }
      }
    }

    if (typeof candidate?.finishReason === 'string') {
      finishReasonStr = candidate.finishReason;
    }

    const parsedUsage = parseGoogleUsageMetadata(payload.usageMetadata as Record<string, unknown> | undefined);
    if (parsedUsage) {
      usage = parsedUsage.usage;
      usageMeta = parsedUsage.meta;
    }
  }

  const tailEnd = closeCurrent();
  if (tailEnd) yield tailEnd;

  if (savedImageLinks.length > 0) {
    const summary = buildCompanionImageSummaryChunks(blocks.length, savedImageLinks);
    blocks.push({
      index: blocks.length,
      kind: 'text',
      text: summary.text,
      synthetic: true,
      closed: true,
    });
    for (const chunk of summary.chunks) yield chunk;
  }

  if (blocks.length === 0) {
    if (finishReasonStr && finishReasonStr !== 'STOP') {
      throw new LlmError(`Vertex generation stopped with ${finishReasonStr}`, 'INVALID_RESPONSE');
    }
    throw new LlmError('Vertex generateContent stream returned no output blocks', EMPTY_RESPONSE_CODE);
  }

  if (usageMeta) hooks?.onUsageMeta?.(usageMeta);
  if (usage) yield { type: 'usage', usage };

  const hasToolCalls = blocks.some((b) => b.kind === 'tool-call');
  const reason = normalizeFinishReasonFromGoogle(finishReasonStr, hasToolCalls);
  if (reason.kind === 'error') {
    yield { type: 'finish', reason };
    return;
  }

  const replayState: ReplayEnvelope = {
    response: {
      kind: 'dsh-vertex',
      version: 1,
      provider: options.provider,
      model: options.model,
      apiMode: 'generate-content',
    } satisfies VertexReplayState,
    blocks: blocks.map(
      (b): VertexReplayBlock => ({
        type: b.kind,
        ...(b.thoughtSignature ? { thoughtSignature: b.thoughtSignature } : {}),
        ...(b.synthetic ? { synthetic: true } : {}),
      }),
    ),
  };

  yield { type: 'finish', reason, replayState };
}

/**
 * Stream from Vertex Model Garden OpenAI-compatible `/endpoints/openapi/chat/completions`.
 */
async function* translateOpenAICompatSse(
  response: Response,
  options: GenerateOptions,
  signal: AbortSignal,
  pulse: () => void,
): AsyncGenerator<StreamChunk> {
  interface OpenAiBlock {
    harnessIndex: number;
    kind: 'text' | 'reasoning' | 'tool-call';
    text: string;
    toolId?: ToolCallId;
    toolName?: string;
    toolArgs?: string;
    closed: boolean;
  }

  const blocks: OpenAiBlock[] = [];
  const toolBlocksByChoiceIndex = new Map<number, OpenAiBlock>();
  let activeTextOrReasoning: OpenAiBlock | undefined;
  let finishReason: string | undefined;
  let usage: TokenUsage | undefined;

  const closeActive = (): StreamChunk | undefined => {
    if (!activeTextOrReasoning || activeTextOrReasoning.closed) return undefined;
    activeTextOrReasoning.closed = true;
    const b = activeTextOrReasoning;
    activeTextOrReasoning = undefined;
    return {
      type: 'block-end',
      index: b.harnessIndex,
      block: b.kind === 'reasoning' ? { type: 'reasoning', text: b.text } : { type: 'text', text: b.text },
    };
  };

  for await (const payload of iterateSseJson(response, signal, pulse)) {
    const choices = payload.choices as Array<Record<string, unknown>> | undefined;
    const choice = choices?.[0];
    const delta = choice?.delta as Record<string, unknown> | undefined;

    if (delta) {
      const reasoning =
        typeof delta.reasoning_content === 'string'
          ? delta.reasoning_content
          : typeof delta.reasoning === 'string'
            ? delta.reasoning
            : undefined;

      if (reasoning) {
        if (!activeTextOrReasoning || activeTextOrReasoning.kind !== 'reasoning') {
          const end = closeActive();
          if (end) yield end;
          activeTextOrReasoning = {
            harnessIndex: blocks.length,
            kind: 'reasoning',
            text: '',
            closed: false,
          };
          blocks.push(activeTextOrReasoning);
          yield { type: 'block-start', index: activeTextOrReasoning.harnessIndex, blockType: 'reasoning' };
        }
        activeTextOrReasoning.text += reasoning;
        yield { type: 'reasoning-delta', index: activeTextOrReasoning.harnessIndex, text: reasoning };
      }

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        if (!activeTextOrReasoning || activeTextOrReasoning.kind !== 'text') {
          const end = closeActive();
          if (end) yield end;
          activeTextOrReasoning = {
            harnessIndex: blocks.length,
            kind: 'text',
            text: '',
            closed: false,
          };
          blocks.push(activeTextOrReasoning);
          yield { type: 'block-start', index: activeTextOrReasoning.harnessIndex, blockType: 'text' };
        }
        activeTextOrReasoning.text += delta.content;
        yield { type: 'text-delta', index: activeTextOrReasoning.harnessIndex, text: delta.content };
      }

      if (Array.isArray(delta.tool_calls)) {
        const end = closeActive();
        if (end) yield end;

        for (const rawTc of delta.tool_calls) {
          if (!rawTc || typeof rawTc !== 'object') continue;
          const tc = rawTc as {
            index?: number;
            id?: string;
            function?: { name?: string; arguments?: string };
          };
          const tcIdx = typeof tc.index === 'number' ? tc.index : 0;
          let block = toolBlocksByChoiceIndex.get(tcIdx);
          if (!block) {
            const id = brandString<ToolCallId>(tc.id?.trim() || `call_${tcIdx}_${Date.now()}`);
            const nextBlock = {
              harnessIndex: blocks.length,
              kind: 'tool-call' as const,
              text: '',
              toolId: id,
              toolName: tc.function?.name || undefined,
              toolArgs: '',
              closed: false,
            };
            blocks.push(nextBlock);
            toolBlocksByChoiceIndex.set(tcIdx, nextBlock);
            block = nextBlock;
            yield { type: 'block-start', index: block.harnessIndex, blockType: 'tool-call' };
          }
          if (tc.function?.name && !block.toolName) {
            block.toolName = tc.function.name;
          }
          const argsDelta = tc.function?.arguments ?? '';
          if (argsDelta || tc.function?.name) {
            block.toolArgs = (block.toolArgs ?? '') + argsDelta;
            yield {
              type: 'tool-call-delta',
              index: block.harnessIndex,
              id: block.toolId!,
              ...(tc.function?.name ? { name: tc.function.name } : {}),
              argumentsDelta: argsDelta,
            };
          }
        }
      }
    }

    if (typeof choice?.finish_reason === 'string') {
      finishReason = choice.finish_reason;
    }

    const u = payload.usage as Record<string, unknown> | undefined;
    if (u) {
      const prompt = Number(u.prompt_tokens ?? 0);
      const promptDetails = u.prompt_tokens_details as { cached_tokens?: number } | undefined;
      const completionDetails = u.completion_tokens_details as { reasoning_tokens?: number } | undefined;
      const cached = Number(promptDetails?.cached_tokens ?? u.cached_tokens ?? 0);
      const completion = Number(u.completion_tokens ?? 0);
      const reasoningTokens = Number(completionDetails?.reasoning_tokens ?? 0);
      const total = Number(u.total_tokens ?? prompt + completion);
      usage = {
        inputTokens: Math.max(0, prompt - cached),
        outputTokens: completion,
        totalTokens: total,
        ...(cached > 0 ? { cacheReadTokens: cached } : {}),
        ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
      };
    }
  }

  const end = closeActive();
  if (end) yield end;

  for (const tb of toolBlocksByChoiceIndex.values()) {
    if (!tb.closed) {
      tb.closed = true;
      yield {
        type: 'block-end',
        index: tb.harnessIndex,
        block: {
          type: 'tool-call',
          id: tb.toolId!,
          name: tb.toolName ?? 'unknown',
          arguments: tb.toolArgs || '{}',
        },
      };
    }
  }

  if (blocks.length === 0) {
    throw new LlmError('Vertex OpenAI-compatible stream completed with no output blocks', EMPTY_RESPONSE_CODE);
  }

  if (usage) yield { type: 'usage', usage };

  const hasToolCalls = toolBlocksByChoiceIndex.size > 0;
  const reason: FinishReason =
    finishReason === 'length'
      ? { kind: 'max-tokens' }
      : hasToolCalls || finishReason === 'tool_calls'
        ? { kind: 'tool-calls' }
        : { kind: 'stop' };

  const replayState: ReplayEnvelope = {
    response: {
      kind: 'dsh-vertex',
      version: 1,
      provider: options.provider,
      model: options.model,
      apiMode: 'openapi',
    } satisfies VertexReplayState,
    blocks: blocks.map((b): VertexReplayBlock => ({ type: b.kind })),
  };

  yield { type: 'finish', reason, replayState };
}

const gzipAsync = promisify(gzip);
const GZIP_REQUEST_MIN_BYTES = 4096;
const MAX_NO_GZIP_CACHE = 256;
const noGzipEndpointCache = new Set<string>();

function rememberNoGzipEndpoint(key: string): void {
  if (noGzipEndpointCache.size >= MAX_NO_GZIP_CACHE && !noGzipEndpointCache.has(key)) {
    const oldest = noGzipEndpointCache.keys().next().value;
    if (oldest !== undefined) noGzipEndpointCache.delete(oldest);
  }
  noGzipEndpointCache.add(key);
}

function isGzipRejectionResponse(status: number, errBody: string): boolean {
  if (status === 415) return true;
  if ((status === 400 || status === 501) && /content-encoding|gzip|unsupported\s+encoding|decompress/i.test(errBody)) {
    return true;
  }
  return false;
}

async function encodeJsonRequestBody(
  payloadObj: Record<string, unknown>,
  baseHeaders: Record<string, string>,
  allowGzip: boolean,
  endpointKey: string,
): Promise<{
  body: string | Uint8Array;
  headers: Record<string, string>;
  compressed: boolean;
  rawBody: string;
}> {
  const rawBody = JSON.stringify(payloadObj);
  const hasExplicitEncoding = Object.keys(baseHeaders).some((k) => k.toLowerCase() === 'content-encoding');
  if (!allowGzip || hasExplicitEncoding || noGzipEndpointCache.has(endpointKey)) {
    return { body: rawBody, headers: baseHeaders, compressed: false, rawBody };
  }

  const rawByteLen = Buffer.byteLength(rawBody, 'utf8');
  if (rawByteLen < GZIP_REQUEST_MIN_BYTES) {
    return { body: rawBody, headers: baseHeaders, compressed: false, rawBody };
  }

  const rawBuf = Buffer.from(rawBody, 'utf8');
  const gz = await gzipAsync(rawBuf, { level: 6 });
  if (gz.byteLength >= rawBuf.byteLength) {
    return { body: rawBody, headers: baseHeaders, compressed: false, rawBody };
  }

  return {
    body: gz,
    headers: { ...baseHeaders, 'content-encoding': 'gzip' },
    compressed: true,
    rawBody,
  };
}

const MAX_INPUT_FORMAT_CACHE = 256;
const interactionsInputFormatCache = new Map<string, InteractionsInputFormat>();

function rememberInteractionsInputFormat(cacheKey: string, format: InteractionsInputFormat): void {
  if (interactionsInputFormatCache.size >= MAX_INPUT_FORMAT_CACHE && !interactionsInputFormatCache.has(cacheKey)) {
    const oldest = interactionsInputFormatCache.keys().next().value;
    if (oldest !== undefined) interactionsInputFormatCache.delete(oldest);
  }
  interactionsInputFormatCache.set(cacheKey, format);
}

function detectRequiredInteractionsInputFormat(
  status: number,
  errBody: string,
): InteractionsInputFormat | undefined {
  if (status !== 400) return undefined;
  if (/use\s+step_list\b|step_list\s+input\s+format\s+instead\s+of\s+turn_list/i.test(errBody)) {
    return 'step_list';
  }
  if (/use\s+turn_list\b|turn_list\s+input\s+format\s+instead\s+of\s+step_list/i.test(errBody)) {
    return 'turn_list';
  }
  return undefined;
}

/**
 * Execute one streaming Vertex / Agent Platform API request under an idle watchdog.
 */
export async function* executeVertexStream(params: {
  mode: Exclude<VertexApiMode, 'auto'>;
  options: GenerateOptions;
  prep: PreparedRequestContext;
  config: ResolvedVertexConfig;
  modelConfig?: VertexModelConfig;
  auth: ResolvedVertexAuth;
  transport: ProxyTransportManager;
  proxyPolicy: ResolvedProxyPolicy;
  onGeneratedImage?: OnGeneratedImage;
  onUsageMeta?: (meta: VertexUsageMeta) => void;
}): AsyncGenerator<StreamChunk> {
  const { mode, options, prep, config, modelConfig, auth, transport, proxyPolicy, onGeneratedImage, onUsageMeta } = params;
  const url = buildEndpointUrl(mode, options.model, config, auth);
  const headers = mergeRequestHeaders(auth, config);
  const formatCacheKey = `${url}::${options.model}`;
  const allowGzip = mode === 'interactions' || mode === 'generate-content';
  const gzipCacheKey = url;

  let activeInputFormat: InteractionsInputFormat =
    interactionsInputFormatCache.get(formatCacheKey) ?? defaultInteractionsInputFormat(options.model);

  const buildRequestBody = (inputFormat: InteractionsInputFormat): Record<string, unknown> =>
    mode === 'interactions'
      ? buildInteractionsPayload(options, prep, config, modelConfig, inputFormat)
      : mode === 'openapi'
        ? buildOpenAICompatPayload(options, prep, config, modelConfig)
        : buildGenerateContentPayload(options, prep, config, modelConfig);

  const consumer = new AbortController();
  const baseSignal = options.signal ? AbortSignal.any([options.signal, consumer.signal]) : consumer.signal;
  using watchdog = idleWatchdog(baseSignal, config.streamIdleTimeoutMs, 'VERTEX_STREAM_IDLE');

  const sendRequest = async (
    payloadObj: Record<string, unknown>,
    forceUncompressed = false,
  ): Promise<{ response: Response; compressed: boolean }> => {
    try {
      const encoded = await encodeJsonRequestBody(
        payloadObj,
        headers,
        allowGzip && !forceUncompressed,
        gzipCacheKey,
      );
      const response = await transport.fetch(
        url,
        {
          method: 'POST',
          headers: encoded.headers,
          body: encoded.body as BodyInit,
          signal: watchdog.signal,
        },
        proxyPolicy,
      );
      return { response, compressed: encoded.compressed };
    } catch (err) {
      if (timeoutOf(watchdog.signal, 'VERTEX_STREAM_IDLE') !== undefined) {
        throw new LlmError(`Vertex API request timed out after ${config.streamIdleTimeoutMs}ms`, 'TIMEOUT', {
          cause: err,
        });
      }
      if (options.signal?.aborted) {
        throw new LlmError('Vertex API request aborted by caller', 'ABORTED', { cause: err });
      }
      throw new LlmError(
        `Vertex API transport failed (${url}): ${err instanceof Error ? err.message : String(err)}`,
        'TRANSPORT',
        { cause: err },
      );
    }
  };

  let attempt = await sendRequest(buildRequestBody(activeInputFormat));
  let response = attempt.response;

  if (!response.ok) {
    let errBody = await response.text().catch(() => '');
    if (attempt.compressed && isGzipRejectionResponse(response.status, errBody)) {
      rememberNoGzipEndpoint(gzipCacheKey);
      attempt = await sendRequest(buildRequestBody(activeInputFormat), true);
      response = attempt.response;
      if (!response.ok) {
        errBody = await response.text().catch(() => '');
      }
    }

    if (!response.ok) {
      const requiredFormat =
        mode === 'interactions' ? detectRequiredInteractionsInputFormat(response.status, errBody) : undefined;
      if (requiredFormat && requiredFormat !== activeInputFormat) {
        activeInputFormat = requiredFormat;
        rememberInteractionsInputFormat(formatCacheKey, requiredFormat);
        attempt = await sendRequest(buildRequestBody(activeInputFormat));
        response = attempt.response;
        if (!response.ok) {
          errBody = await response.text().catch(() => '');
          if (attempt.compressed && isGzipRejectionResponse(response.status, errBody)) {
            rememberNoGzipEndpoint(gzipCacheKey);
            attempt = await sendRequest(buildRequestBody(activeInputFormat), true);
            response = attempt.response;
            if (!response.ok) {
              errBody = await response.text().catch(() => '');
            }
          }
        }
        if (!response.ok) {
          throw classifyHttpFailure(response.status, errBody, response.headers);
        }
      } else {
        throw classifyHttpFailure(response.status, errBody, response.headers);
      }
    }
  }

  const streamHooks: VertexStreamHooks = { onGeneratedImage, onUsageMeta };
  const streamIterator = (
    mode === 'interactions'
      ? translateInteractionsSse(response, options, watchdog.signal, () => watchdog.pulse(), streamHooks)
      : mode === 'openapi'
        ? translateOpenAICompatSse(response, options, watchdog.signal, () => watchdog.pulse())
        : translateGenerateContentSse(response, options, watchdog.signal, () => watchdog.pulse(), streamHooks)
  )[Symbol.asyncIterator]();

  try {
    while (true) {
      const next = await watchdog.next(streamIterator);
      if (next.done) return;
      yield next.value;
    }
  } catch (err) {
    if (timeoutOf(watchdog.signal, 'VERTEX_STREAM_IDLE') !== undefined) {
      throw new LlmError(`Vertex stream idle timeout after ${config.streamIdleTimeoutMs}ms`, 'TIMEOUT', {
        cause: err,
      });
    }
    if (options.signal?.aborted) {
      throw new LlmError('Vertex stream aborted by caller', 'ABORTED', { cause: err });
    }
    if (err instanceof LlmError) throw err;
    throw new LlmError(
      `Vertex stream failed: ${err instanceof Error ? err.message : String(err)}`,
      'TRANSPORT',
      { cause: err },
    );
  } finally {
    consumer.abort('vertex stream finished');
    streamIterator.return?.(undefined).catch(() => {});
  }
}

/**
 * Query Vertex AI publisher models endpoint (or fall back to curated defaults if listing is blocked).
 */
export async function discoverVertexModels(params: {
  config: ResolvedVertexConfig;
  auth: ResolvedVertexAuth;
  transport: ProxyTransportManager;
  proxyPolicy: ResolvedProxyPolicy;
  signal?: AbortSignal;
}): Promise<LlmDiscoveredModel[]> {
  const { config, auth, transport, proxyPolicy, signal } = params;
  const location = auth.location || config.location || 'global';
  const apiBase = joinApiBase(config.baseURL, location, config.apiVersion);
  const url = `${apiBase}/publishers/google/models?pageSize=100`;

  const discovered: LlmDiscoveredModel[] = [];
  const seen = new Set<string>();

  try {
    const resp = await transport.fetch(
      url,
      {
        method: 'GET',
        headers: {
          ...config.headers,
          ...auth.headers,
          accept: 'application/json',
          ...attributionHeaders(),
        },
        ...(signal ? { signal } : {}),
      },
      proxyPolicy,
    );

    if (resp.ok) {
      const json = (await resp.json()) as {
        publisherModels?: Array<{
          name?: string;
          displayName?: string;
          inputTokenLimit?: number;
          outputTokenLimit?: number;
        }>;
        models?: Array<{
          name?: string;
          displayName?: string;
          inputTokenLimit?: number;
          outputTokenLimit?: number;
        }>;
      };
      const items = json.publisherModels ?? json.models ?? [];
      for (const item of items) {
        if (!item.name) continue;
        const id = item.name.replace(/^publishers\/google\/models\//, '').replace(/^models\//, '');
        if (!id || seen.has(id)) continue;
        seen.add(id);
        discovered.push({
          id,
          name: item.displayName || id,
          ...(item.inputTokenLimit ? { contextWindow: item.inputTokenLimit } : {}),
          ...(item.outputTokenLimit ? { maxTokens: item.outputTokenLimit } : {}),
          inputModalities: id.includes('gemini') ? ['text', 'image'] : ['text'],
        });
      }
    }
  } catch {
    // Fall back gracefully to preset catalog below
  }

  for (const preset of DEFAULT_VERTEX_MODELS) {
    if (seen.has(preset.id)) continue;
    seen.add(preset.id);
    discovered.push({
      id: preset.id,
      name: preset.name || preset.id,
      ...(preset.contextWindow ? { contextWindow: preset.contextWindow } : {}),
      ...(preset.maxTokens ? { maxTokens: preset.maxTokens } : {}),
      ...(preset.input ? { inputModalities: preset.input } : {}),
    });
  }

  return discovered;
}

/**
 * Run a structured end-to-end diagnostic check for proxy, auth, and Agent Platform API reachability.
 */
export async function runConnectionTest(params: {
  config: ResolvedVertexConfig;
  resolveAuth: (signal?: AbortSignal) => Promise<ResolvedVertexAuth>;
  transport: ProxyTransportManager;
  proxyPolicy: ResolvedProxyPolicy;
  mode?: Exclude<VertexApiMode, 'auto'>;
  modelConfig?: VertexModelConfig;
  modelId: string;
  signal?: AbortSignal;
}): Promise<VertexTestResponse> {
  const started = Date.now();
  const steps: VertexTestStep[] = [];
  const probeTarget = params.config.baseURL?.trim() || vertexHostBase(params.config.location);
  const targetHost = new URL(probeTarget);
  const route = params.transport.routeFor(targetHost, params.proxyPolicy);
  const proxyUsed = route.proxyLabel ?? 'direct';

  steps.push({
    name: 'Proxy Policy',
    ok: true,
    detail:
      route.proxyLabel !== undefined
        ? `Routing via ${route.proxyLabel} (source: ${params.proxyPolicy.source})`
        : params.proxyPolicy.enabled
          ? 'Direct connection (no proxy configured or matched NO_PROXY)'
          : 'Direct connection (proxy disabled)',
  });

  let auth: ResolvedVertexAuth;
  const tAuth = Date.now();
  try {
    auth = await params.resolveAuth(params.signal);
    steps.push({
      name: 'Vertex Authentication',
      ok: true,
      detail: `${auth.label}${auth.project ? ` · project=${auth.project}` : ''} · location=${auth.location}`,
      latencyMs: Date.now() - tAuth,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    steps.push({
      name: 'Vertex Authentication',
      ok: false,
      detail: msg,
      latencyMs: Date.now() - tAuth,
    });
    return {
      ok: false,
      ...(params.mode ? { apiMode: params.mode } : {}),
      proxyUsed,
      totalLatencyMs: Date.now() - started,
      steps,
      error: msg,
    };
  }

  const resolvedMode =
    params.mode ??
    resolveEffectiveApiMode({
      routeApiMode: params.config.apiMode,
      modelConfig: params.modelConfig,
      modelId: params.modelId,
      baseURL: params.config.baseURL,
      hasProjectLocation: Boolean(auth.project),
      authMethod: auth.method,
    });

  let endpoint: string;
  try {
    endpoint = buildEndpointUrl(resolvedMode, params.modelId, params.config, auth);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    steps.push({ name: 'Endpoint Resolution', ok: false, detail: msg });
    return {
      ok: false,
      authMethod: auth.method,
      apiMode: resolvedMode,
      proxyUsed,
      totalLatencyMs: Date.now() - started,
      steps,
      error: msg,
    };
  }

  // Probe the endpoint with a lightweight 1-token call matching the active protocol
  const tProbe = Date.now();
  try {
    const probeUrl =
      resolvedMode === 'generate-content'
        ? endpoint.replace(':streamGenerateContent?alt=sse', ':generateContent')
        : endpoint;

    const isAgent = params.modelConfig?.isAgent === true || params.modelId.startsWith('agent:');
    const cleanAgentId = params.modelId.startsWith('agent:') ? params.modelId.slice('agent:'.length) : params.modelId;
    const isDeepResearchAgent = isAgent && cleanAgentId.toLowerCase().includes('deep-research');

    const probeBody =
      resolvedMode === 'interactions'
        ? JSON.stringify(
            isAgent
              ? {
                  agent: cleanAgentId,
                  input: 'ping',
                  ...(isDeepResearchAgent ? { background: true } : {}),
                  store: isDeepResearchAgent ? true : false,
                  stream: false,
                }
              : {
                  model: params.modelId,
                  input: 'ping',
                  generation_config: { max_output_tokens: 1 },
                  store: false,
                  stream: false,
                },
          )
        : resolvedMode === 'openapi'
          ? JSON.stringify({
              model: params.modelId,
              messages: [{ role: 'user', content: 'ping' }],
              max_tokens: 1,
              stream: false,
            })
          : JSON.stringify({
              contents: [{ role: 'user', parts: [{ text: 'ping' }] }],
              generationConfig: { maxOutputTokens: 1 },
            });

    const resp = await params.transport.fetch(
      probeUrl,
      {
        method: 'POST',
        headers: mergeRequestHeaders(auth, params.config),
        body: probeBody,
        ...(params.signal ? { signal: params.signal } : {}),
      },
      params.proxyPolicy,
    );

    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      const failure = classifyHttpFailure(resp.status, txt, resp.headers);
      steps.push({
        name: 'Agent Platform API Probe',
        ok: false,
        detail: failure.message,
        latencyMs: Date.now() - tProbe,
      });
      return {
        ok: false,
        authMethod: auth.method,
        apiMode: resolvedMode,
        endpoint,
        proxyUsed,
        totalLatencyMs: Date.now() - started,
        steps,
        error: failure.message,
      };
    }

    await resp.arrayBuffer().catch(() => {});
    steps.push({
      name: 'Agent Platform API Probe',
      ok: true,
      detail: `HTTP ${resp.status} OK (${resolvedMode})`,
      latencyMs: Date.now() - tProbe,
    });
    return {
      ok: true,
      authMethod: auth.method,
      apiMode: resolvedMode,
      endpoint,
      proxyUsed,
      totalLatencyMs: Date.now() - started,
      steps,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    steps.push({
      name: 'Agent Platform API Probe',
      ok: false,
      detail: msg,
      latencyMs: Date.now() - tProbe,
    });
    return {
      ok: false,
      authMethod: auth.method,
      apiMode: resolvedMode,
      endpoint,
      proxyUsed,
      totalLatencyMs: Date.now() - started,
      steps,
      error: msg,
    };
  }
}

function parseDataUrlReference(
  rawDataUrl: string,
  fallbackMediaType?: string,
): { mimeType: string; data: string } | undefined {
  const trimmed = rawDataUrl.trim();
  const match = DATA_URL_BASE64_RE.exec(trimmed);
  if (match) {
    const cleaned = match[2].replace(/\s+/g, '');
    if (!cleaned) return undefined;
    return {
      mimeType: normalizeGeneratedMediaType(match[1]),
      data: cleaned,
    };
  }
  const cleaned = trimmed.replace(/\s+/g, '');
  if (!cleaned) return undefined;
  return {
    mimeType: normalizeGeneratedMediaType(fallbackMediaType),
    data: cleaned,
  };
}

/**
 * Call Vertex AI non-streaming `:generateContent` to generate or edit images for the Studio panel.
 */
export async function generateVertexImages(params: {
  config: ResolvedVertexConfig;
  resolveAuth: (signal?: AbortSignal) => Promise<ResolvedVertexAuth>;
  transport: ProxyTransportManager;
  proxyPolicy: ResolvedProxyPolicy;
  modelConfig?: VertexModelConfig;
  request: VertexGenerateImageRequest;
  onSaveGeneratedImage: (img: {
    bytes: Uint8Array;
    mediaType: string;
    model: string;
    prompt: string;
    aspectRatio?: string;
    imageSize?: string;
    apiMode: Exclude<VertexApiMode, 'auto'>;
  }) => Promise<VertexGeneratedImageRecord>;
  signal?: AbortSignal;
}): Promise<VertexGenerateImageResponse> {
  const started = Date.now();
  const modelId = params.request.modelId.trim() || 'gemini-nano-banana-2.1';
  const prompt = params.request.prompt?.trim() ?? '';
  if (!prompt) {
    return {
      ok: false,
      model: modelId,
      images: [],
      latencyMs: Date.now() - started,
      error: 'Prompt is required for image generation.',
    };
  }

  const refs = params.request.referenceImages ?? [];
  if (refs.length > MAX_IMAGE_REFERENCES) {
    return {
      ok: false,
      model: modelId,
      images: [],
      latencyMs: Date.now() - started,
      error: `Too many reference images (${refs.length}). Vertex image models support up to ${MAX_IMAGE_REFERENCES}.`,
    };
  }

  const probeTarget = params.config.baseURL?.trim() || vertexHostBase(params.config.location);
  const proxyUsed = params.transport.routeFor(new URL(probeTarget), params.proxyPolicy).proxyLabel ?? 'direct';

  let auth: ResolvedVertexAuth;
  try {
    auth = await params.resolveAuth(params.signal);
  } catch (err) {
    return {
      ok: false,
      model: modelId,
      images: [],
      proxyUsed,
      latencyMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const endpoint = buildEndpointUrl('generate-content', modelId, params.config, auth).replace(
    ':streamGenerateContent?alt=sse',
    ':generateContent',
  );

  const parts: Array<Record<string, unknown>> = [];
  for (const ref of refs) {
    const parsed = parseDataUrlReference(ref.dataUrl, ref.mediaType);
    if (!parsed) {
      return {
        ok: false,
        model: modelId,
        images: [],
        authMethod: auth.method,
        proxyUsed,
        latencyMs: Date.now() - started,
        error: `Invalid reference image "${ref.name || 'upload'}": expected base64 data URL.`,
      };
    }
    parts.push({
      inlineData: {
        mimeType: parsed.mimeType,
        data: parsed.data,
      },
    });
  }
  parts.push({ text: sanitizeSurrogates(prompt) });

  const generationConfig = buildGeminiGenerationConfig({
    modelId,
    config: params.config,
    modelConfig: params.modelConfig,
    reasoningEffort: params.request.reasoningEffort,
    imageOverride: {
      ...(params.request.aspectRatio ? { aspectRatio: params.request.aspectRatio } : {}),
      ...(params.request.imageSize ? { imageSize: params.request.imageSize } : {}),
      responseModalities: ['TEXT', 'IMAGE'],
    },
  });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort('VERTEX_IMAGE_TIMEOUT'), Math.max(60_000, params.config.streamIdleTimeoutMs));
  const combinedSignal = params.signal ? AbortSignal.any([params.signal, controller.signal]) : controller.signal;

  const safetySettings = buildGeminiSafetySettings(params.config.safetySettings);

  try {
    const resp = await params.transport.fetch(
      endpoint,
      {
        method: 'POST',
        headers: {
          ...mergeRequestHeaders(auth, params.config),
          accept: 'application/json',
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts }],
          ...(safetySettings ? { safetySettings } : {}),
          generationConfig,
        }),
        signal: combinedSignal,
      },
      params.proxyPolicy,
    );

    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      const failure = classifyHttpFailure(resp.status, txt, resp.headers);
      return {
        ok: false,
        model: modelId,
        images: [],
        authMethod: auth.method,
        proxyUsed,
        latencyMs: Date.now() - started,
        error: failure.message,
      };
    }

    const payload = (await resp.json()) as Record<string, unknown>;
    const candidates = payload.candidates as Array<Record<string, unknown>> | undefined;
    const candidate = candidates?.[0];
    const content = candidate?.content as { parts?: Array<Record<string, unknown>> } | undefined;

    const textParts: string[] = [];
    const thoughtParts: string[] = [];
    const savedImages: VertexGeneratedImageRecord[] = [];

    const aspectRatio = params.request.aspectRatio ?? params.modelConfig?.imageConfig?.aspectRatio;
    const imageSize = params.request.imageSize ?? params.modelConfig?.imageConfig?.imageSize;

    for (const part of content?.parts ?? []) {
      if (part.thought === true) {
        if (typeof part.text === 'string' && part.text.trim()) {
          thoughtParts.push(part.text);
        }
        continue;
      }
      const inlineImg = extractInlineImageFromPart(part);
      if (inlineImg) {
        const record = await params.onSaveGeneratedImage({
          bytes: inlineImg.bytes,
          mediaType: inlineImg.mediaType,
          model: modelId,
          prompt,
          ...(aspectRatio && aspectRatio !== 'auto' ? { aspectRatio } : {}),
          ...(imageSize && imageSize !== 'auto' ? { imageSize } : {}),
          apiMode: 'generate-content',
        });
        savedImages.push({
          ...record,
          dataUrl: `data:${record.mediaType};base64,${Buffer.from(inlineImg.bytes).toString('base64')}`,
        });
      } else if (typeof part.text === 'string' && part.text.trim()) {
        textParts.push(part.text);
      }
    }

    const parsedUsage = parseGoogleUsageMetadata(payload.usageMetadata as Record<string, unknown> | undefined);
    const estimatedCostUsd = parsedUsage
      ? estimateVertexCostUsd(modelId, {
          inputTokens: parsedUsage.usage.inputTokens,
          outputTokens: parsedUsage.usage.outputTokens,
          reasoningTokens: parsedUsage.usage.reasoningTokens,
          imageOutputTokens: parsedUsage.meta.imageOutputTokens,
          cacheReadTokens: parsedUsage.usage.cacheReadTokens,
        })
      : undefined;

    const usageOut = parsedUsage
      ? {
          inputTokens: parsedUsage.usage.inputTokens,
          outputTokens: parsedUsage.usage.outputTokens,
          ...(parsedUsage.usage.reasoningTokens !== undefined
            ? { reasoningTokens: parsedUsage.usage.reasoningTokens }
            : {}),
          ...(parsedUsage.meta.imageOutputTokens !== undefined
            ? { imageOutputTokens: parsedUsage.meta.imageOutputTokens }
            : {}),
          ...(parsedUsage.usage.cacheReadTokens !== undefined
            ? { cacheReadTokens: parsedUsage.usage.cacheReadTokens }
            : {}),
          ...(parsedUsage.usage.totalTokens !== undefined ? { totalTokens: parsedUsage.usage.totalTokens } : {}),
          ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
        }
      : undefined;

    const text = textParts.join('\n').trim() || undefined;
    const thoughts = thoughtParts.join('\n').trim() || undefined;

    if (savedImages.length === 0) {
      const finishReason = typeof candidate?.finishReason === 'string' ? candidate.finishReason : undefined;
      const promptFeedback = payload.promptFeedback as { blockReason?: string } | undefined;
      const reasonNote = promptFeedback?.blockReason || finishReason;
      const detail = text
        ? `Model did not return an image (${text})`
        : reasonNote
          ? `Model did not return an image (reason: ${reasonNote})`
          : 'Vertex API returned no generated images.';
      return {
        ok: false,
        model: modelId,
        ...(text ? { text } : {}),
        ...(thoughts ? { thoughts } : {}),
        images: [],
        ...(usageOut ? { usage: usageOut } : {}),
        authMethod: auth.method,
        proxyUsed,
        latencyMs: Date.now() - started,
        error: detail,
      };
    }

    return {
      ok: true,
      model: modelId,
      ...(text ? { text } : {}),
      ...(thoughts ? { thoughts } : {}),
      images: savedImages,
      ...(usageOut ? { usage: usageOut } : {}),
      authMethod: auth.method,
      proxyUsed,
      latencyMs: Date.now() - started,
    };
  } catch (err) {
    return {
      ok: false,
      model: modelId,
      images: [],
      authMethod: auth.method,
      proxyUsed,
      latencyMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timeout);
  }
}
