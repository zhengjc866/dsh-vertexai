/**
 * Shared types, defaults, and pure helpers for both the host plugin and web client UI.
 * Must contain zero Node.js-only imports so it can be bundled cleanly into browser code.
 *
 * @module dsh-vertex/shared
 */

export const PLUGIN_PACKAGE_NAME = 'dsh-vertex';
export const DEFAULT_PROVIDER_ID = 'vertexai';
export const DEFAULT_DISPLAY_NAME = 'Vertex AI (Agent Platform)';
export const DEFAULT_LOCATION = 'global';
export const DEFAULT_API_VERSION = 'v1beta1';

export const DEFAULT_API_KEY_ENV = 'VERTEX_API_KEY';
export const DEFAULT_SA_JSON_ENV = 'VERTEX_SERVICE_ACCOUNT_JSON';
export const DEFAULT_ACCESS_TOKEN_ENV = 'VERTEX_ACCESS_TOKEN';

export const VERTEX_API_PREFIX = '/vertex/api';
export const VERTEX_PANEL_CONFIG_ID = 'vertexai-config';
export const VERTEX_PANEL_USAGE_ID = 'vertexai-usage';
export const VERTEX_PANEL_IMAGES_ID = 'vertexai-images';
export const VERTEX_CHAT_IMAGE_TOOL_NAME = 'vertex_generate_image';
export const VERTEX_IMAGE_SKILL_NAME = 'vertex-image-generation';
export const DEFAULT_CHAT_IMAGE_MODEL = 'gemini-nano-banana-2.1';

export type VertexApiMode = 'auto' | 'interactions' | 'generate-content' | 'openapi';
export type VertexAuthMode = 'auto' | 'service-account' | 'adc' | 'api-key' | 'access-token';
export type VertexApiVersion = 'v1beta1' | 'v1';
export type VertexReasoningEffort = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export const VERTEX_SELECTABLE_THINKING_LEVELS: readonly VertexReasoningEffort[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
];

export type VertexSafetyThreshold =
  | 'DEFAULT'
  | 'OFF'
  | 'BLOCK_NONE'
  | 'BLOCK_ONLY_HIGH'
  | 'BLOCK_MEDIUM_AND_ABOVE'
  | 'BLOCK_LOW_AND_ABOVE';

export const VERTEX_SAFETY_THRESHOLDS: readonly VertexSafetyThreshold[] = [
  'DEFAULT',
  'OFF',
  'BLOCK_NONE',
  'BLOCK_ONLY_HIGH',
  'BLOCK_MEDIUM_AND_ABOVE',
  'BLOCK_LOW_AND_ABOVE',
];

export interface VertexSafetySettingsConfig {
  /** Harassment harm block threshold. */
  harassment?: VertexSafetyThreshold;
  /** Hate speech harm block threshold. */
  hateSpeech?: VertexSafetyThreshold;
  /** Sexually explicit harm block threshold. */
  sexuallyExplicit?: VertexSafetyThreshold;
  /** Dangerous content harm block threshold. */
  dangerousContent?: VertexSafetyThreshold;
  /** Civic integrity harm block threshold. */
  civicIntegrity?: VertexSafetyThreshold;
}

export const VERTEX_ASPECT_RATIOS: readonly string[] = [
  'auto',
  '1:1',
  '16:9',
  '9:16',
  '4:3',
  '3:4',
  '3:2',
  '2:3',
  '4:5',
  '5:4',
  '21:9',
  '4:1',
  '1:4',
  '8:1',
  '1:8',
];

export const VERTEX_IMAGE_SIZES: readonly string[] = ['auto', '1K', '2K', '4K'];

export interface VertexImageGenerationConfig {
  /** Desired aspect ratio (e.g. "1:1", "16:9", "9:16") or "auto". */
  aspectRatio?: string;
  /** Output resolution tier ("1K", "2K", "4K") or "auto". */
  imageSize?: string;
  /** Response modalities requested on image-capable Gemini models (default ["TEXT", "IMAGE"]). */
  responseModalities?: Array<'TEXT' | 'IMAGE'>;
}

export interface VertexGeneratedImageRecord {
  id: string;
  fileName: string;
  filePath: string;
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  bytes: number;
  model: string;
  prompt: string;
  aspectRatio?: string;
  imageSize?: string;
  apiMode: Exclude<VertexApiMode, 'auto'>;
  createdAtMs: number;
  dataUrl?: string;
}

export interface VertexGenerateImageRequest {
  modelId: string;
  prompt: string;
  aspectRatio?: string;
  imageSize?: string;
  referenceImages?: Array<{
    dataUrl: string;
    mediaType?: string;
    name?: string;
  }>;
  reasoningEffort?: VertexReasoningEffort;
  draftConfig?: VertexPluginConfig;
  draftSecrets?: {
    apiKey?: string;
    serviceAccountJson?: string;
    accessToken?: string;
  };
}

export interface VertexGenerateImageResponse {
  ok: boolean;
  model: string;
  text?: string;
  thoughts?: string;
  images: VertexGeneratedImageRecord[];
  usage?: {
    inputTokens: number;
    outputTokens: number;
    reasoningTokens?: number;
    imageOutputTokens?: number;
    cacheReadTokens?: number;
    totalTokens?: number;
    estimatedCostUsd?: number;
  };
  authMethod?: string;
  proxyUsed?: string;
  latencyMs: number;
  error?: string;
}

export interface VertexProxyConfig {
  /** Whether plugin-level proxy routing is enabled. */
  enabled?: boolean;
  /** Proxy URL: http://, https://, socks4://, socks4a://, socks5://, socks5h:// */
  url?: string;
  /** Comma-separated bypass rules (e.g. "localhost,127.0.0.1,.internal"). */
  noProxy?: string;
  /** Verify TLS certificates when connecting to HTTPS endpoints/proxies (default true). */
  rejectUnauthorized?: boolean;
  /** Fall back to HTTPS_PROXY / HTTP_PROXY / ALL_PROXY if url is empty (default true). */
  fallbackToEnv?: boolean;
}

export interface VertexInteractionsConfig {
  /** Whether to request server-side interaction storage (`store: true`); default false (stateless/ZDR for DSH log consistency). */
  store?: boolean;
  /** Include thought summaries when supported by Interactions API (default true). */
  thinkingSummaries?: boolean;
}

export interface VertexChatImageConfig {
  /** Expose `vertex_generate_image` tool to chat conversations so any model can invoke Vertex image generation (default true). */
  enabled?: boolean;
  /** Default image generation model used by chat image calls (default "gemini-nano-banana-2.1"). */
  modelId?: string;
  /** Default aspect ratio used when chatting ("auto", "1:1", "16:9", "9:16", ...). */
  aspectRatio?: string;
  /** Default resolution tier used when chatting ("auto", "1K", "2K", "4K"). */
  imageSize?: string;
  /** Default thinking depth for image generation models ("off" | "minimal" | "low" | "medium" | "high"). */
  reasoningEffort?: VertexReasoningEffort;
  /** Register the built-in `vertex-image-generation` skill in DSH `ctx.skills` (default true). */
  registerSkill?: boolean;
}

export interface VertexModelConfig {
  id: string;
  name?: string;
  description?: string;
  apiMode?: VertexApiMode;
  contextWindow?: number;
  maxTokens?: number;
  input?: Array<'text' | 'image'>;
  reasoning?: boolean;
  reasoningEfforts?: VertexReasoningEffort[];
  defaultReasoningEffort?: VertexReasoningEffort;
  systemPromptUpdate?: 'in-history';
  /** Invoke via Interactions `agent` field instead of `model` (for deployed/built-in Vertex Agents). */
  isAgent?: boolean;
  /** Mark this model as an image-generation model (requests `["TEXT", "IMAGE"]` output & persists generated images). */
  isImageModel?: boolean;
  /** Optional default image generation parameters (aspectRatio, imageSize, responseModalities). */
  imageConfig?: VertexImageGenerationConfig;
}

export interface VertexRetryPolicyConfig {
  mode?: 'normal' | 'always';
  maxRetries?: number;
}

export interface VertexPluginConfig {
  enabled?: boolean;
  providerId?: string;
  displayName?: string;
  authMode?: VertexAuthMode;
  project?: string;
  location?: string;
  apiMode?: VertexApiMode;
  apiVersion?: VertexApiVersion;
  baseURL?: string;
  headers?: Record<string, string>;
  apiKeyEnv?: string;
  serviceAccountPath?: string;
  serviceAccountJsonEnv?: string;
  adcPath?: string;
  accessTokenEnv?: string;
  proxy?: VertexProxyConfig;
  interactions?: VertexInteractionsConfig;
  chatImage?: VertexChatImageConfig;
  safetySettings?: VertexSafetySettingsConfig;
  models?: VertexModelConfig[];
  defaultContextWindow?: number;
  defaultMaxTokens?: number;
  reasoningEffort?: VertexReasoningEffort;
  requestTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  maxRequestImageBytes?: number;
  maxRequestImages?: number;
  imageOffloadCountQuantum?: number;
  requestImagePixelBudget?: number;
  requestImageMaxBytes?: number;
  retryPolicy?: VertexRetryPolicyConfig;
}

export interface CredentialStatusSummary {
  ref: string;
  configured: boolean;
  writable: boolean;
  source?: string;
  masked?: string;
}

export interface VertexEnvDetection {
  project?: string;
  location?: string;
  adcPathDetected?: string;
  serviceAccountFileDetected?: string;
  envProxyDetected?: string;
}

export interface VertexUiStateResponse {
  entryId: string;
  revision: number;
  writable: boolean;
  config: Required<Pick<
    VertexPluginConfig,
    | 'enabled'
    | 'providerId'
    | 'displayName'
    | 'authMode'
    | 'project'
    | 'location'
    | 'apiMode'
    | 'apiVersion'
    | 'baseURL'
    | 'apiKeyEnv'
    | 'serviceAccountPath'
    | 'serviceAccountJsonEnv'
    | 'adcPath'
    | 'accessTokenEnv'
    | 'defaultContextWindow'
    | 'defaultMaxTokens'
    | 'reasoningEffort'
    | 'requestTimeoutMs'
    | 'streamIdleTimeoutMs'
  >> & {
    headers: Record<string, string>;
    proxy: Required<VertexProxyConfig>;
    interactions: Required<VertexInteractionsConfig>;
    chatImage: Required<VertexChatImageConfig>;
    safetySettings: Required<VertexSafetySettingsConfig>;
    models: VertexModelConfig[];
    retryPolicy: Required<VertexRetryPolicyConfig>;
  };
  credentials: {
    apiKey: CredentialStatusSummary;
    serviceAccountJson: CredentialStatusSummary;
    accessToken: CredentialStatusSummary;
    serviceAccountEmail?: string;
    serviceAccountProjectId?: string;
  };
  detectedEnv: VertexEnvDetection;
  activeRoute?: {
    provider: string;
    displayName: string;
    modelCount: number;
    effectiveEndpoint: string;
  };
  presetModels: VertexModelConfig[];
}

export interface VertexTestStep {
  name: string;
  ok: boolean;
  detail: string;
  latencyMs?: number;
}

export interface VertexTestResponse {
  ok: boolean;
  authMethod?: string;
  apiMode?: VertexApiMode;
  endpoint?: string;
  proxyUsed?: string;
  totalLatencyMs: number;
  steps: VertexTestStep[];
  error?: string;
}

export const VERTEX_REGIONS: readonly string[] = [
  'global',
  'us',
  'eu',
  'us-central1',
  'us-east5',
  'us-east4',
  'us-west1',
  'europe-west1',
  'europe-west4',
  'asia-northeast1',
  'asia-southeast1',
];

export const DEFAULT_VERTEX_MODELS: readonly VertexModelConfig[] = [
  {
    id: 'gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    description: 'Vertex AI flagship frontier reasoning, coding & agent model',
    contextWindow: 1048576,
    maxTokens: 131072,
    input: ['text', 'image'],
    reasoning: true,
    reasoningEfforts: ['off', 'low', 'medium', 'high'],
    defaultReasoningEffort: 'medium',
  },
  {
    id: 'gemini-4-argon',
    name: 'Gemini 4 Argon',
    description: 'Vertex AI enterprise deep-work & high-throughput model',
    contextWindow: 1048576,
    maxTokens: 131072,
    input: ['text', 'image'],
    reasoning: true,
    reasoningEfforts: ['off', 'low', 'medium', 'high'],
    defaultReasoningEffort: 'medium',
  },
  {
    id: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    description: 'High-speed coding & multimodal agent model on Vertex AI (supports xhigh thinking)',
    contextWindow: 1048576,
    maxTokens: 65536,
    input: ['text', 'image'],
    reasoning: true,
    reasoningEfforts: ['off', 'low', 'medium', 'high', 'xhigh'],
    defaultReasoningEffort: 'high',
  },
  {
    id: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    description: 'Balanced high-capability coding, reasoning & agent model on Vertex AI (supports xhigh thinking)',
    contextWindow: 1048576,
    maxTokens: 65536,
    input: ['text', 'image'],
    reasoning: true,
    reasoningEfforts: ['off', 'low', 'medium', 'high', 'xhigh'],
    defaultReasoningEffort: 'high',
  },
  {
    id: 'gemini-3.8-flash',
    name: 'Gemini 3.8 Flash',
    description: 'GA Sep 2026 software engineering & agent workhorse on Vertex AI',
    contextWindow: 1048576,
    maxTokens: 65536,
    input: ['text', 'image'],
    reasoning: true,
    reasoningEfforts: ['off', 'low', 'medium', 'high'],
    defaultReasoningEffort: 'medium',
  },
  {
    id: 'gemini-3.1-pro-preview',
    name: 'Gemini 3.1 Pro Preview',
    description: '1M-context complex reasoning preview (global endpoint)',
    contextWindow: 1048576,
    maxTokens: 65536,
    input: ['text', 'image'],
    reasoning: true,
    reasoningEfforts: ['off', 'low', 'medium', 'high'],
    defaultReasoningEffort: 'high',
  },
  {
    id: 'gemini-3.1-flash-lite',
    name: 'Gemini 3.1 Flash-Lite',
    description: 'Cost-efficient, low-latency Gemini model on Vertex AI',
    contextWindow: 1048576,
    maxTokens: 65536,
    input: ['text', 'image'],
    reasoning: true,
    reasoningEfforts: ['off', 'minimal', 'low', 'medium', 'high'],
    defaultReasoningEffort: 'minimal',
  },
  {
    id: 'gemini-nano-banana-2.1',
    name: 'Gemini Nano Banana 2.1 (Image)',
    description: 'Vertex AI GA native multimodal image generation & editing (1K/2K/4K, multi-image fusion)',
    apiMode: 'generate-content',
    isImageModel: true,
    contextWindow: 131072,
    maxTokens: 32768,
    input: ['text', 'image'],
    reasoning: true,
    reasoningEfforts: ['off', 'minimal', 'medium', 'high'],
    defaultReasoningEffort: 'medium',
  },
  {
    id: 'gemini-3-pro-image',
    name: 'Gemini 3 Pro Image (Nano Banana Pro)',
    description: 'Vertex AI flagship reasoning image generation & editing studio model (up to 4K)',
    apiMode: 'generate-content',
    isImageModel: true,
    contextWindow: 131072,
    maxTokens: 32768,
    input: ['text', 'image'],
    reasoning: true,
    reasoningEfforts: ['off', 'high'],
    defaultReasoningEffort: 'high',
  },
  {
    id: 'gemini-3.1-flash-lite-image',
    name: 'Gemini 3.1 Flash-Lite Image',
    description: 'Fast, cost-efficient native image generation & editing model on Vertex AI',
    apiMode: 'generate-content',
    isImageModel: true,
    contextWindow: 131072,
    maxTokens: 32768,
    input: ['text', 'image'],
    reasoning: true,
    reasoningEfforts: ['off', 'minimal', 'high'],
    defaultReasoningEffort: 'minimal',
  },
  {
    id: 'deep-research-preview-04-2026',
    name: 'Gemini Deep Research (Agent)',
    description: 'Managed Gemini Deep Research agent via Agent Platform Interactions API (background: true)',
    apiMode: 'interactions',
    isAgent: true,
    contextWindow: 1048576,
    maxTokens: 65536,
    input: ['text'],
    reasoning: false,
  },
  {
    id: 'deep-research-max-preview-04-2026',
    name: 'Gemini Deep Research Max (Agent)',
    description: 'Maximum-depth Gemini Deep Research agent via Agent Platform Interactions API (background: true)',
    apiMode: 'interactions',
    isAgent: true,
    contextWindow: 1048576,
    maxTokens: 65536,
    input: ['text'],
    reasoning: false,
  },
];

/**
 * Redact embedded credentials (`user:pass@`) from a proxy URL before logging or returning to UI.
 */
export function redactProxyUrl(raw: string | undefined): string {
  if (!raw || !raw.trim()) return '';
  try {
    const parsed = new URL(raw.trim());
    if (parsed.username || parsed.password) {
      parsed.username = parsed.username ? '***' : '';
      parsed.password = parsed.password ? '***' : '';
    }
    return parsed.toString().replace(/\/$/, '');
  } catch {
    return '[invalid-proxy-url]';
  }
}

/**
 * Detect whether a model ID uses the Vertex Model Garden / MaaS publisher prefix (`publisher/model`).
 */
export function isMaaSModelId(modelId: string): boolean {
  if (modelId.startsWith('publishers/') || modelId.startsWith('projects/')) return false;
  return /^(deepseek-ai|meta|qwen|mistralai|openai|anthropic|google|zai-org|minimaxai)\//.test(modelId);
}

/**
 * Detect whether a model ID or config represents a Vertex AI image-generation model.
 */
export function isImageGenerationModel(modelId: string, modelConfig?: VertexModelConfig): boolean {
  if (modelConfig?.isImageModel === true) return true;
  if (modelConfig?.isImageModel === false) return false;
  return /gemini-nano-banana|(?:^|\/)gemini-[^/]*-image\b/i.test(modelId);
}

/**
 * Canonical official thinking-level profile and default for Vertex AI / Gemini / MaaS models
 * (aligned with `ai.google.dev/gemini-api/docs/thinking` and Vertex AI docs).
 */
export function getDefaultModelThinkingProfile(
  modelId: string,
  cfg?: Pick<VertexModelConfig, 'reasoning' | 'isAgent'>,
): { efforts: VertexReasoningEffort[]; defaultEffort: VertexReasoningEffort } | undefined {
  if (cfg?.reasoning === false || cfg?.isAgent === true || modelId.startsWith('agent:')) {
    return undefined;
  }

  const lower = modelId.toLowerCase();
  if (isMaaSModelId(modelId)) {
    return lower.includes('r1')
      ? { efforts: ['high'], defaultEffort: 'high' }
      : { efforts: ['off', 'low', 'medium', 'high'], defaultEffort: 'high' };
  }

  if (lower.includes('gemini-nano-banana')) {
    return { efforts: ['off', 'minimal', 'medium', 'high'], defaultEffort: 'medium' };
  }
  if (lower.includes('gemini-3-pro-image')) {
    return { efforts: ['off', 'high'], defaultEffort: 'high' };
  }
  if (lower.includes('gemini-3.1-flash-lite-image') || lower.includes('gemini-3.1-flash-image')) {
    return { efforts: ['off', 'minimal', 'high'], defaultEffort: 'minimal' };
  }

  const geminiMatch = lower.match(/(?:^|\/)gemini(?:-live)?-(\d+)/);
  const geminiMajor = geminiMatch ? Number.parseInt(geminiMatch[1], 10) : undefined;

  if (geminiMajor !== undefined && geminiMajor >= 4) {
    if (lower.includes('hydrogen') || lower.includes('neon')) {
      return { efforts: ['off', 'low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' };
    }
    return { efforts: ['off', 'low', 'medium', 'high'], defaultEffort: 'medium' };
  }

  if (lower.includes('gemini-3.8-flash')) {
    return { efforts: ['off', 'low', 'medium', 'high'], defaultEffort: 'medium' };
  }
  if (lower.includes('gemini-3.1-pro')) {
    return { efforts: ['off', 'low', 'medium', 'high'], defaultEffort: 'high' };
  }
  if (lower.includes('gemini-3.1-flash-lite') || lower.includes('gemini-3.5-flash-lite')) {
    return { efforts: ['off', 'minimal', 'low', 'medium', 'high'], defaultEffort: 'minimal' };
  }
  if (lower.includes('gemini-3.6-flash')) {
    return { efforts: ['off', 'minimal', 'low', 'medium', 'high'], defaultEffort: 'medium' };
  }
  if (lower.includes('gemini-3-pro')) {
    return { efforts: ['off', 'low', 'high'], defaultEffort: 'high' };
  }
  if (geminiMajor === 3 || lower.includes('gemini-robotics-er-2')) {
    return { efforts: ['off', 'minimal', 'low', 'medium', 'high'], defaultEffort: 'high' };
  }
  if (lower.includes('gemini-2.5-pro')) {
    return { efforts: ['off', 'low', 'medium', 'high'], defaultEffort: 'high' };
  }
  if (lower.includes('gemini-2.5-flash-lite')) {
    return { efforts: ['off', 'low', 'medium', 'high'], defaultEffort: 'off' };
  }
  return { efforts: ['off', 'low', 'medium', 'high'], defaultEffort: 'medium' };
}

/**
 * Resolve effective API mode for a model given route config and authentication method.
 */
export function resolveEffectiveApiMode(params: {
  routeApiMode: VertexApiMode;
  modelConfig?: VertexModelConfig;
  modelId: string;
  baseURL?: string;
  hasProjectLocation: boolean;
  authMethod?: string;
}): Exclude<VertexApiMode, 'auto'> {
  const explicit = params.modelConfig?.apiMode && params.modelConfig.apiMode !== 'auto'
    ? params.modelConfig.apiMode
    : params.routeApiMode !== 'auto'
      ? params.routeApiMode
      : undefined;

  if (explicit) return explicit;

  if (params.modelConfig?.isAgent || params.modelId.startsWith('agent:')) {
    return 'interactions';
  }
  if (params.baseURL && /\/openapi\/?$/i.test(params.baseURL.trim())) {
    return 'openapi';
  }
  if (isMaaSModelId(params.modelId)) {
    return 'openapi';
  }
  if (isImageGenerationModel(params.modelId, params.modelConfig)) {
    return 'generate-content';
  }
  // When GCP project + location + OAuth/SA/ADC are present, prefer the Agent Platform Interactions API
  // unless running Express Mode API Key (where Vertex interactions project routing may not apply).
  if (params.hasProjectLocation && params.authMethod !== 'api-key') {
    return 'interactions';
  }
  return 'generate-content';
}

export type VertexUsageRange = 'today' | '7d' | '30d' | 'all';

export interface VertexUsageRecord {
  id: string;
  timestampMs: number;
  day: string;
  provider: string;
  model: string;
  apiMode: Exclude<VertexApiMode, 'auto'>;
  authMethod: string;
  location: string;
  proxyUsed: string;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  latencyMs: number;
  ttftMs?: number;
  ok: boolean;
  errorCode?: string;
  errorMessage?: string;
  isProbe?: boolean;
}

export interface VertexUsageAggregateBucket {
  requests: number;
  okRequests: number;
  failedRequests: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  avgLatencyMs: number;
  avgTtftMs?: number;
}

export interface VertexUsageDailyPoint {
  day: string;
  requests: number;
  okRequests: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface VertexUsageSummaryResponse {
  range: VertexUsageRange;
  includeProbes: boolean;
  ledgerPathDisplay: string;
  totals: VertexUsageAggregateBucket;
  byModel: Array<{ model: string } & VertexUsageAggregateBucket>;
  byApiMode: Array<{ apiMode: string } & VertexUsageAggregateBucket>;
  byAuthMethod: Array<{ authMethod: string } & VertexUsageAggregateBucket>;
  byProxy: Array<{ proxyUsed: string } & VertexUsageAggregateBucket>;
  daily: VertexUsageDailyPoint[];
  recent: VertexUsageRecord[];
  totalStoredRecords: number;
  pricingNote: string;
}

export interface VertexModelPriceRate {
  /** USD per 1M uncached input tokens */
  inputPerM: number;
  /** USD per 1M text/reasoning output tokens */
  outputPerM: number;
  /** USD per 1M image output tokens (falls back to outputPerM when omitted) */
  imageOutputPerM?: number;
  /** USD per 1M cached input tokens (falls back to 25% of inputPerM when omitted) */
  cacheReadPerM?: number;
}

const VERTEX_PRICING_RULES: ReadonlyArray<{ test: (id: string) => boolean; rate: VertexModelPriceRate }> = [
  { test: (id) => id.includes('gemini-nano-banana'), rate: { inputPerM: 1.5, outputPerM: 7.5, imageOutputPerM: 30.0, cacheReadPerM: 0.15 } },
  { test: (id) => id.includes('gemini-3-pro-image'), rate: { inputPerM: 2.0, outputPerM: 12.0, imageOutputPerM: 120.0, cacheReadPerM: 0.2 } },
  { test: (id) => id.includes('gemini-3.1-flash-lite-image'), rate: { inputPerM: 0.25, outputPerM: 1.5, imageOutputPerM: 30.0 } },
  { test: (id) => id.includes('gemini-3.1-flash-image'), rate: { inputPerM: 1.5, outputPerM: 7.5, imageOutputPerM: 30.0, cacheReadPerM: 0.15 } },
  { test: (id) => id.includes('gemini-4-carbon'), rate: { inputPerM: 2.0, outputPerM: 10.0, cacheReadPerM: 0.1 } },
  { test: (id) => id.includes('gemini-4-argon'), rate: { inputPerM: 4.0, outputPerM: 20.0 } },
  { test: (id) => id.includes('gemini-4-hydrogen'), rate: { inputPerM: 1.5, outputPerM: 7.5, cacheReadPerM: 0.075 } },
  { test: (id) => id.includes('gemini-4-neon'), rate: { inputPerM: 3.0, outputPerM: 15.0, cacheReadPerM: 0.15 } },
  { test: (id) => id.includes('gemini-3.8-flash'), rate: { inputPerM: 0.75, outputPerM: 3.75, cacheReadPerM: 0.075 } },
  { test: (id) => id.includes('gemini-3.1-pro'), rate: { inputPerM: 2.0, outputPerM: 12.0, cacheReadPerM: 0.2 } },
  { test: (id) => id.includes('gemini-3.1-flash-lite'), rate: { inputPerM: 0.25, outputPerM: 1.5 } },
  { test: (id) => id.includes('gemini-2.5-flash-lite'), rate: { inputPerM: 0.1, outputPerM: 0.4, cacheReadPerM: 0.025 } },
  { test: (id) => id.includes('gemini-2.5-flash'), rate: { inputPerM: 0.3, outputPerM: 2.5, cacheReadPerM: 0.075 } },
  { test: (id) => id.includes('gemini-2.5-pro'), rate: { inputPerM: 1.25, outputPerM: 10.0, cacheReadPerM: 0.3125 } },
  { test: (id) => id.includes('gemini-3-flash'), rate: { inputPerM: 0.5, outputPerM: 3.0, cacheReadPerM: 0.125 } },
  { test: (id) => id.includes('gemini-3-pro'), rate: { inputPerM: 2.0, outputPerM: 12.0, cacheReadPerM: 0.5 } },
  { test: (id) => id.includes('gemini-2.0-flash-lite'), rate: { inputPerM: 0.075, outputPerM: 0.3, cacheReadPerM: 0.01875 } },
  { test: (id) => id.includes('gemini-2.0-flash'), rate: { inputPerM: 0.1, outputPerM: 0.4, cacheReadPerM: 0.025 } },
  { test: (id) => id.includes('deepseek-r1'), rate: { inputPerM: 1.35, outputPerM: 5.4, cacheReadPerM: 0.3375 } },
  { test: (id) => id.includes('deepseek'), rate: { inputPerM: 0.56, outputPerM: 1.68, cacheReadPerM: 0.14 } },
];

export function resolveVertexPricingRate(modelId: string): VertexModelPriceRate | undefined {
  const lower = modelId.toLowerCase();
  for (const rule of VERTEX_PRICING_RULES) {
    if (rule.test(lower)) return rule.rate;
  }
  return undefined;
}

/**
 * Estimate USD cost for a single Vertex AI / Model Garden call from token counts.
 * Uses public reference list prices (estimated; actual Google Cloud Billing invoice may differ).
 * Per DSH TokenUsage semantics, `outputTokens` already includes `reasoningTokens` (and image output tokens).
 */
export function estimateVertexCostUsd(
  modelId: string,
  tokens: {
    inputTokens: number;
    outputTokens: number;
    reasoningTokens?: number;
    imageOutputTokens?: number;
    cacheReadTokens?: number;
  },
): number {
  const rate = resolveVertexPricingRate(modelId);
  if (!rate) return 0;
  const cacheRate = rate.cacheReadPerM ?? rate.inputPerM * 0.25;
  const billedOutput = Math.max(0, tokens.outputTokens);
  const imageOut = Math.min(Math.max(0, tokens.imageOutputTokens ?? 0), billedOutput);
  const textOut = billedOutput - imageOut;
  const inputCost = (Math.max(0, tokens.inputTokens) / 1_000_000) * rate.inputPerM;
  const cacheCost = (Math.max(0, tokens.cacheReadTokens ?? 0) / 1_000_000) * cacheRate;
  const outputCost =
    (textOut / 1_000_000) * rate.outputPerM +
    (imageOut / 1_000_000) * (rate.imageOutputPerM ?? rate.outputPerM);
  const total = inputCost + cacheCost + outputCost;
  return Number.isFinite(total) ? Math.round(total * 1_000_000) / 1_000_000 : 0;
}
