/**
 * Schemastery schema and runtime resolution for `dsh-vertex`.
 *
 * IMPORTANT: Imports `z` strictly from `@deepseek-ai/schemastery` so DSH's Loader
 * wraps `.volatile()` fields in `Volatile` boxes and commits live settings edits
 * without requiring a plugin restart.
 *
 * @module dsh-vertex/config
 */

import z from '@deepseek-ai/schemastery';
import {
  DEFAULT_ACCESS_TOKEN_ENV,
  DEFAULT_API_KEY_ENV,
  DEFAULT_API_VERSION,
  DEFAULT_CHAT_IMAGE_MODEL,
  DEFAULT_DISPLAY_NAME,
  DEFAULT_LOCATION,
  DEFAULT_PROVIDER_ID,
  DEFAULT_SA_JSON_ENV,
  DEFAULT_VERTEX_MODELS,
  type VertexApiMode,
  type VertexApiVersion,
  type VertexAuthMode,
  type VertexChatImageConfig,
  type VertexInteractionsConfig,
  type VertexModelConfig,
  type VertexPluginConfig,
  type VertexProxyConfig,
  type VertexReasoningEffort,
  type VertexRetryPolicyConfig,
  type VertexSafetySettingsConfig,
} from './shared.ts';
import { RetryPolicySchema, resolveRetryPolicy, type ResolvedRetryPolicy } from '@deepseek-ai/dsh-llm';
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout';

export const DEFAULT_CONTEXT_WINDOW = 1048576;
export const DEFAULT_MAX_TOKENS = 65536;
export const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000;
export const DEFAULT_MAX_REQUEST_IMAGE_BYTES = 20 * 1024 * 1024;
export const DEFAULT_MAX_REQUEST_IMAGES = 50;
export const DEFAULT_IMAGE_OFFLOAD_COUNT_QUANTUM = 10;
export const DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET = 4_194_304;
export const DEFAULT_REQUEST_IMAGE_MAX_BYTES = 1_048_576;

const ReasoningEffortSchema = z.union([
  z.const('off' as const),
  z.const('minimal' as const),
  z.const('low' as const),
  z.const('medium' as const),
  z.const('high' as const),
  z.const('xhigh' as const),
  z.const('max' as const),
]);

const ApiModeSchema = z.union([
  z.const('auto' as const),
  z.const('interactions' as const),
  z.const('generate-content' as const),
  z.const('openapi' as const),
]);

const AuthModeSchema = z.union([
  z.const('auto' as const),
  z.const('service-account' as const),
  z.const('adc' as const),
  z.const('api-key' as const),
  z.const('access-token' as const),
]);

const ApiVersionSchema = z.union([
  z.const('v1beta1' as const),
  z.const('v1' as const),
]);

const ProxySchema = z.object({
  enabled: z.boolean().default(true),
  url: z.string().default(''),
  noProxy: z.string().default(''),
  rejectUnauthorized: z.boolean().default(true),
  fallbackToEnv: z.boolean().default(true),
});

const InteractionsSchema = z.object({
  store: z.boolean().default(false),
  thinkingSummaries: z.boolean().default(true),
});

const ChatImageSchema = z.object({
  enabled: z.boolean().default(true),
  modelId: z.string().default(DEFAULT_CHAT_IMAGE_MODEL),
  aspectRatio: z.string().default('auto'),
  imageSize: z.string().default('1K'),
  reasoningEffort: ReasoningEffortSchema.default('medium'),
  registerSkill: z.boolean().default(true),
});

const SafetyThresholdSchema = z.union([
  z.const('DEFAULT' as const),
  z.const('OFF' as const),
  z.const('BLOCK_NONE' as const),
  z.const('BLOCK_ONLY_HIGH' as const),
  z.const('BLOCK_MEDIUM_AND_ABOVE' as const),
  z.const('BLOCK_LOW_AND_ABOVE' as const),
]);

const SafetySettingsSchema = z.object({
  harassment: SafetyThresholdSchema.default('DEFAULT'),
  hateSpeech: SafetyThresholdSchema.default('DEFAULT'),
  sexuallyExplicit: SafetyThresholdSchema.default('DEFAULT'),
  dangerousContent: SafetyThresholdSchema.default('DEFAULT'),
  civicIntegrity: SafetyThresholdSchema.default('DEFAULT'),
});

const ModelImageConfigSchema = z.object({
  aspectRatio: z.string(),
  imageSize: z.string(),
  responseModalities: z.array(z.union([z.const('TEXT' as const), z.const('IMAGE' as const)])),
});

const ModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  apiMode: ApiModeSchema,
  contextWindow: z.number().step(1).min(1),
  maxTokens: z.number().step(1).min(1),
  input: z.array(z.union([z.const('text' as const), z.const('image' as const)])),
  reasoning: z.boolean(),
  reasoningEfforts: z.array(ReasoningEffortSchema),
  defaultReasoningEffort: ReasoningEffortSchema,
  systemPromptUpdate: z.const('in-history' as const),
  isAgent: z.boolean(),
  isImageModel: z.boolean(),
  imageConfig: ModelImageConfigSchema,
});

const RawFields = {
  enabled: z.boolean().default(true),
  providerId: z.string().default(DEFAULT_PROVIDER_ID),
  displayName: z.string().default(DEFAULT_DISPLAY_NAME),
  authMode: AuthModeSchema.default('auto'),
  project: z.string().default(''),
  location: z.string().default(DEFAULT_LOCATION),
  apiMode: ApiModeSchema.default('auto'),
  apiVersion: ApiVersionSchema.default(DEFAULT_API_VERSION),
  baseURL: z.string().default(''),
  headers: z.dict(z.string()).default({}),
  apiKeyEnv: z.string().default(DEFAULT_API_KEY_ENV),
  serviceAccountPath: z.string().default(''),
  serviceAccountJsonEnv: z.string().default(DEFAULT_SA_JSON_ENV),
  adcPath: z.string().default(''),
  accessTokenEnv: z.string().default(DEFAULT_ACCESS_TOKEN_ENV),
  proxy: ProxySchema.default({}),
  interactions: InteractionsSchema.default({}),
  chatImage: ChatImageSchema.default({}),
  safetySettings: SafetySettingsSchema.default({}),
  models: z.array(ModelSchema),
  defaultContextWindow: z.number().step(1).min(1).default(DEFAULT_CONTEXT_WINDOW),
  defaultMaxTokens: z.number().step(1).min(1).default(DEFAULT_MAX_TOKENS),
  reasoningEffort: ReasoningEffortSchema.default('high'),
  requestTimeoutMs: z.number().step(1).min(1000).max(MAX_TIMER_DELAY_MS).default(DEFAULT_REQUEST_TIMEOUT_MS),
  streamIdleTimeoutMs: z.number().step(1).min(1000).max(MAX_TIMER_DELAY_MS).default(DEFAULT_STREAM_IDLE_TIMEOUT_MS),
  maxRequestImageBytes: z.number().step(1).min(1).default(DEFAULT_MAX_REQUEST_IMAGE_BYTES),
  maxRequestImages: z.number().step(1).min(1).default(DEFAULT_MAX_REQUEST_IMAGES),
  imageOffloadCountQuantum: z.number().step(1).min(1).default(DEFAULT_IMAGE_OFFLOAD_COUNT_QUANTUM),
  requestImagePixelBudget: z.number().step(1).min(1).default(DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET),
  requestImageMaxBytes: z.number().step(1).min(1).default(DEFAULT_REQUEST_IMAGE_MAX_BYTES),
  retryPolicy: RetryPolicySchema,
};

const VolatileFields = Object.fromEntries(
  Object.entries(RawFields).map(([key, schema]) => [key, schema.volatile()]),
);

/**
 * Runtime Config schema with every field marked `.volatile()` so settings changes
 * apply immediately on the next request without restarting DSH.
 */
export const Config = z.object(VolatileFields) as z<VertexPluginConfig>;

export interface ResolvedVertexConfig {
  enabled: boolean;
  providerId: string;
  displayName: string;
  authMode: VertexAuthMode;
  project: string;
  location: string;
  apiMode: VertexApiMode;
  apiVersion: VertexApiVersion;
  baseURL: string;
  headers: Record<string, string>;
  apiKeyEnv: string;
  serviceAccountPath: string;
  serviceAccountJsonEnv: string;
  adcPath: string;
  accessTokenEnv: string;
  proxy: Required<VertexProxyConfig>;
  interactions: Required<VertexInteractionsConfig>;
  chatImage: Required<VertexChatImageConfig>;
  safetySettings: Required<VertexSafetySettingsConfig>;
  models: VertexModelConfig[];
  defaultContextWindow: number;
  defaultMaxTokens: number;
  reasoningEffort: VertexReasoningEffort;
  requestTimeoutMs: number;
  streamIdleTimeoutMs: number;
  maxRequestImageBytes: number;
  maxRequestImages: number;
  imageOffloadCountQuantum: number;
  requestImagePixelBudget: number;
  requestImageMaxBytes: number;
  retryPolicy: ResolvedRetryPolicy;
}

/**
 * Read a plain value or a cosmokit `Volatile` box transparently.
 */
export function unwrapVolatile<T>(value: unknown): T {
  if (
    value !== null &&
    typeof value === 'object' &&
    'get' in value &&
    typeof (value as { get?: unknown }).get === 'function'
  ) {
    return (value as { get: () => T }).get();
  }
  return value as T;
}

/**
 * Snapshot a live Cordis/Schemastery config object (which may carry Volatile wrappers)
 * into a plain JSON-compatible {@link VertexPluginConfig}.
 */
export function readPlainPluginConfig(raw: unknown): VertexPluginConfig {
  if (raw === null || typeof raw !== 'object') return {};
  const record = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(RawFields)) {
    if (key in record) {
      const val = unwrapVolatile<unknown>(record[key]);
      if (val !== undefined) {
        out[key] = structuredClone(val);
      }
    }
  }
  return out as VertexPluginConfig;
}

function assertValidHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  if (!headers) return {};
  const cleaned: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!name.trim()) continue;
    try {
      new Headers([[name, value]]);
    } catch {
      throw new Error(
        `dsh-vertex: invalid header "${name}"; must be a valid HTTP field name and single-line Fetch value`,
      );
    }
    cleaned[name] = value;
  }
  return cleaned;
}

function normalizeModels(models: VertexModelConfig[] | undefined): VertexModelConfig[] {
  const list = Array.isArray(models) && models.length > 0 ? models : [...DEFAULT_VERTEX_MODELS];
  const seen = new Set<string>();
  const normalized: VertexModelConfig[] = [];

  for (const item of list) {
    const id = typeof item?.id === 'string' ? item.id.trim() : '';
    if (!id) {
      throw new Error('dsh-vertex: every configured model must have a non-empty id');
    }
    if (seen.has(id)) {
      throw new Error(`dsh-vertex: duplicate model id "${id}"`);
    }
    seen.add(id);
    const input: Array<'text' | 'image'> | undefined = Array.isArray(item.input)
      ? item.input.filter((m): m is 'text' | 'image' => m === 'text' || m === 'image')
      : undefined;

    normalized.push({
      id,
      ...(item.name?.trim() ? { name: item.name.trim() } : {}),
      ...(item.description?.trim() ? { description: item.description.trim() } : {}),
      ...(item.apiMode ? { apiMode: item.apiMode } : {}),
      ...(item.contextWindow !== undefined ? { contextWindow: item.contextWindow } : {}),
      ...(item.maxTokens !== undefined ? { maxTokens: item.maxTokens } : {}),
      ...(input && input.length > 0 ? { input } : {}),
      ...(item.reasoning !== undefined ? { reasoning: item.reasoning } : {}),
      ...(item.reasoningEfforts ? { reasoningEfforts: [...item.reasoningEfforts] } : {}),
      ...(item.defaultReasoningEffort ? { defaultReasoningEffort: item.defaultReasoningEffort } : {}),
      ...(item.systemPromptUpdate === 'in-history' ? { systemPromptUpdate: 'in-history' } : {}),
      ...(item.isAgent !== undefined ? { isAgent: item.isAgent } : {}),
      ...(item.isImageModel !== undefined ? { isImageModel: item.isImageModel } : {}),
      ...(item.imageConfig
        ? {
            imageConfig: {
              ...(item.imageConfig.aspectRatio?.trim() ? { aspectRatio: item.imageConfig.aspectRatio.trim() } : {}),
              ...(item.imageConfig.imageSize?.trim() ? { imageSize: item.imageConfig.imageSize.trim() } : {}),
              ...(Array.isArray(item.imageConfig.responseModalities) && item.imageConfig.responseModalities.length > 0
                ? {
                    responseModalities: item.imageConfig.responseModalities.filter(
                      (m): m is 'TEXT' | 'IMAGE' => m === 'TEXT' || m === 'IMAGE',
                    ),
                  }
                : {}),
            },
          }
        : {}),
    });
  }

  return normalized;
}

/**
 * Validate and materialize defaults on a {@link VertexPluginConfig}.
 */
export function resolvePluginConfig(raw: VertexPluginConfig | undefined): ResolvedVertexConfig {
  const input = raw ?? {};
  const providerId = (input.providerId ?? DEFAULT_PROVIDER_ID).trim();
  if (!providerId) {
    throw new Error('dsh-vertex: providerId must be non-empty');
  }

  const displayName = (input.displayName ?? DEFAULT_DISPLAY_NAME).trim() || providerId;
  const baseURL = (input.baseURL ?? '').trim().replace(/\/+$/, '');
  if (baseURL) {
    let parsed: URL;
    try {
      parsed = new URL(baseURL);
    } catch {
      throw new Error(`dsh-vertex: invalid baseURL "${baseURL}"`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`dsh-vertex: baseURL must use http:// or https://, got "${parsed.protocol}"`);
    }
  }

  const maxRequestImages = input.maxRequestImages ?? DEFAULT_MAX_REQUEST_IMAGES;
  const imageOffloadCountQuantum = Math.min(
    input.imageOffloadCountQuantum ?? DEFAULT_IMAGE_OFFLOAD_COUNT_QUANTUM,
    maxRequestImages,
  );

  const rawRetryPolicy = input.retryPolicy
    ? input.retryPolicy.mode === 'always'
      ? { mode: 'always' as const }
      : {
          mode: 'normal' as const,
          ...(input.retryPolicy.maxRetries !== undefined ? { maxRetries: input.retryPolicy.maxRetries } : {}),
        }
    : undefined;

  return {
    enabled: input.enabled ?? true,
    providerId,
    displayName,
    authMode: input.authMode ?? 'auto',
    project: (input.project ?? '').trim(),
    location: (input.location ?? DEFAULT_LOCATION).trim() || DEFAULT_LOCATION,
    apiMode: input.apiMode ?? 'auto',
    apiVersion: input.apiVersion ?? DEFAULT_API_VERSION,
    baseURL,
    headers: assertValidHeaders(input.headers),
    apiKeyEnv: (input.apiKeyEnv ?? DEFAULT_API_KEY_ENV).trim(),
    serviceAccountPath: (input.serviceAccountPath ?? '').trim(),
    serviceAccountJsonEnv: (input.serviceAccountJsonEnv ?? DEFAULT_SA_JSON_ENV).trim(),
    adcPath: (input.adcPath ?? '').trim(),
    accessTokenEnv: (input.accessTokenEnv ?? DEFAULT_ACCESS_TOKEN_ENV).trim(),
    proxy: {
      enabled: input.proxy?.enabled ?? true,
      url: (input.proxy?.url ?? '').trim(),
      noProxy: (input.proxy?.noProxy ?? '').trim(),
      rejectUnauthorized: input.proxy?.rejectUnauthorized ?? true,
      fallbackToEnv: input.proxy?.fallbackToEnv ?? true,
    },
    interactions: {
      store: input.interactions?.store ?? false,
      thinkingSummaries: input.interactions?.thinkingSummaries ?? true,
    },
    chatImage: {
      enabled: input.chatImage?.enabled ?? true,
      modelId: (input.chatImage?.modelId ?? DEFAULT_CHAT_IMAGE_MODEL).trim() || DEFAULT_CHAT_IMAGE_MODEL,
      aspectRatio: (input.chatImage?.aspectRatio ?? 'auto').trim() || 'auto',
      imageSize: (input.chatImage?.imageSize ?? '1K').trim() || '1K',
      reasoningEffort: input.chatImage?.reasoningEffort ?? 'medium',
      registerSkill: input.chatImage?.registerSkill ?? true,
    },
    safetySettings: {
      harassment: input.safetySettings?.harassment ?? 'DEFAULT',
      hateSpeech: input.safetySettings?.hateSpeech ?? 'DEFAULT',
      sexuallyExplicit: input.safetySettings?.sexuallyExplicit ?? 'DEFAULT',
      dangerousContent: input.safetySettings?.dangerousContent ?? 'DEFAULT',
      civicIntegrity: input.safetySettings?.civicIntegrity ?? 'DEFAULT',
    },
    models: normalizeModels(input.models),
    defaultContextWindow: input.defaultContextWindow ?? DEFAULT_CONTEXT_WINDOW,
    defaultMaxTokens: input.defaultMaxTokens ?? DEFAULT_MAX_TOKENS,
    reasoningEffort: input.reasoningEffort ?? 'high',
    requestTimeoutMs: input.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    streamIdleTimeoutMs: input.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS,
    maxRequestImageBytes: input.maxRequestImageBytes ?? DEFAULT_MAX_REQUEST_IMAGE_BYTES,
    maxRequestImages,
    imageOffloadCountQuantum,
    requestImagePixelBudget: input.requestImagePixelBudget ?? DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET,
    requestImageMaxBytes: input.requestImageMaxBytes ?? DEFAULT_REQUEST_IMAGE_MAX_BYTES,
    retryPolicy: resolveRetryPolicy(rawRetryPolicy, `dsh-vertex: "${providerId}" retryPolicy`),
  };
}
