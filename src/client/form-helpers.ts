/**
 * Pure state-mapping helpers for VertexSettingsView.
 */

import {
  DEFAULT_CHAT_IMAGE_MODEL,
  DEFAULT_DISPLAY_NAME,
  DEFAULT_PROVIDER_ID,
  DEFAULT_VERTEX_MODELS,
  type VertexApiMode,
  type VertexApiVersion,
  type VertexAuthMode,
  type VertexModelConfig,
  type VertexPluginConfig,
  type VertexReasoningEffort,
  type VertexSafetyThreshold,
  type VertexUiStateResponse,
} from '../shared.js';
import type { DraftSecretPayload, SecretPatchPayload } from './api.js';

export interface VertexFormDraft {
  enabled: boolean;
  providerId: string;
  displayName: string;
  authMode: VertexAuthMode;
  project: string;
  location: string;
  apiMode: VertexApiMode;
  apiVersion: VertexApiVersion;
  baseURL: string;
  apiKeyEnv: string;
  serviceAccountPath: string;
  serviceAccountJsonEnv: string;
  adcPath: string;
  accessTokenEnv: string;
  proxyEnabled: boolean;
  proxyUrl: string;
  proxyNoProxy: string;
  proxyRejectUnauthorized: boolean;
  proxyFallbackToEnv: boolean;
  interactionsStore: boolean;
  interactionsThinkingSummaries: boolean;
  chatImageEnabled: boolean;
  chatImageModelId: string;
  chatImageAspectRatio: string;
  chatImageSize: string;
  chatImageReasoningEffort: VertexReasoningEffort;
  chatImageRegisterSkill: boolean;
  safetyHarassment: VertexSafetyThreshold;
  safetyHateSpeech: VertexSafetyThreshold;
  safetySexuallyExplicit: VertexSafetyThreshold;
  safetyDangerousContent: VertexSafetyThreshold;
  safetyCivicIntegrity: VertexSafetyThreshold;
  reasoningEffort: VertexReasoningEffort;
  defaultContextWindow: number;
  defaultMaxTokens: number;
  requestTimeoutMs: number;
  streamIdleTimeoutMs: number;
  retryMode: 'normal' | 'always';
  retryMaxRetries: number;
  headersText: string;
  models: VertexModelConfig[];

  // Ephemeral unsaved secrets (never populated back from server)
  newApiKey: string;
  clearApiKey: boolean;
  newServiceAccountJson: string;
  clearServiceAccountJson: boolean;
  newAccessToken: string;
  clearAccessToken: boolean;
}

export function serializeHeaders(headers: Record<string, string> | undefined): string {
  if (!headers || Object.keys(headers).length === 0) return '';
  return JSON.stringify(headers, null, 2);
}

export function parseHeadersText(text: string): { headers: Record<string, string>; error?: string } {
  const trimmed = text.trim();
  if (!trimmed) return { headers: {} };

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { headers: {}, error: 'Headers JSON must be a flat object.' };
      }
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (k.trim() && v !== undefined && v !== null) {
          out[k.trim()] = String(v);
        }
      }
      return { headers: out };
    } catch {
      return { headers: {}, error: 'Invalid JSON in custom headers.' };
    }
  }

  const out: Record<string, string> = {};
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx <= 0) {
      return { headers: {}, error: `Invalid header line "${line}"` };
    }
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (key) out[key] = val;
  }
  return { headers: out };
}

export function draftFromUiState(state: VertexUiStateResponse): VertexFormDraft {
  const cfg = state.config;
  return {
    enabled: cfg.enabled,
    providerId: cfg.providerId || DEFAULT_PROVIDER_ID,
    displayName: cfg.displayName || DEFAULT_DISPLAY_NAME,
    authMode: cfg.authMode,
    project: cfg.project || '',
    location: cfg.location || 'global',
    apiMode: cfg.apiMode,
    apiVersion: cfg.apiVersion,
    baseURL: cfg.baseURL || '',
    apiKeyEnv: cfg.apiKeyEnv,
    serviceAccountPath: cfg.serviceAccountPath || '',
    serviceAccountJsonEnv: cfg.serviceAccountJsonEnv,
    adcPath: cfg.adcPath || '',
    accessTokenEnv: cfg.accessTokenEnv,
    proxyEnabled: Boolean(cfg.proxy.enabled),
    proxyUrl: cfg.proxy.url || '',
    proxyNoProxy: cfg.proxy.noProxy || '',
    proxyRejectUnauthorized: cfg.proxy.rejectUnauthorized !== false,
    proxyFallbackToEnv: cfg.proxy.fallbackToEnv !== false,
    interactionsStore: Boolean(cfg.interactions.store),
    interactionsThinkingSummaries: cfg.interactions.thinkingSummaries !== false,
    chatImageEnabled: cfg.chatImage?.enabled !== false,
    chatImageModelId: cfg.chatImage?.modelId || DEFAULT_CHAT_IMAGE_MODEL,
    chatImageAspectRatio: cfg.chatImage?.aspectRatio || 'auto',
    chatImageSize: cfg.chatImage?.imageSize || '1K',
    chatImageReasoningEffort: cfg.chatImage?.reasoningEffort || 'medium',
    chatImageRegisterSkill: cfg.chatImage?.registerSkill !== false,
    safetyHarassment: cfg.safetySettings?.harassment || 'DEFAULT',
    safetyHateSpeech: cfg.safetySettings?.hateSpeech || 'DEFAULT',
    safetySexuallyExplicit: cfg.safetySettings?.sexuallyExplicit || 'DEFAULT',
    safetyDangerousContent: cfg.safetySettings?.dangerousContent || 'DEFAULT',
    safetyCivicIntegrity: cfg.safetySettings?.civicIntegrity || 'DEFAULT',
    reasoningEffort: cfg.reasoningEffort || 'medium',
    defaultContextWindow: cfg.defaultContextWindow,
    defaultMaxTokens: cfg.defaultMaxTokens,
    requestTimeoutMs: cfg.requestTimeoutMs,
    streamIdleTimeoutMs: cfg.streamIdleTimeoutMs,
    retryMode: cfg.retryPolicy.mode,
    retryMaxRetries: cfg.retryPolicy.maxRetries,
    headersText: serializeHeaders(cfg.headers),
    models:
      cfg.models.length > 0
        ? cfg.models.map((m) => ({
            ...m,
            ...(m.imageConfig ? { imageConfig: { ...m.imageConfig } } : {}),
          }))
        : DEFAULT_VERTEX_MODELS.map((m) => ({
            ...m,
            ...(m.imageConfig ? { imageConfig: { ...m.imageConfig } } : {}),
          })),
    newApiKey: '',
    clearApiKey: false,
    newServiceAccountJson: '',
    clearServiceAccountJson: false,
    newAccessToken: '',
    clearAccessToken: false,
  };
}

export function buildConfigPatch(draft: VertexFormDraft): { patch?: VertexPluginConfig; error?: string } {
  const parsedHeaders = parseHeadersText(draft.headersText);
  if (parsedHeaders.error) {
    return { error: parsedHeaders.error };
  }

  const sanitizedModels = draft.models
    .filter((m) => m.id.trim().length > 0)
    .map((m) => {
      const next: VertexModelConfig = {
        ...m,
        id: m.id.trim(),
        name: m.name?.trim() || m.id.trim(),
      };
      if (!next.apiMode || next.apiMode === 'auto') {
        delete next.apiMode;
      }
      if (!next.isAgent) {
        delete next.isAgent;
      }
      if (next.isImageModel === undefined) {
        delete next.isImageModel;
      }
      if (!next.isImageModel) {
        delete next.imageConfig;
      } else if (next.imageConfig) {
        const cleanedCfg = { ...next.imageConfig };
        if (!cleanedCfg.aspectRatio || cleanedCfg.aspectRatio === 'auto') delete cleanedCfg.aspectRatio;
        if (!cleanedCfg.imageSize || cleanedCfg.imageSize === 'auto') delete cleanedCfg.imageSize;
        if (Object.keys(cleanedCfg).length === 0) {
          delete next.imageConfig;
        } else {
          next.imageConfig = cleanedCfg;
        }
      }
      if (next.reasoning === false || next.isAgent) {
        delete next.reasoningEfforts;
        delete next.defaultReasoningEffort;
      } else if (Array.isArray(next.reasoningEfforts) && next.reasoningEfforts.length === 0) {
        delete next.reasoningEfforts;
      }
      return next;
    });

  return {
    patch: {
      enabled: draft.enabled,
      providerId: draft.providerId.trim() || DEFAULT_PROVIDER_ID,
      displayName: draft.displayName.trim() || DEFAULT_DISPLAY_NAME,
      authMode: draft.authMode,
      project: draft.project.trim(),
      location: draft.location.trim() || 'global',
      apiMode: draft.apiMode,
      apiVersion: draft.apiVersion,
      baseURL: draft.baseURL.trim(),
      headers: parsedHeaders.headers,
      apiKeyEnv: draft.apiKeyEnv.trim() || undefined,
      serviceAccountPath: draft.serviceAccountPath.trim(),
      serviceAccountJsonEnv: draft.serviceAccountJsonEnv.trim() || undefined,
      adcPath: draft.adcPath.trim(),
      accessTokenEnv: draft.accessTokenEnv.trim() || undefined,
      proxy: {
        enabled: draft.proxyEnabled,
        url: draft.proxyUrl.trim(),
        noProxy: draft.proxyNoProxy.trim(),
        rejectUnauthorized: draft.proxyRejectUnauthorized,
        fallbackToEnv: draft.proxyFallbackToEnv,
      },
      interactions: {
        store: draft.interactionsStore,
        thinkingSummaries: draft.interactionsThinkingSummaries,
      },
      chatImage: {
        enabled: draft.chatImageEnabled,
        modelId: draft.chatImageModelId.trim() || DEFAULT_CHAT_IMAGE_MODEL,
        aspectRatio: draft.chatImageAspectRatio.trim() || 'auto',
        imageSize: draft.chatImageSize.trim() || '1K',
        reasoningEffort: draft.chatImageReasoningEffort,
        registerSkill: draft.chatImageRegisterSkill,
      },
      safetySettings: {
        harassment: draft.safetyHarassment,
        hateSpeech: draft.safetyHateSpeech,
        sexuallyExplicit: draft.safetySexuallyExplicit,
        dangerousContent: draft.safetyDangerousContent,
        civicIntegrity: draft.safetyCivicIntegrity,
      },
      models: sanitizedModels,
      defaultContextWindow: Number(draft.defaultContextWindow) || 1048576,
      defaultMaxTokens: Number(draft.defaultMaxTokens) || 65536,
      reasoningEffort: draft.reasoningEffort,
      requestTimeoutMs: Number(draft.requestTimeoutMs) || 300_000,
      streamIdleTimeoutMs: Number(draft.streamIdleTimeoutMs) || 90_000,
      retryPolicy: {
        mode: draft.retryMode,
        maxRetries: Math.max(0, Math.min(8, Number(draft.retryMaxRetries) || 0)),
      },
    },
  };
}

export function buildSecretPatch(draft: VertexFormDraft): SecretPatchPayload | undefined {
  const out: SecretPatchPayload = {};
  let hasAny = false;

  if (draft.clearApiKey) {
    out.apiKey = null;
    hasAny = true;
  } else if (draft.newApiKey.trim()) {
    out.apiKey = draft.newApiKey.trim();
    hasAny = true;
  }

  if (draft.clearServiceAccountJson) {
    out.serviceAccountJson = null;
    hasAny = true;
  } else if (draft.newServiceAccountJson.trim()) {
    out.serviceAccountJson = draft.newServiceAccountJson.trim();
    hasAny = true;
  }

  if (draft.clearAccessToken) {
    out.accessToken = null;
    hasAny = true;
  } else if (draft.newAccessToken.trim()) {
    out.accessToken = draft.newAccessToken.trim();
    hasAny = true;
  }

  return hasAny ? out : undefined;
}

export function buildDraftSecrets(draft: VertexFormDraft): DraftSecretPayload | undefined {
  const out: DraftSecretPayload = {};
  let hasAny = false;
  if (draft.newApiKey.trim()) {
    out.apiKey = draft.newApiKey.trim();
    hasAny = true;
  }
  if (draft.newServiceAccountJson.trim()) {
    out.serviceAccountJson = draft.newServiceAccountJson.trim();
    hasAny = true;
  }
  if (draft.newAccessToken.trim()) {
    out.accessToken = draft.newAccessToken.trim();
    hasAny = true;
  }
  return hasAny ? out : undefined;
}
