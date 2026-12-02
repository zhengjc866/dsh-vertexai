/**
 * {@link LlmAdapter} implementation bridging DSH's `ctx.llm` runtime to
 * Google Cloud Vertex AI & Gemini Enterprise Agent Platform API.
 *
 * @module dsh-vertex/adapter
 */

import {
  LlmAdapter,
  LlmError,
  type GenerateOptions,
  type ImageAttachmentAccess,
  type LlmModelBadge,
  type LlmModelInfo,
  type LlmModelReasoningInfo,
  type LlmProviderInfo,
  type LlmReasoningEffortInfo,
  type LlmResolvedModelInfo,
  type ModelModality,
  type PreparedAdapterCall,
  type ReasoningEffortId,
  type ResolvedRetryPolicy,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm';
import type { AttachmentStore, ImageAttachmentRef, ImageRequestTarget } from '@deepseek-ai/dsh-attachment';
import { brandString } from '@deepseek-ai/dsh-brand';
import type { ResolvedVertexAuth } from './auth.ts';
import type { ResolvedVertexConfig } from './config.ts';
import { flattenText, prepareRequestContext, resolveImageTarget } from './convert.ts';
import type { ProxyTransportManager, ResolvedProxyPolicy } from './proxy.ts';
import {
  getDefaultModelThinkingProfile,
  isImageGenerationModel,
  isMaaSModelId,
  resolveEffectiveApiMode,
  type VertexApiMode,
  type VertexModelConfig,
  type VertexReasoningEffort,
} from './shared.ts';
import { executeVertexStream, type SavedGeneratedImageResult } from './transports.ts';
import type { RecordVertexUsageInput } from './usage.ts';

export interface SaveAdapterGeneratedImageInput {
  bytes: Uint8Array;
  mediaType: string;
  model: string;
  prompt: string;
  aspectRatio?: string;
  imageSize?: string;
  apiMode: Exclude<VertexApiMode, 'auto'>;
}

export interface VertexAdapterDeps {
  getConfig: () => ResolvedVertexConfig;
  getProxyPolicy: (config: ResolvedVertexConfig) => ResolvedProxyPolicy;
  resolveAuth: (config: ResolvedVertexConfig, proxyPolicy: ResolvedProxyPolicy, signal?: AbortSignal) => Promise<ResolvedVertexAuth>;
  transport: ProxyTransportManager;
  resolveAttachments: () => AttachmentStore | undefined;
  resolveImageAccess: (attachments: AttachmentStore, ref: ImageAttachmentRef) => ImageAttachmentAccess | undefined;
  onSaveGeneratedImage?: (input: SaveAdapterGeneratedImageInput) => Promise<{ fileName: string; filePath: string }>;
  onUsageRecord?: (entry: RecordVertexUsageInput) => unknown;
}

const EFFORT_LABELS: Record<VertexReasoningEffort, { name: string; description: string }> = {
  off: {
    name: 'Off',
    description:
      'Disable thinking where supported; suppresses thought summaries and uses lowest allowed level on thinking-required models',
  },
  minimal: { name: 'Minimal', description: 'Minimal thinking budget for low latency' },
  low: { name: 'Low', description: 'Light reasoning for routine tasks' },
  medium: { name: 'Medium', description: 'Balanced reasoning depth and speed' },
  high: { name: 'High', description: 'Deep reasoning for complex coding & analysis' },
  xhigh: { name: 'XHigh', description: 'Extra-high reasoning depth for complex coding, math & architecture' },
  max: { name: 'Max', description: 'Maximum reasoning budget' },
};

function defaultModalitiesFor(modelId: string, cfg?: VertexModelConfig): readonly ModelModality[] {
  if (cfg?.input && cfg.input.length > 0) return [...cfg.input];
  const lower = modelId.toLowerCase();
  if (isImageGenerationModel(modelId, cfg) || lower.includes('gemini') || lower.includes('deepseek-v4')) {
    return ['text', 'image'];
  }
  return ['text'];
}

function latestUserPromptText(messages: GenerateOptions['messages']): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === 'user') {
      const txt = flattenText(msg.content).trim();
      if (txt) return txt.slice(0, 500);
    }
  }
  return 'chat-image';
}

function defaultReasoningFor(
  modelId: string,
  routeConfig: ResolvedVertexConfig,
  cfg?: VertexModelConfig,
): LlmModelReasoningInfo | undefined {
  const profile = getDefaultModelThinkingProfile(modelId, cfg);
  if (!profile) return undefined;

  const rawEfforts: readonly VertexReasoningEffort[] =
    cfg?.reasoningEfforts && cfg.reasoningEfforts.length > 0 ? cfg.reasoningEfforts : profile.efforts;

  const efforts: LlmReasoningEffortInfo[] = rawEfforts.map((id) => ({
    id: brandString<ReasoningEffortId>(id),
    name: EFFORT_LABELS[id].name,
    description: EFFORT_LABELS[id].description,
  }));

  const preferredDefault = cfg?.defaultReasoningEffort ?? profile.defaultEffort ?? routeConfig.reasoningEffort;
  const resolvedDefault = rawEfforts.includes(preferredDefault)
    ? preferredDefault
    : rawEfforts.includes(routeConfig.reasoningEffort)
      ? routeConfig.reasoningEffort
      : rawEfforts.includes('medium')
        ? 'medium'
        : rawEfforts[rawEfforts.length - 1];

  return {
    efforts,
    defaultEffort: brandString<ReasoningEffortId>(resolvedDefault),
  };
}

function badgeForModel(cfg: VertexModelConfig): LlmModelBadge | undefined {
  if (cfg.isAgent || cfg.id.startsWith('agent:')) {
    return { text: { en: 'Agent', zh: 'Agent' }, tone: 'info' };
  }
  if (isImageGenerationModel(cfg.id, cfg)) {
    return { text: { en: 'Image', zh: '生图' }, tone: 'info' };
  }
  if (cfg.apiMode === 'openapi' || isMaaSModelId(cfg.id)) {
    return { text: { en: 'MaaS', zh: 'MaaS' }, tone: 'neutral' };
  }
  return { text: { en: 'Vertex', zh: 'Vertex' }, tone: 'success' };
}

export class VertexLlmAdapter extends LlmAdapter {
  constructor(private readonly deps: VertexAdapterDeps) {
    super();
  }

  private assertOwned(config: ResolvedVertexConfig, provider: string): void {
    if (provider !== config.providerId) {
      throw new LlmError(`dsh-vertex does not own provider "${provider}"`, 'NO_ADAPTER');
    }
  }

  private findModelConfig(config: ResolvedVertexConfig, modelId: string): VertexModelConfig | undefined {
    return config.models.find((m) => m.id === modelId);
  }

  private buildResolvedModel(
    config: ResolvedVertexConfig,
    provider: string,
    modelId: string,
  ): LlmResolvedModelInfo {
    const modelCfg = this.findModelConfig(config, modelId);
    const reasoning = defaultReasoningFor(modelId, config, modelCfg);
    const inputModalities = defaultModalitiesFor(modelId, modelCfg);
    const contextWindow = modelCfg?.contextWindow ?? config.defaultContextWindow;
    const defaultMaxTokens = modelCfg?.maxTokens ?? config.defaultMaxTokens;

    return {
      provider,
      id: modelId,
      name: modelCfg?.name || modelId,
      ...(modelCfg?.description ? { description: modelCfg.description } : {}),
      inputModalities,
      context: { contextWindow },
      defaultMaxTokens,
      ...(reasoning ? { reasoning } : {}),
      ...(modelCfg?.systemPromptUpdate ? { systemPromptUpdate: modelCfg.systemPromptUpdate } : {}),
    };
  }

  providerInfo(provider: string): LlmProviderInfo {
    const cfg = this.deps.getConfig();
    return {
      id: provider,
      name: provider === cfg.providerId ? cfg.displayName : provider,
    };
  }

  providerRetryPolicy(provider: string): ResolvedRetryPolicy | undefined {
    const cfg = this.deps.getConfig();
    if (provider !== cfg.providerId) return undefined;
    return cfg.retryPolicy;
  }

  imageRequestTarget(provider: string, _model: string, image: ImageAttachmentRef): ImageRequestTarget {
    const cfg = this.deps.getConfig();
    this.assertOwned(cfg, provider);
    return resolveImageTarget(image, cfg);
  }

  async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const cfg = this.deps.getConfig();
    this.assertOwned(cfg, provider);
    if (!cfg.enabled) return [];

    return cfg.models.map((m) => ({
      provider,
      id: m.id,
      name: m.name || m.id,
      ...(m.description ? { description: m.description } : {}),
      inputModalities: defaultModalitiesFor(m.id, m),
      ...(badgeForModel(m) ? { badge: badgeForModel(m) } : {}),
    }));
  }

  async resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const cfg = this.deps.getConfig();
    this.assertOwned(cfg, provider);
    return this.buildResolvedModel(cfg, provider, model);
  }

  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    signal?.throwIfAborted();
    const snapshot = this.deps.getConfig();
    this.assertOwned(snapshot, provider);
    const resolvedModel = this.buildResolvedModel(snapshot, provider, model);

    return {
      model: resolvedModel,
      stream: (options) => this.streamWithSnapshot(options, snapshot),
    };
  }

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.streamWithSnapshot(options, this.deps.getConfig());
  }

  private async *streamWithSnapshot(options: GenerateOptions, config: ResolvedVertexConfig): AsyncIterable<StreamChunk> {
    this.assertOwned(config, options.provider);
    if (!config.enabled) {
      throw new LlmError(`dsh-vertex provider "${options.provider}" is currently disabled`, 'NO_ADAPTER');
    }

    const modelConfig = this.findModelConfig(config, options.model);
    const resolvedModel = this.buildResolvedModel(config, options.provider, options.model);

    if (options.reasoningEffort !== undefined) {
      const allowed = resolvedModel.reasoning?.efforts.map((e) => e.id) ?? [];
      if (!allowed.includes(options.reasoningEffort)) {
        throw new LlmError(
          `Model "${options.model}" does not support reasoning effort "${options.reasoningEffort}"`,
          'UNSUPPORTED_REASONING_EFFORT',
        );
      }
    }

    const proxyPolicy = this.deps.getProxyPolicy(config);
    const targetUrlForRoute = new URL(
      config.baseURL ||
        (config.location.toLowerCase() === 'global'
          ? 'https://aiplatform.googleapis.com'
          : `https://${config.location}-aiplatform.googleapis.com`),
    );
    const proxyUsed = this.deps.transport.routeFor(targetUrlForRoute, proxyPolicy).proxyLabel ?? 'direct';
    const startedAt = Date.now();
    let effectiveMode = resolveEffectiveApiMode({
      routeApiMode: config.apiMode,
      modelConfig,
      modelId: options.model,
      baseURL: config.baseURL,
      hasProjectLocation: Boolean(config.project && config.location),
      authMethod: config.authMode === 'api-key' ? 'api-key' : undefined,
    });
    let authMethod: string = config.authMode;
    let resolvedLocation = config.location;
    let ttftMs: number | undefined;
    let lastUsage: {
      inputTokens?: number;
      outputTokens?: number;
      reasoningTokens?: number;
      imageOutputTokens?: number;
      cacheReadTokens?: number;
      totalTokens?: number;
    } = {};

    const emitUsage = (ok: boolean, error?: unknown) => {
      if (!this.deps.onUsageRecord) return;
      const errCode = error instanceof LlmError ? error.code : error ? 'ERROR' : undefined;
      const errMsg = error instanceof Error ? error.message : error ? String(error) : undefined;
      Promise.resolve(
        this.deps.onUsageRecord({
          provider: options.provider,
          model: options.model,
          apiMode: effectiveMode,
          authMethod,
          location: resolvedLocation,
          proxyUsed,
          ...lastUsage,
          latencyMs: Date.now() - startedAt,
          ...(ttftMs !== undefined ? { ttftMs } : {}),
          ok,
          ...(errCode ? { errorCode: errCode } : {}),
          ...(errMsg ? { errorMessage: errMsg } : {}),
        }),
      ).catch(() => {});
    };

    let settled = false;
    try {
      const auth = await this.deps.resolveAuth(config, proxyPolicy, options.signal);
      authMethod = auth.method;
      resolvedLocation = auth.location;

      effectiveMode = resolveEffectiveApiMode({
        routeApiMode: config.apiMode,
        modelConfig,
        modelId: options.model,
        baseURL: config.baseURL,
        hasProjectLocation: Boolean(auth.project && auth.location),
        authMethod: auth.method,
      });

      const supportsImages = (resolvedModel.inputModalities ?? []).includes('image');
      const prep = await prepareRequestContext(options, config, supportsImages, {
        attachments: this.deps.resolveAttachments(),
        resolveImageAccess: this.deps.resolveImageAccess,
      });
      const promptText = latestUserPromptText(options.messages);

      for await (const chunk of executeVertexStream({
        mode: effectiveMode,
        options,
        prep,
        config,
        modelConfig,
        auth,
        transport: this.deps.transport,
        proxyPolicy,
        onGeneratedImage: async (img): Promise<SavedGeneratedImageResult | undefined> => {
          let fileName: string | undefined;
          let filePath: string | undefined;
          if (this.deps.onSaveGeneratedImage) {
            const savedRecord = await this.deps.onSaveGeneratedImage({
              bytes: img.bytes,
              mediaType: img.mediaType,
              model: options.model,
              prompt: promptText,
              ...(modelConfig?.imageConfig?.aspectRatio ? { aspectRatio: modelConfig.imageConfig.aspectRatio } : {}),
              ...(modelConfig?.imageConfig?.imageSize ? { imageSize: modelConfig.imageConfig.imageSize } : {}),
              apiMode: effectiveMode,
            });
            fileName = savedRecord.fileName;
            filePath = savedRecord.filePath;
          }
          const attachments = this.deps.resolveAttachments();
          if (attachments) {
            const attachment = await attachments.saveImage({
              data: img.bytes,
              mediaType: img.mediaType,
              ...(fileName ? { name: fileName } : {}),
            });
            const hostPath = attachments.imageHostPath(attachment);
            return {
              attachment,
              ...(hostPath ? { hostPath } : {}),
              ...(filePath ? { filePath } : {}),
              ...(fileName ? { fileName } : {}),
            };
          }
          return filePath || fileName
            ? { ...(filePath ? { filePath } : {}), ...(fileName ? { fileName } : {}) }
            : undefined;
        },
        onUsageMeta: (meta) => {
          if (meta.imageOutputTokens !== undefined) {
            lastUsage.imageOutputTokens = meta.imageOutputTokens;
          }
        },
      })) {
        if (
          ttftMs === undefined &&
          (chunk.type === 'text-delta' ||
            chunk.type === 'reasoning-delta' ||
            chunk.type === 'tool-call-delta' ||
            (chunk.type === 'block-start' && chunk.blockType === 'image'))
        ) {
          ttftMs = Date.now() - startedAt;
        }
        if (chunk.type === 'usage') {
          lastUsage = {
            ...lastUsage,
            inputTokens: chunk.usage.inputTokens,
            outputTokens: chunk.usage.outputTokens,
            ...(chunk.usage.reasoningTokens !== undefined ? { reasoningTokens: chunk.usage.reasoningTokens } : {}),
            ...(chunk.usage.cacheReadTokens !== undefined ? { cacheReadTokens: chunk.usage.cacheReadTokens } : {}),
            ...(chunk.usage.totalTokens !== undefined ? { totalTokens: chunk.usage.totalTokens } : {}),
          };
        }
        yield chunk;
      }

      settled = true;
      emitUsage(true);
    } catch (err) {
      settled = true;
      emitUsage(false, err);
      throw err;
    } finally {
      if (!settled) {
        emitUsage(false, new LlmError('Vertex stream closed before completion', 'ABORTED'));
      }
    }
  }
}
