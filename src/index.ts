/**
 * DeepSeek Harness (`dsh`) plugin for Google Cloud Vertex AI & Gemini Enterprise
 * Agent Platform API (`aiplatform.googleapis.com`).
 *
 * Features:
 * - Agent Platform Interactions API (`/interactions`), native Gemini `:streamGenerateContent`,
 *   and Vertex Model Garden OpenAI-compatible MaaS (`/endpoints/openapi/chat/completions`)
 * - All Vertex auth flows: Service Account JSON, gcloud ADC (including Windows `%APPDATA%\gcloud`),
 *   Vertex Express Mode API Key, and direct OAuth2 Bearer access token
 * - Isolated per-plugin HTTP/HTTPS/SOCKS4/SOCKS5/SOCKS5h proxy routing covering BOTH auth and model calls
 * - Live volatile config updates + fenced `/vertex/api/*` HTTP endpoints for the Web/Desktop Settings UI
 *
 * @module dsh-vertex
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/cordis-plugin-loader';
import {
  resolveImageAttachmentAccess,
  type AdapterRegistrationHandle,
  type DirectoryRegistrationHandle,
  type LlmConfigurableProvider,
} from '@deepseek-ai/dsh-llm';
import {
  credentialRef,
  isCredentialRefName,
  type CredentialInfo,
  type CredentialProvider,
} from '@deepseek-ai/dsh-credentials';
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment';
import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment';
import type {} from '@deepseek-ai/dsh-fs';
import type {} from '@deepseek-ai/dsh-skill';
import type { ToolRuntime } from '@deepseek-ai/dsh-tools';
import type { SettingsForms } from '@deepseek-ai/dsh-settings';
import type {} from '@deepseek-ai/dsh-host-webserver';
import {
  createCredentialLookup,
  detectVertexEnvironment,
  parseServiceAccountJson,
  VertexAuthManager,
} from './auth.ts';
import {
  createVertexChatImageTool,
  executeAndRecordVertexImageGeneration,
  registerVertexImageSkillScope,
} from './chat-image-tool.ts';
import {
  Config,
  readPlainPluginConfig,
  resolvePluginConfig,
  type ResolvedVertexConfig,
} from './config.ts';
import { VertexLlmAdapter } from './adapter.ts';
import { VertexImageStore, normalizeGeneratedMediaType } from './images.ts';
import { ProxyTransportManager, resolveProxyPolicy } from './proxy.ts';
import {
  DEFAULT_VERTEX_MODELS,
  PLUGIN_PACKAGE_NAME,
  resolveEffectiveApiMode,
  VERTEX_API_PREFIX,
  type CredentialStatusSummary,
  type VertexGenerateImageRequest,
  type VertexPluginConfig,
  type VertexUiStateResponse,
  type VertexUsageRange,
} from './shared.ts';
import {
  buildEndpointUrl,
  discoverVertexModels,
  runConnectionTest,
} from './transports.ts';
import { VertexUsageLedger, localDayKey, type RecordVertexUsageInput } from './usage.ts';

export { VertexLlmAdapter } from './adapter.ts';
export {
  createVertexChatImageTool,
  executeAndRecordVertexImageGeneration,
  registerVertexImageSkillScope,
  VERTEX_IMAGE_SKILL_DESCRIPTION,
  VERTEX_IMAGE_SKILL_MARKDOWN,
  VERTEX_IMAGE_SKILL_WHEN_TO_USE,
  type VertexImageServiceDeps,
} from './chat-image-tool.ts';
export { VertexImageStore, normalizeGeneratedMediaType, type SaveGeneratedImageInput } from './images.ts';
export {
  VertexUsageLedger,
  localDayKey,
  type RecordVertexUsageInput,
} from './usage.ts';
export {
  VertexAuthManager,
  candidateAdcPaths,
  createCredentialLookup,
  detectVertexEnvironment,
  parseServiceAccountJson,
  signServiceAccountJwt,
} from './auth.ts';
export {
  Config,
  readPlainPluginConfig,
  resolvePluginConfig,
  unwrapVolatile,
  type ResolvedVertexConfig,
} from './config.ts';
export {
  buildGenerateContentPayload,
  buildGeminiSafetySettings,
  buildInteractionsPayload,
  buildInteractionsSafetySettings,
  buildOpenAICompatPayload,
  prepareRequestContext,
  type PreparedRequestContext,
  type VertexReplayBlock,
  type VertexReplayState,
} from './convert.ts';
export {
  ProxyTransportManager,
  matchesNoProxy,
  parseProxyUrl,
  resolveProxyPolicy,
  type ParsedProxyTarget,
  type ResolvedProxyPolicy,
} from './proxy.ts';
export {
  buildEndpointUrl,
  discoverVertexModels,
  executeVertexStream,
  generateVertexImages,
  runConnectionTest,
} from './transports.ts';
export * from './shared.ts';

export const name = 'llm-vertex';
export const inject = ['llm'] as const;

interface ConnectionGuard {
  requestRejection?(req: IncomingMessage): { status?: number; message?: string } | undefined;
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error('Request body too large');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

async function describeRef(
  credentials: CredentialProvider | undefined,
  refName: string,
  getEnv: (name: string) => string | undefined,
): Promise<CredentialStatusSummary> {
  const trimmed = refName.trim();
  if (!trimmed) {
    return { ref: '', configured: false, writable: false };
  }
  if (credentials && isCredentialRefName(trimmed)) {
    const info: CredentialInfo = await credentials.describe(credentialRef(trimmed));
    return {
      ref: trimmed,
      configured: info.configured,
      writable: info.writable,
      ...(info.source !== undefined ? { source: info.source } : {}),
      ...(info.masked !== undefined ? { masked: info.masked } : {}),
    };
  }
  const envVal = getEnv(trimmed);
  return {
    ref: trimmed,
    configured: Boolean(envVal && envVal.trim().length > 0),
    writable: false,
    ...(envVal && envVal.trim().length > 0 ? { source: 'env' } : {}),
  };
}

function isSettingsConflict(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'SETTINGS_CONFLICT'
  );
}

/**
 * Mount the `dsh-vertex` Host plugin into DSH.
 */
export function apply(ctx: Context, rawConfig: VertexPluginConfig = {}): void {
  const entryId = ctx.fiber.entry?.options.id ?? 'vertex';
  const transport = new ProxyTransportManager();
  const authManager = new VertexAuthManager();

  const launchEnv = launchEnvironmentOf(ctx);
  const getEnv = (envName: string): string | undefined => launchEnv.get(envName)?.value ?? process.env[envName];
  const usageLedger = new VertexUsageLedger({ dshHome: getEnv('DSH_HOME') });
  const imageStore = new VertexImageStore({ dshHome: getEnv('DSH_HOME') });

  // Suppress generic raw schema auto-form because we provide a dedicated Settings UI.
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber), 'dsh-vertex: settings policy');
  });

  ctx.effect(() => () => {
    void transport.closeAll();
  }, 'dsh-vertex: proxy transport cleanup');

  const getCredentials = (): CredentialProvider | undefined => ctx.get('credentials') as CredentialProvider | undefined;
  const getSettings = (): SettingsForms | undefined => ctx.get('settings') as SettingsForms | undefined;

  let cachedRawSnapshot: string | undefined;
  let cachedResolved: ResolvedVertexConfig | undefined;

  const currentConfig = (): ResolvedVertexConfig => {
    const plain = readPlainPluginConfig(rawConfig);
    const serialized = JSON.stringify(plain);
    if (serialized === cachedRawSnapshot && cachedResolved !== undefined) {
      return cachedResolved;
    }
    const resolved = resolvePluginConfig(plain);
    cachedRawSnapshot = serialized;
    cachedResolved = resolved;
    return resolved;
  };

  // Eager validation on initial mount
  currentConfig();

  const buildLookup = () => createCredentialLookup(getCredentials(), getEnv);

  const adapter = new VertexLlmAdapter({
    getConfig: currentConfig,
    getProxyPolicy: (cfg) => resolveProxyPolicy(cfg.proxy, getEnv),
    resolveAuth: (cfg, policy, signal) => authManager.resolve(cfg, buildLookup(), transport, policy, signal),
    transport,
    resolveAttachments: () => ctx.get('attachments') as AttachmentStore | undefined,
    resolveImageAccess: (attachments, ref: ImageAttachmentRef) =>
      resolveImageAttachmentAccess(
        attachments,
        (hostPath) => (ctx.get('fs') as { processPathFromHostPath?(p: string): string | undefined } | undefined)?.processPathFromHostPath?.(hostPath),
        ref,
      ),
    onSaveGeneratedImage: (input) => imageStore.saveImage(input),
    onUsageRecord: (entry) => usageLedger.record(entry),
  });

  let adapterHandle: AdapterRegistrationHandle | undefined;
  let directoryHandle: DirectoryRegistrationHandle | undefined;
  let lastRouteSnapshot: unknown;
  let lastDirectorySnapshot: unknown;
  let lastModelsSnapshot: unknown;

  let toolsSvc: ToolRuntime | undefined;
  let toolDisposer: (() => void) | undefined;
  let skillsCtx: Context | undefined;
  let skillDisposer: (() => void) | undefined;

  const syncChatImageToolAndSkill = (): void => {
    const cfg = currentConfig();
    const shouldEnableTool = cfg.enabled && cfg.chatImage.enabled;
    const shouldEnableSkill = shouldEnableTool && cfg.chatImage.registerSkill;

    if (toolsSvc) {
      if (shouldEnableTool && !toolDisposer) {
        toolDisposer = toolsSvc.register(
          createVertexChatImageTool({
            ctx,
            getConfig: currentConfig,
            getProxyPolicy: (c) => resolveProxyPolicy(c.proxy, getEnv),
            resolveAuth: (c, policy, signal) => authManager.resolve(c, buildLookup(), transport, policy, signal),
            transport,
            imageStore,
            onUsageRecord: (entry) => usageLedger.record(entry),
          }),
        );
      } else if (!shouldEnableTool && toolDisposer) {
        try {
          toolDisposer();
        } finally {
          toolDisposer = undefined;
        }
      }
    }

    if (skillsCtx) {
      if (shouldEnableSkill && !skillDisposer) {
        skillDisposer = registerVertexImageSkillScope(skillsCtx);
      } else if (!shouldEnableSkill && skillDisposer) {
        try {
          skillDisposer();
        } finally {
          skillDisposer = undefined;
        }
      }
    }
  };

  const syncRegistrations = (): void => {
    const cfg = currentConfig();

    const dirEntries: LlmConfigurableProvider[] = [
      {
        provider: cfg.providerId,
        displayName: cfg.displayName,
        settingsNs: entryId,
        settingsPath: [],
        declared: true,
        ...(cfg.baseURL ? { defaultBaseURL: cfg.baseURL } : {}),
        baseURLEnv: ['GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION'],
        nativeAuth: {
          env: [cfg.serviceAccountJsonEnv, cfg.apiKeyEnv, 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_API_KEY'],
          oauth: false,
        },
      },
    ];

    if (!deepEqualJson(dirEntries, lastDirectorySnapshot)) {
      if (!directoryHandle) {
        directoryHandle = ctx.llm.registerConfigurableProviders(dirEntries);
      } else {
        directoryHandle.replace(dirEntries);
      }
      lastDirectorySnapshot = dirEntries;
    }

    const nextRoutes = cfg.enabled ? [cfg.providerId] : [];
    const routeFacts = {
      routes: nextRoutes,
      displayName: cfg.displayName,
      retryPolicy: cfg.retryPolicy,
    };

    if (!deepEqualJson(routeFacts, lastRouteSnapshot)) {
      if (!adapterHandle) {
        if (nextRoutes.length > 0) {
          adapterHandle = ctx.llm.registerAdapter(nextRoutes, adapter);
          lastRouteSnapshot = routeFacts;
        }
      } else {
        adapterHandle.replace(nextRoutes);
        lastRouteSnapshot = routeFacts;
      }
    }

    const modelFacts = { providerId: cfg.providerId, enabled: cfg.enabled, models: cfg.models };
    if (!deepEqualJson(modelFacts, lastModelsSnapshot)) {
      lastModelsSnapshot = modelFacts;
      if (cfg.enabled) {
        ctx.emit('llm/models-updated', cfg.providerId);
      }
    }

    syncChatImageToolAndSkill();
  };

  syncRegistrations();

  ctx.inject(['tools'], (toolCtx) => {
    const tools = toolCtx.get('tools') ?? (toolCtx as unknown as { tools?: ToolRuntime }).tools;
    if (!tools || typeof tools.register !== 'function') return;
    toolsSvc = tools;
    syncChatImageToolAndSkill();
    toolCtx.effect(
      () => () => {
        toolsSvc = undefined;
        try {
          toolDisposer?.();
        } finally {
          toolDisposer = undefined;
        }
      },
      `${PLUGIN_PACKAGE_NAME}: chat image tool`,
    );
  });

  ctx.inject(['skills'], (sc) => {
    const skills = sc.get('skills') ?? (sc as unknown as { skills?: unknown }).skills;
    if (!skills) return;
    skillsCtx = sc;
    syncChatImageToolAndSkill();
    sc.effect(
      () => () => {
        skillsCtx = undefined;
        try {
          skillDisposer?.();
        } finally {
          skillDisposer = undefined;
        }
      },
      `${PLUGIN_PACKAGE_NAME}: chat image skill`,
    );
  });

  ctx.llm.registerModelDiscovery(entryId, async (_req, signal) => {
    const cfg = currentConfig();
    const policy = resolveProxyPolicy(cfg.proxy, getEnv);
    const auth = await authManager.resolve(cfg, buildLookup(), transport, policy, signal);
    return discoverVertexModels({ config: cfg, auth, transport, proxyPolicy: policy, signal });
  });

  ctx.on('loader/volatile-update', () => {
    try {
      authManager.clearCache();
      syncRegistrations();
    } catch (error) {
      ctx.logger.error('dsh-vertex: failed to apply volatile config update');
      ctx.logger.error(error);
    }
  });

  const buildUiState = async (): Promise<VertexUiStateResponse> => {
    const cfg = currentConfig();
    const creds = getCredentials();
    const settings = getSettings();
    const descriptor = settings?.describe({ redactSecrets: true }).find((d) => d.ns === entryId);

    const [apiKeyStatus, saJsonStatus, tokenStatus] = await Promise.all([
      describeRef(creds, cfg.apiKeyEnv, getEnv),
      describeRef(creds, cfg.serviceAccountJsonEnv, getEnv),
      describeRef(creds, cfg.accessTokenEnv, getEnv),
    ]);

    let serviceAccountEmail: string | undefined;
    let serviceAccountProjectId: string | undefined;
    try {
      const lookup = buildLookup();
      const rawSa = cfg.serviceAccountJsonEnv ? await lookup.resolve(cfg.serviceAccountJsonEnv) : undefined;
      if (rawSa) {
        const parsed = parseServiceAccountJson(rawSa, cfg.serviceAccountJsonEnv);
        serviceAccountEmail = parsed.client_email;
        serviceAccountProjectId = parsed.project_id;
      }
    } catch {
      // ignore malformed SA during passive status inspection
    }

    const detectedEnv = detectVertexEnvironment(cfg, getEnv);
    const effectiveProject = cfg.project || serviceAccountProjectId || detectedEnv.project || '';
    const effectiveLocation = cfg.location || detectedEnv.location || 'global';
    const previewMode = resolveEffectiveApiMode({
      routeApiMode: cfg.apiMode,
      modelId: cfg.models[0]?.id || 'gemini-4-carbon',
      modelConfig: cfg.models[0],
      baseURL: cfg.baseURL,
      hasProjectLocation: Boolean(effectiveProject && effectiveLocation),
      authMethod: cfg.authMode === 'api-key' ? 'api-key' : undefined,
    });

    let effectiveEndpoint = '';
    try {
      effectiveEndpoint = buildEndpointUrl(
        previewMode,
        cfg.models[0]?.id || 'gemini-4-carbon',
        cfg,
        {
          method: cfg.authMode === 'api-key' ? 'api-key' : 'service-account',
          headers: {},
          ...(effectiveProject ? { project: effectiveProject } : {}),
          location: effectiveLocation,
          label: '',
        },
      );
    } catch {
      effectiveEndpoint =
        effectiveLocation === 'global'
          ? 'https://aiplatform.googleapis.com'
          : `https://${effectiveLocation}-aiplatform.googleapis.com`;
    }

    return {
      entryId,
      revision: descriptor?.revision ?? 0,
      writable: settings?.writable ?? false,
      config: {
        enabled: cfg.enabled,
        providerId: cfg.providerId,
        displayName: cfg.displayName,
        authMode: cfg.authMode,
        project: cfg.project,
        location: cfg.location,
        apiMode: cfg.apiMode,
        apiVersion: cfg.apiVersion,
        baseURL: cfg.baseURL,
        headers: cfg.headers,
        apiKeyEnv: cfg.apiKeyEnv,
        serviceAccountPath: cfg.serviceAccountPath,
        serviceAccountJsonEnv: cfg.serviceAccountJsonEnv,
        adcPath: cfg.adcPath,
        accessTokenEnv: cfg.accessTokenEnv,
        proxy: cfg.proxy,
        interactions: cfg.interactions,
        chatImage: cfg.chatImage,
        safetySettings: cfg.safetySettings,
        models: cfg.models,
        defaultContextWindow: cfg.defaultContextWindow,
        defaultMaxTokens: cfg.defaultMaxTokens,
        reasoningEffort: cfg.reasoningEffort,
        requestTimeoutMs: cfg.requestTimeoutMs,
        streamIdleTimeoutMs: cfg.streamIdleTimeoutMs,
        retryPolicy: {
          mode: cfg.retryPolicy.mode,
          maxRetries: cfg.retryPolicy.mode === 'normal' ? cfg.retryPolicy.maxRetries : 3,
        },
      },
      credentials: {
        apiKey: apiKeyStatus,
        serviceAccountJson: saJsonStatus,
        accessToken: tokenStatus,
        ...(serviceAccountEmail ? { serviceAccountEmail } : {}),
        ...(serviceAccountProjectId ? { serviceAccountProjectId } : {}),
      },
      detectedEnv,
      ...(cfg.enabled
        ? {
            activeRoute: {
              provider: cfg.providerId,
              displayName: cfg.displayName,
              modelCount: cfg.models.length,
              effectiveEndpoint,
            },
          }
        : {}),
      presetModels: [...DEFAULT_VERTEX_MODELS],
    };
  };

  // Register fenced HTTP routes for Web/Desktop Settings UI
  ctx.inject(['webServer'], (webCtx) => {
    const webServer = webCtx.webServer as {
      register(route: {
        kind: 'exact' | 'prefix';
        path: string;
        handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
      }): () => void;
    };

    webCtx.effect(
      () =>
        webServer.register({
          kind: 'prefix',
          path: VERTEX_API_PREFIX,
          handler: async (req, res) => {
            const connection = webCtx.get('connection') as ConnectionGuard | undefined;
            const rejected = connection?.requestRejection?.(req);
            if (rejected) {
              writeJson(res, rejected.status ?? 403, { ok: false, error: rejected.message || 'Forbidden' });
              return;
            }

            const parsedReqUrl = new URL(req.url ?? '/', 'http://dsh.internal');
            const pathname = parsedReqUrl.pathname;
            const action = pathname.startsWith(`${VERTEX_API_PREFIX}/`)
              ? pathname.slice(VERTEX_API_PREFIX.length + 1)
              : '';

            const parseRange = (raw: string | null): VertexUsageRange => {
              if (raw === 'today' || raw === '7d' || raw === '30d' || raw === 'all') return raw;
              return '7d';
            };
            const parseIncludeProbes = (raw: string | null): boolean => raw !== '0' && raw !== 'false';

            try {
              if (action === 'state' && (req.method === 'GET' || req.method === 'POST')) {
                writeJson(res, 200, { ok: true, state: await buildUiState() });
                return;
              }

              if (action === 'usage' && req.method === 'GET') {
                const range = parseRange(parsedReqUrl.searchParams.get('range'));
                const includeProbes = parseIncludeProbes(parsedReqUrl.searchParams.get('includeProbes'));
                const summary = await usageLedger.summarize(range, { includeProbes });
                writeJson(res, 200, { ok: true, summary });
                return;
              }

              if (action === 'usage/export' && req.method === 'GET') {
                const records = await usageLedger.exportRecords();
                writeJson(res, 200, {
                  ok: true,
                  exportedAt: new Date().toISOString(),
                  count: records.length,
                  records,
                });
                return;
              }

              if (action === 'images' && req.method === 'GET') {
                const includeDataUrls = parsedReqUrl.searchParams.get('includeDataUrls') !== '0';
                const rawLimit = Number(parsedReqUrl.searchParams.get('limit') ?? '24');
                const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 24;
                const images = await imageStore.listImages({ includeDataUrls, limit });
                writeJson(res, 200, {
                  ok: true,
                  displayDir: imageStore.displayDir,
                  images,
                });
                return;
              }

              if (action === 'images/item' && req.method === 'GET') {
                const id = parsedReqUrl.searchParams.get('id')?.trim() || '';
                if (!id) {
                  writeJson(res, 400, { ok: false, error: 'Missing image id' });
                  return;
                }
                const found = await imageStore.readImageDataUrl(id);
                if (!found) {
                  writeJson(res, 404, { ok: false, error: 'Image not found' });
                  return;
                }
                writeJson(res, 200, {
                  ok: true,
                  image: { ...found.record, dataUrl: found.dataUrl },
                });
                return;
              }

              if (req.method !== 'POST') {
                writeJson(res, 405, { ok: false, error: 'Method not allowed' });
                return;
              }

              const maxBodyBytes = action === 'images/generate' ? 32 * 1024 * 1024 : 1024 * 1024;
              const body = await readJsonBody(req, maxBodyBytes);

              if (action === 'save') {
                const settings = getSettings();
                if (!settings) {
                  writeJson(res, 503, { ok: false, error: 'Settings service is unavailable in this profile' });
                  return;
                }
                const patch = (body.configPatch ?? {}) as VertexPluginConfig;
                const expectedRevision = typeof body.expectedRevision === 'number' ? body.expectedRevision : undefined;

                // Validate merged config before writing
                const mergedPreview = { ...readPlainPluginConfig(rawConfig), ...patch };
                resolvePluginConfig(mergedPreview);
                if (mergedPreview.proxy?.url) {
                  resolveProxyPolicy(mergedPreview.proxy, getEnv);
                }

                // Store secrets securely in ctx.credentials first if supplied
                const secrets = (body.secrets ?? {}) as {
                  apiKey?: string | null;
                  serviceAccountJson?: string | null;
                  accessToken?: string | null;
                };
                const creds = getCredentials();
                const cfgNext = resolvePluginConfig(mergedPreview);

                const applySecret = async (refName: string, val: string | null | undefined, isSaJson = false) => {
                  if (val === undefined) return;
                  if (!creds) {
                    throw new Error('Credentials service is unavailable; set values via environment variables instead');
                  }
                  if (!isCredentialRefName(refName)) {
                    throw new Error(`Invalid credential reference name "${refName}"`);
                  }
                  if (val === null || val.trim() === '') {
                    await creds.unset(credentialRef(refName));
                    return;
                  }
                  const trimmed = val.trim();
                  if (isSaJson) {
                    parseServiceAccountJson(trimmed, refName);
                  }
                  await creds.set(credentialRef(refName), trimmed);
                };

                await applySecret(cfgNext.apiKeyEnv, secrets.apiKey, false);
                await applySecret(cfgNext.serviceAccountJsonEnv, secrets.serviceAccountJson, true);
                await applySecret(cfgNext.accessTokenEnv, secrets.accessToken, false);

                try {
                  await settings.update(entryId, patch, expectedRevision);
                } catch (err) {
                  if (isSettingsConflict(err)) {
                    writeJson(res, 409, { ok: false, code: 'settings-conflict', error: (err as Error).message });
                    return;
                  }
                  throw err;
                }

                authManager.clearCache();
                syncRegistrations();
                writeJson(res, 200, { ok: true, state: await buildUiState() });
                return;
              }

              const createDraftLookup = (
                cfg: ReturnType<typeof resolvePluginConfig>,
                draftSecrets: {
                  apiKey?: string;
                  serviceAccountJson?: string;
                  accessToken?: string;
                },
              ) => {
                const baseLookup = buildLookup();
                return {
                  async resolve(refName: string): Promise<string | undefined> {
                    if (refName === cfg.apiKeyEnv && draftSecrets.apiKey?.trim()) {
                      return draftSecrets.apiKey.trim();
                    }
                    if (refName === cfg.serviceAccountJsonEnv && draftSecrets.serviceAccountJson?.trim()) {
                      return draftSecrets.serviceAccountJson.trim();
                    }
                    if (refName === cfg.accessTokenEnv && draftSecrets.accessToken?.trim()) {
                      return draftSecrets.accessToken.trim();
                    }
                    return baseLookup.resolve(refName);
                  },
                  getEnv,
                };
              };

              const resolveDraftContext = (payload: Record<string, unknown>) => {
                const draftPatch = (payload.draftConfig ?? {}) as VertexPluginConfig;
                const draftSecrets = (payload.draftSecrets ?? {}) as {
                  apiKey?: string;
                  serviceAccountJson?: string;
                  accessToken?: string;
                };
                const cfg = resolvePluginConfig({ ...readPlainPluginConfig(rawConfig), ...draftPatch });
                const policy = resolveProxyPolicy(cfg.proxy, getEnv);
                const lookup = createDraftLookup(cfg, draftSecrets);
                return { cfg, policy, lookup };
              };

              if (action === 'test') {
                const { cfg, policy, lookup: testLookup } = resolveDraftContext(body);

                const testModelId =
                  typeof body.modelId === 'string' && body.modelId.trim()
                    ? body.modelId.trim()
                    : cfg.models[0]?.id || 'gemini-3.8-flash';
                const modelCfg = cfg.models.find((m) => m.id === testModelId);

                const result = await runConnectionTest({
                  config: cfg,
                  resolveAuth: (sig) => authManager.resolve(cfg, testLookup, transport, policy, sig),
                  transport,
                  proxyPolicy: policy,
                  ...(modelCfg ? { modelConfig: modelCfg } : {}),
                  modelId: testModelId,
                });

                await usageLedger
                  .record({
                    provider: cfg.providerId,
                    model: testModelId,
                    apiMode: (result.apiMode && result.apiMode !== 'auto' ? result.apiMode : 'generate-content'),
                    authMethod: result.authMethod || cfg.authMode,
                    location: cfg.location,
                    proxyUsed: result.proxyUsed || 'direct',
                    latencyMs: result.totalLatencyMs,
                    ok: result.ok,
                    ...(result.error ? { errorCode: 'PROBE_FAILED', errorMessage: result.error } : {}),
                    isProbe: true,
                  })
                  .catch(() => {});

                writeJson(res, 200, result);
                return;
              }

              if (action === 'usage/clear') {
                await usageLedger.clear();
                const range = parseRange(parsedReqUrl.searchParams.get('range') || (typeof body.range === 'string' ? body.range : null));
                const includeProbes = body.includeProbes !== false && parseIncludeProbes(parsedReqUrl.searchParams.get('includeProbes'));
                const summary = await usageLedger.summarize(range, { includeProbes });
                writeJson(res, 200, { ok: true, summary });
                return;
              }

              if (action === 'discover') {
                const { cfg, policy, lookup: discoverLookup } = resolveDraftContext(body);
                const auth = await authManager.resolve(cfg, discoverLookup, transport, policy);
                const models = await discoverVertexModels({
                  config: cfg,
                  auth,
                  transport,
                  proxyPolicy: policy,
                });
                writeJson(res, 200, { ok: true, models });
                return;
              }

              if (action === 'images/generate') {
                const { cfg, policy, lookup: imgLookup } = resolveDraftContext(body);
                const request = body as unknown as VertexGenerateImageRequest;
                const modelId =
                  typeof request.modelId === 'string' && request.modelId.trim()
                    ? request.modelId.trim()
                    : cfg.chatImage.modelId ||
                      cfg.models.find((m) => m.isImageModel)?.id ||
                      'gemini-nano-banana-2.1';

                const result = await executeAndRecordVertexImageGeneration(
                  {
                    ctx,
                    getConfig: () => cfg,
                    getProxyPolicy: () => policy,
                    resolveAuth: (_c, _p, sig) => authManager.resolve(cfg, imgLookup, transport, policy, sig),
                    transport,
                    imageStore,
                    onUsageRecord: (entry) => usageLedger.record(entry),
                  },
                  { ...request, modelId },
                );

                writeJson(res, 200, result);
                return;
              }

              if (action === 'images/delete') {
                if (body.clearAll === true) {
                  await imageStore.clear();
                  writeJson(res, 200, { ok: true, cleared: true });
                  return;
                }
                const id = typeof body.id === 'string' ? body.id.trim() : '';
                if (!id) {
                  writeJson(res, 400, { ok: false, error: 'Missing image id' });
                  return;
                }
                const deleted = await imageStore.deleteImage(id);
                writeJson(res, 200, { ok: true, deleted });
                return;
              }

              writeJson(res, 404, { ok: false, error: `Unknown vertex API action "${action}"` });
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              writeJson(res, 400, { ok: false, error: message });
            }
          },
        }),
      `${PLUGIN_PACKAGE_NAME}: webserver routes`,
    );
  });
}
