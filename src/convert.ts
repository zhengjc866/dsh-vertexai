/**
 * Message, image, tool, and replay conversions between DSH `GenerateOptions`
 * and Vertex AI / Agent Platform wire payloads:
 * - Agent Platform Interactions API (`/interactions`)
 * - Native Gemini GenerateContent API (`:streamGenerateContent`)
 * - Vertex Model Garden OpenAI-compatible API (`/endpoints/openapi/chat/completions`)
 *
 * @module dsh-vertex/convert
 */

import {
  contentHasImage,
  IMAGE_OFFLOAD_REQUIRED_CODE,
  LlmError,
  offloadedImageText,
  projectOffloadedImages,
  requestImageHandleText,
  requiredImageOffload,
  type AssistantMessage,
  type ContentBlock,
  type GenerateOptions,
  type ImageAttachmentAccess,
  type Message,
  type ReplayEnvelope,
  type RequestMessage,
  type ToolSchema,
} from '@deepseek-ai/dsh-llm';
import {
  requestImageDimensions,
  type AttachmentStore,
  type ImageAttachmentRef,
  type RequestImageAttachment,
} from '@deepseek-ai/dsh-attachment';
import type { ResolvedVertexConfig } from './config.ts';
import {
  isImageGenerationModel,
  type VertexImageGenerationConfig,
  type VertexModelConfig,
  type VertexReasoningEffort,
  type VertexSafetySettingsConfig,
  type VertexSafetyThreshold,
} from './shared.ts';

export interface ImagePreparationDeps {
  attachments: AttachmentStore | undefined;
  resolveImageAccess: (attachments: AttachmentStore, ref: ImageAttachmentRef) => ImageAttachmentAccess | undefined;
}

export interface VertexReplayBlock {
  type: 'text' | 'reasoning' | 'tool-call' | 'image';
  thoughtSignature?: string;
  synthetic?: boolean;
}

export interface VertexReplayState {
  kind: 'dsh-vertex';
  version: 1;
  provider: string;
  model: string;
  apiMode: 'interactions' | 'generate-content' | 'openapi';
  interactionId?: string;
}

export interface PreparedRequestContext {
  systemPrompt?: string;
  messages: readonly RequestMessage[];
  requestImages: Map<string, RequestImageAttachment>;
  resolveImageAccess: (ref: ImageAttachmentRef) => ImageAttachmentAccess | undefined;
  toolNames: Map<string, string>;
}

const BASE64_SIGNATURE_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const JSON_SCHEMA_META_KEYS = new Set([
  '$schema',
  '$id',
  '$anchor',
  '$dynamicAnchor',
  '$vocabulary',
  '$comment',
  '$defs',
  'definitions',
]);

export function sanitizeSurrogates(input: string): string {
  return input.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:[^\uD800-\uDBFF]|^)[\uDC00-\uDFFF]/g, (m) => {
    if (m.length === 2) return `${m[0]}\uFFFD`;
    return '\uFFFD';
  });
}

export function isValidThoughtSignature(sig: unknown): sig is string {
  return typeof sig === 'string' && sig.length > 0 && sig.length % 4 === 0 && BASE64_SIGNATURE_RE.test(sig);
}

export function sanitizeJsonSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} };
  }
  const walk = (node: unknown): unknown => {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(walk);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      if (JSON_SCHEMA_META_KEYS.has(k)) continue;
      out[k] = walk(v);
    }
    return out;
  };
  return walk(schema) as Record<string, unknown>;
}

export function parseToolArguments(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore malformed args and fall back
  }
  return {};
}

export function extractReplayBlocks(
  message: AssistantMessage,
  targetProvider: string,
  targetModel: string,
): readonly VertexReplayBlock[] | undefined {
  if (!message.source || message.source.kind !== 'model') return undefined;
  if (message.source.provider !== targetProvider || message.source.model !== targetModel) return undefined;
  const raw = message.source.replayState as Partial<ReplayEnvelope> | undefined;
  if (!raw || typeof raw !== 'object') return undefined;
  const resp = raw.response as Partial<VertexReplayState> | undefined;
  if (!resp || resp.kind !== 'dsh-vertex' || resp.version !== 1) return undefined;
  if (resp.provider !== targetProvider || resp.model !== targetModel) return undefined;
  if (!Array.isArray(raw.blocks) || raw.blocks.length !== message.content.length) return undefined;
  return raw.blocks as readonly VertexReplayBlock[];
}

export function flattenText(blocks: readonly ContentBlock[]): string {
  return blocks
    .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('');
}

function collectImageRefs(blocks: readonly ContentBlock[], refs: Map<string, ImageAttachmentRef>): void {
  for (const block of blocks) {
    if (block.type === 'image' && block.offloaded !== true) {
      refs.set(block.attachment.attachmentId, block.attachment);
    }
  }
}

export function resolveImageTarget(
  ref: ImageAttachmentRef,
  config: Pick<ResolvedVertexConfig, 'requestImagePixelBudget' | 'requestImageMaxBytes'>,
) {
  return {
    ...requestImageDimensions(ref.width, ref.height, config.requestImagePixelBudget),
    maxBytes: config.requestImageMaxBytes,
  };
}

/**
 * Prepare attachments, verify offload bounds, and extract leading system prompt + tool name lookup.
 */
export async function prepareRequestContext(
  options: GenerateOptions,
  config: ResolvedVertexConfig,
  modelSupportsImages: boolean,
  deps: ImagePreparationDeps,
): Promise<PreparedRequestContext> {
  for (const message of options.messages) {
    if (message.role !== 'developer' && message.content.some((b) => b.type === 'tool-addition' || b.type === 'tool-removal')) {
      throw new LlmError('Tool-change blocks require developer role', 'UNSUPPORTED_CONTENT');
    }
    if (
      message.role !== 'user' &&
      message.role !== 'tool' &&
      message.role !== 'assistant' &&
      contentHasImage(message.content)
    ) {
      throw new LlmError(`dsh-vertex cannot represent image content in a ${message.role} message`, 'UNSUPPORTED_CONTENT');
    }
    if (message.role === 'system' && message.content.some((b) => b.type !== 'text')) {
      throw new LlmError('dsh-vertex cannot represent non-text system messages', 'UNSUPPORTED_CONTENT');
    }
  }

  const systemParts: string[] = [];
  if (options.system) systemParts.push(options.system);
  let start = 0;
  for (const msg of options.messages) {
    if (msg.role !== 'system') break;
    const text = flattenText(msg.content);
    if (text) systemParts.push(text);
    start++;
  }
  const systemPrompt = systemParts.filter(Boolean).join('\n\n') || undefined;
  const bodyMessages = options.messages.slice(start);

  const hasImage = bodyMessages.some((m) => contentHasImage(m.content));
  const requestImages = new Map<string, RequestImageAttachment>();
  const resolveAccess = (ref: ImageAttachmentRef): ImageAttachmentAccess | undefined =>
    deps.attachments ? deps.resolveImageAccess(deps.attachments, ref) : undefined;

  let effectiveMessages: readonly RequestMessage[] = bodyMessages;

  if (hasImage) {
    if (!modelSupportsImages) {
      throw new LlmError(`Model "${options.model}" does not support image input`, 'UNSUPPORTED_CONTENT');
    }
    if (!deps.attachments) {
      throw new LlmError('dsh-vertex image input requires the durable attachment service', 'UNSUPPORTED_CONTENT');
    }

    const refs = new Map<string, ImageAttachmentRef>();
    for (const msg of bodyMessages) {
      collectImageRefs(msg.content, refs);
    }

    const ordered = [...refs.values()];
    const prepared = await Promise.all(
      ordered.map((ref) => deps.attachments!.readImageRequest(ref, resolveImageTarget(ref, config), options.signal)),
    );
    for (const [idx, ref] of ordered.entries()) {
      requestImages.set(ref.attachmentId, prepared[idx]);
    }

    const offloadCount = requiredImageOffload(
      bodyMessages,
      {
        representation: 'base64',
        maxBytes: config.maxRequestImageBytes,
        maxImages: config.maxRequestImages,
        countQuantum: config.imageOffloadCountQuantum,
      },
      (block) => requestImages.get(block.attachment.attachmentId)?.bytes ?? 0,
    );
    if (offloadCount > 0) {
      throw new LlmError(
        `dsh-vertex request images exceed the route image budget; ${offloadCount} oldest occurrence(s) must be offloaded.`,
        IMAGE_OFFLOAD_REQUIRED_CODE,
        { offloadImages: offloadCount },
      );
    }

    effectiveMessages = projectOffloadedImages(bodyMessages, (ref) => offloadedImageText(ref, resolveAccess(ref)));
  }

  const toolNames = new Map<string, string>();
  for (const msg of effectiveMessages) {
    if (msg.role === 'assistant') {
      for (const block of msg.content) {
        if (block.type === 'tool-call') {
          toolNames.set(block.id, block.name);
        }
      }
    }
  }

  return {
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    messages: effectiveMessages,
    requestImages,
    resolveImageAccess: resolveAccess,
    toolNames,
  };
}

function getGeminiMajorVersion(modelId: string): number | undefined {
  const match = modelId.toLowerCase().match(/(?:^|\/)gemini(?:-live)?-(\d+)/);
  return match ? Number.parseInt(match[1], 10) : undefined;
}

function resolveThinkingBudget(modelId: string, effort: VertexReasoningEffort): number | undefined {
  const lower = modelId.toLowerCase();
  const isPro = lower.includes('pro');
  switch (effort) {
    case 'off':
      // Gemini 2.5 Pro cannot disable thinking completely (min 128)
      return isPro ? 128 : 0;
    case 'minimal':
      return 1024;
    case 'low':
      return 4096;
    case 'medium':
      return 8192;
    case 'high':
      return 24576;
    case 'xhigh':
    case 'max':
      return 32768;
  }
}

function usesThinkingLevelConfig(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  if (lower.includes('gemini-nano-banana')) return true;
  const major = getGeminiMajorVersion(lower);
  return major !== undefined && major >= 3;
}

type CanonicalWireThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

function clampOfficialThinkingLevel(
  effort: VertexReasoningEffort,
  modelId: string,
): CanonicalWireThinkingLevel {
  const lower = modelId.toLowerCase();
  const major = getGeminiMajorVersion(lower);
  const isG4 = major !== undefined && major >= 4;

  if (lower.includes('gemini-3-pro-image')) {
    return 'high';
  }
  if (lower.includes('gemini-3.1-flash-lite-image') || lower.includes('gemini-3.1-flash-image')) {
    return effort === 'off' || effort === 'minimal' || effort === 'low' ? 'minimal' : 'high';
  }
  if (lower.includes('gemini-nano-banana')) {
    if (effort === 'off' || effort === 'minimal') return 'minimal';
    if (effort === 'low' || effort === 'medium') return 'medium';
    return 'high';
  }
  if (lower.includes('gemini-3-pro') && !lower.includes('3.1')) {
    return effort === 'off' || effort === 'minimal' || effort === 'low' ? 'low' : 'high';
  }
  if (isG4 || lower.includes('gemini-3.8-flash') || lower.includes('gemini-3.1-pro')) {
    if (effort === 'off' || effort === 'minimal' || effort === 'low') return 'low';
    if (effort === 'medium') return 'medium';
    if (effort === 'high') return 'high';
    return isG4 && (lower.includes('hydrogen') || lower.includes('neon')) ? 'xhigh' : 'high';
  }
  // Remaining Gemini 3.x models (`gemini-3.1-flash-lite`, `gemini-3.5-flash-lite`, `gemini-3.6-flash`, `gemini-3-flash`, robotics)
  if (effort === 'off' || effort === 'minimal') return 'minimal';
  if (effort === 'low') return 'low';
  if (effort === 'medium') return 'medium';
  return 'high';
}

function resolveThinkingLevelEnum(
  effort: VertexReasoningEffort,
  modelId: string,
): 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH' | 'XHIGH' {
  return clampOfficialThinkingLevel(effort, modelId).toUpperCase() as
    | 'MINIMAL'
    | 'LOW'
    | 'MEDIUM'
    | 'HIGH'
    | 'XHIGH';
}

function resolveInteractionsThinkingLevel(
  effort: VertexReasoningEffort,
  modelId: string,
  isSessionTitle = false,
): CanonicalWireThinkingLevel | undefined {
  const lower = modelId.toLowerCase();
  const major = getGeminiMajorVersion(lower);
  const isG4 = major !== undefined && major >= 4;
  if (effort === 'off') {
    const requiresLowForTitle =
      isG4 || lower.includes('gemini-3.8-flash') || lower.includes('gemini-3.1-pro');
    return requiresLowForTitle && isSessionTitle ? 'low' : undefined;
  }
  return clampOfficialThinkingLevel(effort, modelId);
}

function resolveEffectiveReasoningEffort(
  options: { purpose?: GenerateOptions['purpose']; reasoningEffort?: string },
  config: ResolvedVertexConfig,
  modelConfig?: VertexModelConfig,
): VertexReasoningEffort | undefined {
  if (options.purpose === 'session-title') return 'off';
  if (modelConfig?.reasoning === false) return undefined;
  const candidate =
    (options.reasoningEffort as VertexReasoningEffort | undefined) ??
    modelConfig?.defaultReasoningEffort ??
    config.reasoningEffort;
  return candidate;
}

function developerMessageToText(msg: Extract<Message, { role: 'developer' }>, options: GenerateOptions): string {
  const lines: string[] = [];
  for (const block of msg.content) {
    if (block.type === 'text' && block.text) {
      lines.push(block.text);
    } else if (block.type === 'tool-addition') {
      const tool = options.tools?.find((t) => t.name === block.toolName);
      if (!tool) {
        throw new LlmError(`dsh-vertex tool update references undeclared tool "${block.toolName}"`, 'INVALID_REQUEST');
      }
      lines.push(`Tool enabled: ${tool.name} - ${tool.description}`);
    } else if (block.type === 'tool-removal') {
      lines.push(`Tool disabled: ${block.toolName}`);
    }
  }
  return lines.join('\n');
}

function normalizeToolCallIdForGoogle(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'call_0';
}

function requiresExplicitToolCallId(modelId: string): boolean {
  const major = getGeminiMajorVersion(modelId);
  return major === undefined || major >= 3 || modelId.includes('claude') || modelId.includes('gpt');
}

function activeToolsOf(options: GenerateOptions): ToolSchema[] {
  return (options.tools ?? []).filter((t) => !t.deferLoading);
}

function renderContentPartsForGemini(
  blocks: readonly ContentBlock[],
  prep: PreparedRequestContext,
): Array<Record<string, unknown>> {
  const parts: Array<Record<string, unknown>> = [];
  for (const block of blocks) {
    if (block.type === 'text') {
      if (block.text) parts.push({ text: sanitizeSurrogates(block.text) });
    } else if (block.type === 'image') {
      const reqImg = prep.requestImages.get(block.attachment.attachmentId);
      if (!reqImg) {
        throw new LlmError(`Missing prepared request image ${block.attachment.attachmentId}`, 'INVALID_REQUEST');
      }
      parts.push({ text: requestImageHandleText(block.attachment, reqImg, prep.resolveImageAccess(block.attachment)) });
      parts.push({
        inlineData: {
          mimeType: reqImg.mediaType,
          data: Buffer.from(reqImg.data).toString('base64'),
        },
      });
    }
  }
  return parts;
}

function resolveEffectiveImageConfig(
  modelConfig?: VertexModelConfig,
  override?: VertexImageGenerationConfig,
): {
  responseModalities: Array<'TEXT' | 'IMAGE'>;
  aspectRatio?: string;
  imageSize?: string;
} {
  const modalities = override?.responseModalities ?? modelConfig?.imageConfig?.responseModalities;
  return {
    responseModalities: modalities && modalities.length > 0 ? [...modalities] : ['TEXT', 'IMAGE'],
    aspectRatio: override?.aspectRatio ?? modelConfig?.imageConfig?.aspectRatio,
    imageSize: override?.imageSize ?? modelConfig?.imageConfig?.imageSize,
  };
}

export function buildGeminiGenerationConfig(params: {
  modelId: string;
  config: ResolvedVertexConfig;
  modelConfig?: VertexModelConfig;
  reasoningEffort?: VertexReasoningEffort;
  purpose?: GenerateOptions['purpose'];
  temperature?: number;
  maxTokens?: number;
  stop?: readonly string[];
  imageOverride?: VertexImageGenerationConfig;
}): Record<string, unknown> {
  const effort = resolveEffectiveReasoningEffort(
    { purpose: params.purpose, reasoningEffort: params.reasoningEffort },
    params.config,
    params.modelConfig,
  );
  const isImageModel = isImageGenerationModel(params.modelId, params.modelConfig) || params.imageOverride !== undefined;
  const isNanoBanana = params.modelId.toLowerCase().includes('gemini-nano-banana');
  const generationConfig: Record<string, unknown> = {};
  if (params.temperature !== undefined && !isNanoBanana) {
    generationConfig.temperature = params.temperature;
  }
  generationConfig.maxOutputTokens =
    params.maxTokens ?? params.modelConfig?.maxTokens ?? params.config.defaultMaxTokens;
  if (params.stop && params.stop.length > 0) {
    generationConfig.stopSequences = params.stop;
  }

  if (effort !== undefined) {
    if (usesThinkingLevelConfig(params.modelId)) {
      generationConfig.thinkingConfig = {
        includeThoughts: effort !== 'off',
        thinkingLevel: resolveThinkingLevelEnum(effort, params.modelId),
      };
    } else {
      const budget = resolveThinkingBudget(params.modelId, effort);
      generationConfig.thinkingConfig = {
        includeThoughts: effort !== 'off',
        ...(budget !== undefined ? { thinkingBudget: budget } : {}),
      };
    }
  }

  if (isImageModel) {
    const imgCfg = resolveEffectiveImageConfig(params.modelConfig, params.imageOverride);
    generationConfig.responseModalities = imgCfg.responseModalities;
    const wireImageCfg: Record<string, string> = {};
    if (imgCfg.aspectRatio && imgCfg.aspectRatio !== 'auto') {
      wireImageCfg.aspectRatio = imgCfg.aspectRatio;
    }
    if (imgCfg.imageSize && imgCfg.imageSize !== 'auto') {
      wireImageCfg.imageSize = imgCfg.imageSize;
    }
    if (Object.keys(wireImageCfg).length > 0) {
      generationConfig.imageConfig = wireImageCfg;
    }
  }

  return generationConfig;
}

const SAFETY_CATEGORY_MAP: ReadonlyArray<{
  key: keyof VertexSafetySettingsConfig;
  geminiCategory: string;
  interactionsType: string;
}> = [
  { key: 'harassment', geminiCategory: 'HARM_CATEGORY_HARASSMENT', interactionsType: 'harassment' },
  { key: 'hateSpeech', geminiCategory: 'HARM_CATEGORY_HATE_SPEECH', interactionsType: 'hate_speech' },
  { key: 'sexuallyExplicit', geminiCategory: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', interactionsType: 'sexually_explicit' },
  { key: 'dangerousContent', geminiCategory: 'HARM_CATEGORY_DANGEROUS_CONTENT', interactionsType: 'dangerous_content' },
  { key: 'civicIntegrity', geminiCategory: 'HARM_CATEGORY_CIVIC_INTEGRITY', interactionsType: 'civic_integrity' },
];

/**
 * Convert plugin `safetySettings` into Vertex AI native GenerateContent `safetySettings` entries.
 */
export function buildGeminiSafetySettings(
  safety?: VertexSafetySettingsConfig,
): Array<{ category: string; threshold: Exclude<VertexSafetyThreshold, 'DEFAULT'> }> | undefined {
  if (!safety) return undefined;
  const out: Array<{ category: string; threshold: Exclude<VertexSafetyThreshold, 'DEFAULT'> }> = [];
  for (const entry of SAFETY_CATEGORY_MAP) {
    const val = safety[entry.key];
    if (val && val !== 'DEFAULT') {
      out.push({ category: entry.geminiCategory, threshold: val });
    }
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Convert plugin `safetySettings` into Vertex Agent Platform Interactions API `safety_settings` entries.
 */
export function buildInteractionsSafetySettings(
  safety?: VertexSafetySettingsConfig,
): Array<{ type: string; threshold: string }> | undefined {
  if (!safety) return undefined;
  const out: Array<{ type: string; threshold: string }> = [];
  for (const entry of SAFETY_CATEGORY_MAP) {
    const val = safety[entry.key];
    if (val && val !== 'DEFAULT') {
      out.push({ type: entry.interactionsType, threshold: val.toLowerCase() });
    }
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Build request body for Vertex AI native `:streamGenerateContent` / `:generateContent`.
 */
export function buildGenerateContentPayload(
  options: GenerateOptions,
  prep: PreparedRequestContext,
  config: ResolvedVertexConfig,
  modelConfig?: VertexModelConfig,
  imageOverride?: VertexImageGenerationConfig,
): Record<string, unknown> {
  const contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> = [];
  const major = getGeminiMajorVersion(options.model);
  const useIds = requiresExplicitToolCallId(options.model);
  const supportsMultimodalToolResp = major === undefined || major >= 3;

  const pushUserParts = (parts: Array<Record<string, unknown>>) => {
    if (parts.length === 0) return;
    const prev = contents[contents.length - 1];
    if (prev && prev.role === 'user') {
      prev.parts.push(...parts);
    } else {
      contents.push({ role: 'user', parts: [...parts] });
    }
  };

  for (const msg of prep.messages) {
    if (msg.role === 'system') {
      const txt = flattenText(msg.content).trim();
      if (txt) {
        pushUserParts([{ text: `<system-reminder>\n${sanitizeSurrogates(txt)}\n</system-reminder>` }]);
      }
      continue;
    }

    if (msg.role === 'developer') {
      const txt = developerMessageToText(msg, options).trim();
      if (txt) {
        pushUserParts([{ text: `<system-reminder>\n${sanitizeSurrogates(txt)}\n</system-reminder>` }]);
      }
      continue;
    }

    if (msg.role === 'assistant') {
      const replayBlocks = extractReplayBlocks(msg, options.provider, options.model);
      const parts: Array<Record<string, unknown>> = [];
      for (const [idx, block] of msg.content.entries()) {
        const replay = replayBlocks?.[idx];
        const sig = replay && isValidThoughtSignature(replay.thoughtSignature) ? replay.thoughtSignature : undefined;

        if (block.type === 'text') {
          if (replay?.synthetic && !sig) continue;
          if (!block.text && !sig) continue;
          parts.push({
            text: sanitizeSurrogates(block.text),
            ...(sig ? { thoughtSignature: sig } : {}),
          });
        } else if (block.type === 'reasoning') {
          if (replayBlocks) {
            if (!block.text && !sig) continue;
            parts.push({
              thought: true,
              text: sanitizeSurrogates(block.text),
              ...(sig ? { thoughtSignature: sig } : {}),
            });
          } else if (block.text.trim()) {
            parts.push({ text: sanitizeSurrogates(block.text) });
          }
        } else if (block.type === 'tool-call') {
          parts.push({
            functionCall: {
              name: block.name,
              args: parseToolArguments(block.arguments),
              ...(useIds ? { id: normalizeToolCallIdForGoogle(block.id) } : {}),
            },
            ...(sig ? { thoughtSignature: sig } : {}),
          });
        } else if (block.type === 'image') {
          const reqImg = block.offloaded === true ? undefined : prep.requestImages.get(block.attachment.attachmentId);
          if (reqImg) {
            parts.push({
              inlineData: {
                mimeType: reqImg.mediaType,
                data: Buffer.from(reqImg.data).toString('base64'),
              },
              ...(sig ? { thoughtSignature: sig } : {}),
            });
          } else if (sig) {
            parts.push({ text: '', thoughtSignature: sig });
          }
        }
      }
      if (parts.length > 0) {
        contents.push({ role: 'model', parts });
      }
      continue;
    }

    if (msg.role === 'tool') {
      const toolName = prep.toolNames.get(msg.toolCallId) ?? 'unknown';
      const rawText = msg.content
        .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
        .map((b) => b.text)
        .join('\n');
      const images = msg.content.filter((b): b is Extract<ContentBlock, { type: 'image' }> => b.type === 'image');
      const inlineParts = images.flatMap((img) => {
        const reqImg = prep.requestImages.get(img.attachment.attachmentId);
        if (!reqImg) return [];
        return [
          {
            inlineData: {
              mimeType: reqImg.mediaType,
              data: Buffer.from(reqImg.data).toString('base64'),
            },
          },
        ];
      });
      const responseValue = rawText
        ? sanitizeSurrogates(rawText)
        : inlineParts.length > 0
          ? '(see attached image)'
          : '(no output)';

      const fnRespPart: Record<string, unknown> = {
        functionResponse: {
          name: toolName,
          response: msg.isError ? { error: responseValue } : { output: responseValue },
          ...(useIds ? { id: normalizeToolCallIdForGoogle(msg.toolCallId) } : {}),
          ...(supportsMultimodalToolResp && inlineParts.length > 0 ? { parts: inlineParts } : {}),
        },
      };
      pushUserParts([fnRespPart]);
      if (!supportsMultimodalToolResp && inlineParts.length > 0) {
        pushUserParts([{ text: 'Attached tool result image(s):' }, ...inlineParts]);
      }
      continue;
    }

    // User message
    if (msg.content.length > 0) {
      pushUserParts(renderContentPartsForGemini(msg.content, prep));
    }
  }

  const tools = activeToolsOf(options);
  const safetySettings = buildGeminiSafetySettings(config.safetySettings);
  const generationConfig = buildGeminiGenerationConfig({
    modelId: options.model,
    config,
    modelConfig,
    reasoningEffort: options.reasoningEffort as VertexReasoningEffort | undefined,
    purpose: options.purpose,
    temperature: options.temperature,
    maxTokens: options.maxTokens,
    stop: options.stop,
    imageOverride,
  });

  return {
    contents,
    ...(prep.systemPrompt ? { systemInstruction: { parts: [{ text: sanitizeSurrogates(prep.systemPrompt) }] } } : {}),
    ...(tools.length > 0
      ? {
          tools: [
            {
              functionDeclarations: tools.map((tool) => ({
                name: tool.name,
                description: tool.description,
                parametersJsonSchema: sanitizeJsonSchema(tool.parameters),
              })),
            },
          ],
        }
      : {}),
    ...(safetySettings ? { safetySettings } : {}),
    ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
  };
}

function renderInteractionsParts(
  blocks: readonly ContentBlock[],
  prep: PreparedRequestContext,
): Array<Record<string, unknown>> {
  const parts: Array<Record<string, unknown>> = [];
  for (const block of blocks) {
    if (block.type === 'text') {
      if (block.text) parts.push({ type: 'text', text: sanitizeSurrogates(block.text) });
    } else if (block.type === 'image') {
      const reqImg = prep.requestImages.get(block.attachment.attachmentId);
      if (!reqImg) {
        throw new LlmError(`Missing prepared request image ${block.attachment.attachmentId}`, 'INVALID_REQUEST');
      }
      parts.push({
        type: 'text',
        text: requestImageHandleText(block.attachment, reqImg, prep.resolveImageAccess(block.attachment)),
      });
      parts.push({
        type: 'image',
        mime_type: reqImg.mediaType,
        data: Buffer.from(reqImg.data).toString('base64'),
      });
    }
  }
  return parts;
}

export type InteractionsInputFormat = 'step_list' | 'turn_list';

/**
 * Choose the default Interactions API `input` format for a model or agent.
 * Gemini 4+ (and Gemini 3.8+) endpoints operate on the steps-based API schema (`step_list`).
 */
export function defaultInteractionsInputFormat(modelId: string): InteractionsInputFormat {
  const lower = modelId.toLowerCase();
  const major = getGeminiMajorVersion(lower);
  if (major !== undefined && major >= 4) return 'step_list';
  if (lower.includes('gemini-3.8')) return 'step_list';
  return 'turn_list';
}

function buildToolResultItem(
  msg: Extract<Message, { role: 'tool' }>,
  prep: PreparedRequestContext,
  wrapTextAsContentArray: boolean,
): Record<string, unknown> {
  const toolName = prep.toolNames.get(msg.toolCallId) ?? 'unknown';
  const resultParts = renderInteractionsParts(msg.content, prep);
  const rawText = flattenText(msg.content);
  const textContent = sanitizeSurrogates(rawText || '(no output)');
  const resultValue = resultParts.some((p) => p.type === 'image')
    ? resultParts
    : wrapTextAsContentArray
      ? [{ type: 'text', text: textContent }]
      : textContent;
  return {
    type: 'function_result',
    call_id: normalizeToolCallIdForGoogle(msg.toolCallId),
    name: toolName,
    result: resultValue,
    ...(msg.isError ? { is_error: true } : {}),
  };
}

function buildAssistantInteractionItems(
  msg: Extract<Message, { role: 'assistant' }>,
  options: GenerateOptions,
  prep?: PreparedRequestContext,
): Array<Record<string, unknown>> {
  const replayBlocks = extractReplayBlocks(msg, options.provider, options.model);
  const items: Array<Record<string, unknown>> = [];
  for (const [idx, block] of msg.content.entries()) {
    const replay = replayBlocks?.[idx];
    const sig = replay && isValidThoughtSignature(replay.thoughtSignature) ? replay.thoughtSignature : undefined;

    if (block.type === 'text') {
      if (replay?.synthetic && !sig) continue;
      if (block.text) {
        items.push({ type: 'text', text: sanitizeSurrogates(block.text) });
      }
    } else if (block.type === 'reasoning') {
      if (replayBlocks && (sig || block.text)) {
        items.push({
          type: 'thought',
          ...(sig ? { signature: sig } : {}),
          ...(block.text ? { summary: [{ type: 'text', text: sanitizeSurrogates(block.text) }] } : {}),
        });
      } else if (block.text.trim()) {
        items.push({ type: 'text', text: sanitizeSurrogates(block.text) });
      }
    } else if (block.type === 'tool-call') {
      items.push({
        type: 'function_call',
        id: normalizeToolCallIdForGoogle(block.id),
        name: block.name,
        arguments: parseToolArguments(block.arguments),
        ...(sig ? { signature: sig } : {}),
      });
    } else if (block.type === 'image') {
      const reqImg = block.offloaded === true ? undefined : prep?.requestImages.get(block.attachment.attachmentId);
      if (reqImg) {
        items.push({
          type: 'image',
          mime_type: reqImg.mediaType,
          data: Buffer.from(reqImg.data).toString('base64'),
          ...(sig ? { signature: sig } : {}),
        });
      }
    }
  }
  return items;
}

function systemReminderPart(
  msg: Extract<Message, { role: 'system' | 'developer' }>,
  options: GenerateOptions,
): Record<string, unknown> | undefined {
  const txt =
    msg.role === 'system' ? flattenText(msg.content).trim() : developerMessageToText(msg, options).trim();
  if (!txt) return undefined;
  return { type: 'text', text: `<system-reminder>\n${sanitizeSurrogates(txt)}\n</system-reminder>` };
}

function buildInteractionsTurns(
  options: GenerateOptions,
  prep: PreparedRequestContext,
): Array<{ role: 'user' | 'model'; content: Array<Record<string, unknown>> }> {
  const turns: Array<{ role: 'user' | 'model'; content: Array<Record<string, unknown>> }> = [];
  const pushUserItems = (items: Array<Record<string, unknown>>) => {
    if (items.length === 0) return;
    const prev = turns[turns.length - 1];
    if (prev && prev.role === 'user') {
      prev.content.push(...items);
    } else {
      turns.push({ role: 'user', content: [...items] });
    }
  };

  for (const msg of prep.messages) {
    if (msg.role === 'system' || msg.role === 'developer') {
      const part = systemReminderPart(msg, options);
      if (part) pushUserItems([part]);
      continue;
    }
    if (msg.role === 'assistant') {
      const content = buildAssistantInteractionItems(msg, options, prep);
      if (content.length > 0) turns.push({ role: 'model', content });
      continue;
    }
    if (msg.role === 'tool') {
      pushUserItems([buildToolResultItem(msg, prep, false)]);
      continue;
    }
    if (msg.content.length > 0) {
      pushUserItems(renderInteractionsParts(msg.content, prep));
    }
  }

  return turns;
}

function buildInteractionsSteps(
  options: GenerateOptions,
  prep: PreparedRequestContext,
): Array<Record<string, unknown>> {
  const steps: Array<Record<string, unknown>> = [];
  const pushUserInputItems = (items: Array<Record<string, unknown>>) => {
    if (items.length === 0) return;
    const prev = steps[steps.length - 1];
    if (prev && prev.type === 'user_input' && Array.isArray(prev.content)) {
      prev.content.push(...items);
    } else {
      steps.push({ type: 'user_input', content: [...items] });
    }
  };

  for (const msg of prep.messages) {
    if (msg.role === 'system' || msg.role === 'developer') {
      const part = systemReminderPart(msg, options);
      if (part) pushUserInputItems([part]);
      continue;
    }
    if (msg.role === 'assistant') {
      let pendingModelContent: Array<Record<string, unknown>> = [];
      const flushModelOutput = () => {
        if (pendingModelContent.length > 0) {
          steps.push({ type: 'model_output', content: pendingModelContent });
          pendingModelContent = [];
        }
      };
      for (const item of buildAssistantInteractionItems(msg, options, prep)) {
        if (item.type === 'text' || item.type === 'image') {
          pendingModelContent.push(item);
        } else {
          flushModelOutput();
          steps.push(item);
        }
      }
      flushModelOutput();
      continue;
    }
    if (msg.role === 'tool') {
      steps.push(buildToolResultItem(msg, prep, true));
      continue;
    }
    if (msg.content.length > 0) {
      pushUserInputItems(renderInteractionsParts(msg.content, prep));
    }
  }

  return steps;
}

/**
 * Build request body for Agent Platform Interactions API (`/interactions`).
 */
export function buildInteractionsPayload(
  options: GenerateOptions,
  prep: PreparedRequestContext,
  config: ResolvedVertexConfig,
  modelConfig?: VertexModelConfig,
  inputFormat: InteractionsInputFormat = defaultInteractionsInputFormat(options.model),
): Record<string, unknown> {
  const isAgent = modelConfig?.isAgent === true || options.model.startsWith('agent:');
  const cleanId = options.model.startsWith('agent:') ? options.model.slice('agent:'.length) : options.model;

  let inputPayload: unknown;
  if (inputFormat === 'step_list') {
    inputPayload = buildInteractionsSteps(options, prep);
  } else {
    const turns = buildInteractionsTurns(options, prep);
    inputPayload = isAgent && turns.length === 1 && turns[0].role === 'user' ? turns[0].content : turns;
  }

  if (isAgent) {
    const isDeepResearch = cleanId.toLowerCase().includes('deep-research');
    // Interactions Agent calls accept `agent` + `input` without `generation_config`.
    // Managed Deep Research agents require `background: true` and `store: true`.
    return {
      agent: cleanId,
      input: inputPayload,
      ...(prep.systemPrompt ? { system_instruction: sanitizeSurrogates(prep.systemPrompt) } : {}),
      ...(isDeepResearch ? { background: true } : {}),
      store: isDeepResearch ? true : config.interactions.store,
      stream: true,
    };
  }

  const tools = activeToolsOf(options);
  const safetySettings = buildInteractionsSafetySettings(config.safetySettings);
  const effort = resolveEffectiveReasoningEffort(options, config, modelConfig);
  const isImageModel = isImageGenerationModel(options.model, modelConfig);
  const isNanoBanana = options.model.toLowerCase().includes('gemini-nano-banana');
  const generationConfig: Record<string, unknown> = {
    max_output_tokens: options.maxTokens ?? modelConfig?.maxTokens ?? config.defaultMaxTokens,
  };
  if (options.temperature !== undefined && !isNanoBanana) generationConfig.temperature = options.temperature;
  if (options.stop && options.stop.length > 0) generationConfig.stop_sequences = options.stop;
  if (effort !== undefined) {
    const level = resolveInteractionsThinkingLevel(effort, options.model, options.purpose === 'session-title');
    if (level !== undefined) {
      generationConfig.thinking_level = level;
      generationConfig.thinking_summaries = config.interactions.thinkingSummaries ? 'auto' : 'none';
    } else {
      generationConfig.thinking_summaries = 'none';
    }
  }
  if (isImageModel) {
    const imgCfg = resolveEffectiveImageConfig(modelConfig);
    generationConfig.response_modalities = imgCfg.responseModalities.map((m) => m.toLowerCase());
  }

  return {
    model: cleanId,
    input: inputPayload,
    ...(prep.systemPrompt ? { system_instruction: sanitizeSurrogates(prep.systemPrompt) } : {}),
    ...(tools.length > 0
      ? {
          tools: tools.map((tool) => ({
            type: 'function',
            name: tool.name,
            description: tool.description,
            parameters: sanitizeJsonSchema(tool.parameters),
          })),
        }
      : {}),
    ...(safetySettings ? { safety_settings: safetySettings } : {}),
    generation_config: generationConfig,
    store: config.interactions.store,
    stream: true,
  };
}

/**
 * Build request body for Vertex Model Garden OpenAI-compatible `/endpoints/openapi/chat/completions`.
 */
export function buildOpenAICompatPayload(
  options: GenerateOptions,
  prep: PreparedRequestContext,
  config: ResolvedVertexConfig,
  modelConfig?: VertexModelConfig,
): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = [];
  if (prep.systemPrompt) {
    messages.push({ role: 'system', content: sanitizeSurrogates(prep.systemPrompt) });
  }

  for (const msg of prep.messages) {
    if (msg.role === 'system') {
      const txt = flattenText(msg.content);
      if (txt) messages.push({ role: 'system', content: sanitizeSurrogates(txt) });
      continue;
    }

    if (msg.role === 'developer') {
      const txt = developerMessageToText(msg, options);
      if (txt) messages.push({ role: 'system', content: sanitizeSurrogates(txt) });
      continue;
    }

    if (msg.role === 'assistant') {
      const text = flattenText(msg.content);
      const reasoning = msg.content
        .filter((b): b is Extract<ContentBlock, { type: 'reasoning' }> => b.type === 'reasoning')
        .map((b) => b.text)
        .join('');
      const toolCalls = msg.content
        .filter((b): b is Extract<ContentBlock, { type: 'tool-call' }> => b.type === 'tool-call')
        .map((b) => ({
          id: b.id,
          type: 'function',
          function: {
            name: b.name,
            arguments: b.arguments,
          },
        }));

      messages.push({
        role: 'assistant',
        content: text || null,
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
      continue;
    }

    if (msg.role === 'tool') {
      const txt = flattenText(msg.content) || '(no output)';
      messages.push({
        role: 'tool',
        tool_call_id: msg.toolCallId,
        content: sanitizeSurrogates(txt),
      });
      continue;
    }

    // User message
    if (msg.content.length > 0) {
      const hasImage = msg.content.some((b) => b.type === 'image');
      if (!hasImage) {
        messages.push({ role: 'user', content: sanitizeSurrogates(flattenText(msg.content)) });
      } else {
        const parts: Array<Record<string, unknown>> = [];
        for (const block of msg.content) {
          if (block.type === 'text' && block.text) {
            parts.push({ type: 'text', text: sanitizeSurrogates(block.text) });
          } else if (block.type === 'image') {
            const reqImg = prep.requestImages.get(block.attachment.attachmentId);
            if (reqImg) {
              parts.push({
                type: 'text',
                text: requestImageHandleText(block.attachment, reqImg, prep.resolveImageAccess(block.attachment)),
              });
              parts.push({
                type: 'image_url',
                image_url: {
                  url: `data:${reqImg.mediaType};base64,${Buffer.from(reqImg.data).toString('base64')}`,
                },
              });
            }
          }
        }
        messages.push({ role: 'user', content: parts });
      }
    }
  }

  const tools = activeToolsOf(options);
  const effort = resolveEffectiveReasoningEffort(options, config, modelConfig);

  return {
    model: options.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: options.maxTokens ?? modelConfig?.maxTokens ?? config.defaultMaxTokens,
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    ...(options.stop && options.stop.length > 0 ? { stop: options.stop } : {}),
    ...(effort && effort !== 'off' && effort !== 'minimal'
      ? { reasoning_effort: effort === 'max' || effort === 'xhigh' ? 'high' : effort }
      : {}),
    ...(tools.length > 0
      ? {
          tools: tools.map((t) => ({
            type: 'function',
            function: {
              name: t.name,
              description: t.description,
              parameters: sanitizeJsonSchema(t.parameters),
            },
          })),
        }
      : {}),
  };
}
