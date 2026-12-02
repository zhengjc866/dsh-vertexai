/**
 * Interactive settings panel for configuring Google Cloud Vertex AI / Agent Platform API,
 * authentication credentials, isolated network proxy, models/agents, and live diagnostics.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_CHAT_IMAGE_MODEL,
  DEFAULT_VERTEX_MODELS,
  getDefaultModelThinkingProfile,
  isImageGenerationModel,
  VERTEX_ASPECT_RATIOS,
  VERTEX_IMAGE_SIZES,
  VERTEX_REGIONS,
  VERTEX_SAFETY_THRESHOLDS,
  VERTEX_SELECTABLE_THINKING_LEVELS,
  type CredentialStatusSummary,
  type VertexApiMode,
  type VertexApiVersion,
  type VertexAuthMode,
  type VertexModelConfig,
  type VertexReasoningEffort,
  type VertexSafetyThreshold,
  type VertexTestResponse,
  type VertexUiStateResponse,
} from '../shared.js';
import {
  discoverVertexModels,
  fetchVertexState,
  saveVertexConfig,
  testVertexConnection,
} from './api.js';
import {
  buildConfigPatch,
  buildDraftSecrets,
  buildSecretPatch,
  draftFromUiState,
  type VertexFormDraft,
} from './form-helpers.js';
import { translate, type UiLang, type VertexLocaleKey } from './locales.js';

const PROXY_PRESETS = [
  'http://127.0.0.1:7890',
  'socks5h://127.0.0.1:7891',
  'socks5h://127.0.0.1:1080',
  'http://127.0.0.1:10809',
] as const;

export interface VertexSettingsViewProps {
  lang: UiLang;
}

function SecretStatusBadge({
  summary,
  willClear,
  t,
}: {
  summary?: CredentialStatusSummary;
  willClear: boolean;
  t: (k: VertexLocaleKey, params?: Record<string, unknown>) => string;
}) {
  if (willClear) {
    return <span className="dvx-pill warn">{t('willClearSecret')}</span>;
  }
  if (summary?.configured) {
    return (
      <span className="dvx-pill ok">
        {t('secretConfigured')}
        {summary.source ? ` (${summary.source})` : ''}
        {summary.masked ? ` · ${summary.masked}` : ''}
      </span>
    );
  }
  return <span className="dvx-pill muted">{t('secretUnset')}</span>;
}

export function VertexSettingsView({ lang }: VertexSettingsViewProps) {
  const t = useCallback(
    (key: VertexLocaleKey, params?: Record<string, unknown>) => translate(lang, key, params),
    [lang],
  );

  const [uiState, setUiState] = useState<VertexUiStateResponse | null>(null);
  const [draft, setDraft] = useState<VertexFormDraft | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);
  const [diagResult, setDiagResult] = useState<VertexTestResponse | null>(null);
  const [presetToAdd, setPresetToAdd] = useState<string>(DEFAULT_VERTEX_MODELS[0]?.id ?? 'gemini-4-carbon');
  const [testModelId, setTestModelId] = useState<string>('gemini-3.8-flash');
  const [showEnvRefs, setShowEnvRefs] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);

  const saFileInputRef = useRef<HTMLInputElement | null>(null);

  const loadState = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const next = await fetchVertexState();
      setUiState(next);
      const nextDraft = draftFromUiState(next);
      setDraft(nextDraft);
      if (nextDraft.models.length > 0) {
        setTestModelId((prev) =>
          nextDraft.models.some((m) => m.id === prev) ? prev : nextDraft.models[0].id,
        );
      }
    } catch (err) {
      setErrorMsg(t('loadErrorPrefix') + (err instanceof Error ? err.message : String(err)));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  const updateDraft = useCallback(
    <K extends keyof VertexFormDraft>(key: K, value: VertexFormDraft[K]) => {
      setDraft((prev) => (prev ? { ...prev, [key]: value } : prev));
      setNoticeMsg(null);
    },
    [],
  );

  const handleSaFileSelect = async (file: File | undefined) => {
    if (!file || !draft) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as { project_id?: string; client_email?: string; private_key?: string };
      if (!parsed.client_email || !parsed.private_key) {
        throw new Error('Selected JSON is missing client_email or private_key.');
      }
      setDraft((prev) =>
        prev
          ? {
              ...prev,
              newServiceAccountJson: text.trim(),
              clearServiceAccountJson: false,
              project: prev.project.trim() || parsed.project_id || '',
              authMode: prev.authMode === 'api-key' ? 'service-account' : prev.authMode,
            }
          : prev,
      );
      setErrorMsg(null);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSave = async () => {
    if (!draft || !uiState) return;
    setErrorMsg(null);
    setNoticeMsg(null);

    const { patch, error } = buildConfigPatch(draft);
    if (!patch || error) {
      setErrorMsg(error || t('customHeadersError'));
      return;
    }

    setSaving(true);
    try {
      const res = await saveVertexConfig({
        configPatch: patch,
        secrets: buildSecretPatch(draft),
        expectedRevision: uiState.revision,
      });

      if (!res.ok) {
        setErrorMsg(t('conflictError'));
        await loadState();
        return;
      }

      setUiState(res.state);
      setDraft(draftFromUiState(res.state));
      setNoticeMsg(t('savedBanner'));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    if (!draft) return;
    setErrorMsg(null);
    setNoticeMsg(null);

    const { patch, error } = buildConfigPatch(draft);
    if (!patch || error) {
      setErrorMsg(error || t('customHeadersError'));
      return;
    }

    setTesting(true);
    try {
      const res = await testVertexConnection({
        draftConfig: patch,
        draftSecrets: buildDraftSecrets(draft),
        modelId: testModelId || draft.models[0]?.id || 'gemini-3.8-flash',
      });
      setDiagResult(res);
    } catch (err) {
      setDiagResult({
        ok: false,
        totalLatencyMs: 0,
        steps: [],
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTesting(false);
    }
  };

  const handleDiscover = async () => {
    if (!draft) return;
    setErrorMsg(null);
    setNoticeMsg(null);

    const { patch, error } = buildConfigPatch(draft);
    if (!patch || error) {
      setErrorMsg(error || t('customHeadersError'));
      return;
    }

    setDiscovering(true);
    try {
      const found = await discoverVertexModels({
        draftConfig: patch,
        draftSecrets: buildDraftSecrets(draft),
      });
      const existing = new Set(draft.models.map((m) => m.id));
      const newEntries: VertexModelConfig[] = [];
      for (const m of found) {
        if (existing.has(m.id)) continue;
        existing.add(m.id);
        const isImg = isImageGenerationModel(m.id);
        const supportsReasoning = /gemini-(?:2\.5|[3-9]|\d{2,})|deepseek-(?:r1|v[34])|gemini-nano-banana/i.test(m.id);
        const thinkingProfile = supportsReasoning ? getDefaultModelThinkingProfile(m.id) : undefined;
        newEntries.push({
          id: m.id,
          name: m.name || m.id,
          contextWindow: draft.defaultContextWindow,
          maxTokens: draft.defaultMaxTokens,
          input: ['text', 'image'],
          ...(isImg ? { isImageModel: true } : {}),
          reasoning: supportsReasoning,
          ...(thinkingProfile
            ? {
                reasoningEfforts: [...thinkingProfile.efforts],
                defaultReasoningEffort: thinkingProfile.defaultEffort,
              }
            : {}),
        });
      }
      if (newEntries.length > 0) {
        updateDraft('models', [...draft.models, ...newEntries]);
        setNoticeMsg(t('discoveredNotice', { added: newEntries.length, total: found.length }));
      } else {
        setNoticeMsg(t('discoverNoneNotice', { total: found.length }));
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setDiscovering(false);
    }
  };

  const handleAddPreset = () => {
    if (!draft) return;
    const pool = uiState?.presetModels.length ? uiState.presetModels : DEFAULT_VERTEX_MODELS;
    const preset = pool.find((m) => m.id === presetToAdd);
    if (!preset) return;
    if (draft.models.some((m) => m.id === preset.id)) return;
    updateDraft('models', [...draft.models, { ...preset }]);
  };

  const handleResetToLatestPresets = () => {
    if (!draft) return;
    const pool = uiState?.presetModels.length ? uiState.presetModels : DEFAULT_VERTEX_MODELS;
    const latest = pool.map((m) => ({
      ...m,
      ...(m.input ? { input: [...m.input] } : {}),
      ...(m.reasoningEfforts ? { reasoningEfforts: [...m.reasoningEfforts] } : {}),
      ...(m.imageConfig ? { imageConfig: { ...m.imageConfig } } : {}),
    }));
    updateDraft('models', latest);
    if (latest[0]?.id) {
      setTestModelId(latest[0].id);
    }
    setNoticeMsg(t('resetPresetsNotice', { count: latest.length }));
  };

  const handleAddCustomModel = () => {
    if (!draft) return;
    updateDraft('models', [
      ...draft.models,
      {
        id: 'gemini-3.8-flash',
        name: 'Custom Vertex Model',
        contextWindow: draft.defaultContextWindow,
        maxTokens: draft.defaultMaxTokens,
        input: ['text', 'image'],
        reasoning: true,
      },
    ]);
  };

  const updateModelAt = (idx: number, patch: Partial<VertexModelConfig>) => {
    if (!draft) return;
    const next = draft.models.map((m, i) => (i === idx ? { ...m, ...patch } : m));
    updateDraft('models', next);
  };

  const removeModelAt = (idx: number) => {
    if (!draft) return;
    updateDraft(
      'models',
      draft.models.filter((_, i) => i !== idx),
    );
  };

  if (loading || !draft || !uiState) {
    return (
      <div className="dvx-root">
        <div className="dvx-header">
          <div className="dvx-title-wrap">
            <h2 className="dvx-title">{t('pageTitle')}</h2>
            <p className="dvx-subtitle">{loading ? 'Loading…' : errorMsg || ''}</p>
          </div>
          {!loading && (
            <button type="button" className="dvx-btn" onClick={() => void loadState()}>
              {t('reloadBtn')}
            </button>
          )}
        </div>
        {errorMsg && <div className="dvx-banner error">{errorMsg}</div>}
      </div>
    );
  }

  const presetOptions = uiState.presetModels.length > 0 ? uiState.presetModels : DEFAULT_VERTEX_MODELS;
  const isCustomLocation = !VERTEX_REGIONS.includes(draft.location);
  const envSummaryParts = [
    uiState.detectedEnv.project ? `project=${uiState.detectedEnv.project}` : '',
    uiState.detectedEnv.adcPathDetected ? `adc=${uiState.detectedEnv.adcPathDetected}` : '',
    uiState.detectedEnv.serviceAccountFileDetected ? `saFile=${uiState.detectedEnv.serviceAccountFileDetected}` : '',
    uiState.detectedEnv.envProxyDetected ? `envProxy=${uiState.detectedEnv.envProxyDetected}` : '',
  ].filter(Boolean);

  return (
    <div className="dvx-root">
      {/* Header */}
      <div className="dvx-header">
        <div className="dvx-title-wrap">
          <div className="dvx-title-row">
            <h2 className="dvx-title">{t('pageTitle')}</h2>
            {uiState.activeRoute ? (
              <span className="dvx-pill ok">
                {t('routeActive')} · {uiState.activeRoute.provider} ({uiState.activeRoute.modelCount})
              </span>
            ) : (
              <span className="dvx-pill muted">{t('routeInactive')}</span>
            )}
          </div>
          <p className="dvx-subtitle">{t('pageSubtitle')}</p>
          {uiState.activeRoute && (
            <p className="dvx-hint dvx-code">{uiState.activeRoute.effectiveEndpoint}</p>
          )}
        </div>
        <button type="button" className="dvx-btn" onClick={() => void loadState()} disabled={saving || testing}>
          {t('reloadBtn')}
        </button>
      </div>

      {!uiState.writable && <div className="dvx-banner error">{t('readOnlyWarning')}</div>}
      {errorMsg && <div className="dvx-banner error">{errorMsg}</div>}
      {noticeMsg && <div className="dvx-banner ok">{noticeMsg}</div>}

      {/* Card 1: Routing & Agent Platform API */}
      <section className="dvx-card">
        <h3 className="dvx-card-title">{t('sectionRouting')}</h3>

        <div className="dvx-toggle-row">
          <div>
            <label className="dvx-check-label">
              <input
                type="checkbox"
                checked={draft.enabled}
                onChange={(e) => updateDraft('enabled', e.target.checked)}
              />
              <span>{t('enabledLabel')}</span>
            </label>
            <p className="dvx-hint">{t('enabledDesc')}</p>
          </div>
        </div>

        <div className="dvx-grid-2">
          <div className="dvx-field">
            <label className="dvx-label">{t('providerIdLabel')}</label>
            <input
              className="dvx-input"
              value={draft.providerId}
              onChange={(e) => updateDraft('providerId', e.target.value)}
              placeholder="vertexai"
            />
            <p className="dvx-hint">{t('providerIdHint')}</p>
          </div>

          <div className="dvx-field">
            <label className="dvx-label">{t('displayNameLabel')}</label>
            <input
              className="dvx-input"
              value={draft.displayName}
              onChange={(e) => updateDraft('displayName', e.target.value)}
            />
          </div>
        </div>

        <div className="dvx-field">
          <label className="dvx-label">{t('apiModeLabel')}</label>
          <select
            className="dvx-select"
            value={draft.apiMode}
            onChange={(e) => updateDraft('apiMode', e.target.value as VertexApiMode)}
          >
            <option value="auto">{t('apiModeAuto')}</option>
            <option value="interactions">{t('apiModeInteractions')}</option>
            <option value="generate-content">{t('apiModeGenerateContent')}</option>
            <option value="openapi">{t('apiModeOpenai')}</option>
          </select>
        </div>

        <div className="dvx-grid-2">
          <div className="dvx-field">
            <label className="dvx-label">{t('projectLabel')}</label>
            <input
              className="dvx-input"
              value={draft.project}
              onChange={(e) => updateDraft('project', e.target.value)}
              placeholder={uiState.credentials.serviceAccountProjectId || uiState.detectedEnv.project || t('projectPlaceholder')}
            />
          </div>

          <div className="dvx-field">
            <label className="dvx-label">{t('locationLabel')}</label>
            <div style={{ display: 'flex', gap: 6 }}>
              <select
                className="dvx-select"
                value={isCustomLocation ? '__custom__' : draft.location}
                onChange={(e) => {
                  if (e.target.value !== '__custom__') {
                    updateDraft('location', e.target.value);
                  }
                }}
              >
                {VERTEX_REGIONS.map((region) => (
                  <option key={region} value={region}>
                    {region}
                  </option>
                ))}
                {isCustomLocation && <option value="__custom__">{draft.location || 'custom'}</option>}
              </select>
              <input
                className="dvx-input"
                value={draft.location}
                onChange={(e) => updateDraft('location', e.target.value)}
                placeholder={t('locationCustomPlaceholder')}
              />
            </div>
          </div>
        </div>

        <div className="dvx-grid-2">
          <div className="dvx-field">
            <label className="dvx-label">{t('apiVersionLabel')}</label>
            <select
              className="dvx-select"
              value={draft.apiVersion}
              onChange={(e) => updateDraft('apiVersion', e.target.value as VertexApiVersion)}
            >
              <option value="v1beta1">v1beta1 (Agent Platform + Full Preview)</option>
              <option value="v1">v1 (GA Stable)</option>
            </select>
          </div>

          <div className="dvx-field">
            <label className="dvx-label">{t('reasoningEffortLabel')}</label>
            <select
              className="dvx-select"
              value={draft.reasoningEffort}
              onChange={(e) => updateDraft('reasoningEffort', e.target.value as VertexReasoningEffort)}
            >
              <option value="off">off</option>
              <option value="minimal">minimal</option>
              <option value="low">low</option>
              <option value="medium">medium</option>
              <option value="high">high</option>
              <option value="xhigh">xhigh</option>
              <option value="max">max</option>
            </select>
          </div>
        </div>

        <div className="dvx-field">
          <label className="dvx-label">{t('baseUrlLabel')}</label>
          <input
            className="dvx-input"
            value={draft.baseURL}
            onChange={(e) => updateDraft('baseURL', e.target.value)}
            placeholder={t('baseUrlPlaceholder')}
          />
        </div>

        <div className="dvx-grid-2">
          <div>
            <label className="dvx-check-label">
              <input
                type="checkbox"
                checked={draft.interactionsStore}
                onChange={(e) => updateDraft('interactionsStore', e.target.checked)}
              />
              <span>{t('interactionsStoreLabel')}</span>
            </label>
            <p className="dvx-hint">{t('interactionsStoreDesc')}</p>
          </div>
          <div>
            <label className="dvx-check-label">
              <input
                type="checkbox"
                checked={draft.interactionsThinkingSummaries}
                onChange={(e) => updateDraft('interactionsThinkingSummaries', e.target.checked)}
              />
              <span>{t('interactionsThinkingLabel')}</span>
            </label>
          </div>
        </div>
      </section>

      {/* Card 2: Authentication */}
      <section className="dvx-card">
        <h3 className="dvx-card-title">{t('sectionAuth')}</h3>

        {envSummaryParts.length > 0 && (
          <div className="dvx-banner info">
            <strong>{t('envDetectedPrefix')}</strong>
            <span className="dvx-code">{envSummaryParts.join(' · ')}</span>
          </div>
        )}

        <div className="dvx-field">
          <label className="dvx-label">{t('authModeLabel')}</label>
          <select
            className="dvx-select"
            value={draft.authMode}
            onChange={(e) => updateDraft('authMode', e.target.value as VertexAuthMode)}
          >
            <option value="auto">{t('authModeAuto')}</option>
            <option value="service-account">{t('authModeServiceAccount')}</option>
            <option value="adc">{t('authModeAdc')}</option>
            <option value="api-key">{t('authModeApiKey')}</option>
            <option value="access-token">{t('authModeAccessToken')}</option>
          </select>
        </div>

        {/* Service Account JSON */}
        {(draft.authMode === 'auto' || draft.authMode === 'service-account') && (
          <div className="dvx-field">
            <div className="dvx-label-row">
              <label className="dvx-label">
                {t('saJsonLabel')}
                {uiState.credentials.serviceAccountEmail
                  ? ` — ${uiState.credentials.serviceAccountEmail}`
                  : ''}
              </label>
              <div className="dvx-chip-row">
                <SecretStatusBadge
                  summary={uiState.credentials.serviceAccountJson}
                  willClear={draft.clearServiceAccountJson}
                  t={t}
                />
                <input
                  ref={saFileInputRef}
                  type="file"
                  accept=".json,application/json"
                  style={{ display: 'none' }}
                  onChange={(e) => void handleSaFileSelect(e.target.files?.[0])}
                />
                <button
                  type="button"
                  className="dvx-btn small"
                  onClick={() => saFileInputRef.current?.click()}
                >
                  {t('saUploadBtn')}
                </button>
                {uiState.credentials.serviceAccountJson.configured && (
                  <button
                    type="button"
                    className="dvx-btn small danger"
                    onClick={() =>
                      setDraft((prev) =>
                        prev
                          ? {
                              ...prev,
                              clearServiceAccountJson: !prev.clearServiceAccountJson,
                              newServiceAccountJson: '',
                            }
                          : prev,
                      )
                    }
                  >
                    {t('clearSecretBtn')}
                  </button>
                )}
              </div>
            </div>
            <textarea
              className="dvx-textarea"
              value={draft.newServiceAccountJson}
              onChange={(e) => {
                updateDraft('newServiceAccountJson', e.target.value);
                if (e.target.value.trim()) updateDraft('clearServiceAccountJson', false);
              }}
              placeholder={t('saJsonPlaceholder')}
            />

            <label className="dvx-label" style={{ marginTop: 6 }}>
              {t('saPathLabel')}
            </label>
            <input
              className="dvx-input"
              value={draft.serviceAccountPath}
              onChange={(e) => updateDraft('serviceAccountPath', e.target.value)}
              placeholder={uiState.detectedEnv.serviceAccountFileDetected || t('saPathPlaceholder')}
            />
          </div>
        )}

        {/* gcloud ADC */}
        {(draft.authMode === 'auto' || draft.authMode === 'adc') && (
          <div className="dvx-field">
            <label className="dvx-label">{t('adcPathLabel')}</label>
            <input
              className="dvx-input"
              value={draft.adcPath}
              onChange={(e) => updateDraft('adcPath', e.target.value)}
              placeholder={uiState.detectedEnv.adcPathDetected || t('adcPathPlaceholder')}
            />
          </div>
        )}

        {/* Express API Key */}
        {(draft.authMode === 'auto' || draft.authMode === 'api-key') && (
          <div className="dvx-field">
            <div className="dvx-label-row">
              <label className="dvx-label">{t('apiKeyLabel')}</label>
              <div className="dvx-chip-row">
                <SecretStatusBadge
                  summary={uiState.credentials.apiKey}
                  willClear={draft.clearApiKey}
                  t={t}
                />
                {uiState.credentials.apiKey.configured && (
                  <button
                    type="button"
                    className="dvx-btn small danger"
                    onClick={() =>
                      setDraft((prev) =>
                        prev
                          ? { ...prev, clearApiKey: !prev.clearApiKey, newApiKey: '' }
                          : prev,
                      )
                    }
                  >
                    {t('clearSecretBtn')}
                  </button>
                )}
              </div>
            </div>
            <input
              type="password"
              autoComplete="off"
              className="dvx-input"
              value={draft.newApiKey}
              onChange={(e) => {
                updateDraft('newApiKey', e.target.value);
                if (e.target.value.trim()) updateDraft('clearApiKey', false);
              }}
              placeholder={t('apiKeyPlaceholder')}
            />
          </div>
        )}

        {/* Direct OAuth2 Bearer Token */}
        {(draft.authMode === 'auto' || draft.authMode === 'access-token') && (
          <div className="dvx-field">
            <div className="dvx-label-row">
              <label className="dvx-label">{t('accessTokenLabel')}</label>
              <div className="dvx-chip-row">
                <SecretStatusBadge
                  summary={uiState.credentials.accessToken}
                  willClear={draft.clearAccessToken}
                  t={t}
                />
                {uiState.credentials.accessToken.configured && (
                  <button
                    type="button"
                    className="dvx-btn small danger"
                    onClick={() =>
                      setDraft((prev) =>
                        prev
                          ? { ...prev, clearAccessToken: !prev.clearAccessToken, newAccessToken: '' }
                          : prev,
                      )
                    }
                  >
                    {t('clearSecretBtn')}
                  </button>
                )}
              </div>
            </div>
            <input
              type="password"
              autoComplete="off"
              className="dvx-input"
              value={draft.newAccessToken}
              onChange={(e) => {
                updateDraft('newAccessToken', e.target.value);
                if (e.target.value.trim()) updateDraft('clearAccessToken', false);
              }}
              placeholder={t('accessTokenPlaceholder')}
            />
          </div>
        )}

        <button
          type="button"
          className="dvx-details-toggle"
          onClick={() => setShowEnvRefs((v) => !v)}
        >
          {showEnvRefs ? '▾ ' : '▸ '}
          {t('envVarsToggle')}
        </button>

        {showEnvRefs && (
          <div className="dvx-grid-2">
            <div className="dvx-field">
              <label className="dvx-label">{t('saJsonEnvLabel')}</label>
              <input
                className="dvx-input"
                value={draft.serviceAccountJsonEnv}
                onChange={(e) => updateDraft('serviceAccountJsonEnv', e.target.value)}
              />
            </div>
            <div className="dvx-field">
              <label className="dvx-label">{t('apiKeyEnvLabel')}</label>
              <input
                className="dvx-input"
                value={draft.apiKeyEnv}
                onChange={(e) => updateDraft('apiKeyEnv', e.target.value)}
              />
            </div>
            <div className="dvx-field">
              <label className="dvx-label">{t('accessTokenEnvLabel')}</label>
              <input
                className="dvx-input"
                value={draft.accessTokenEnv}
                onChange={(e) => updateDraft('accessTokenEnv', e.target.value)}
              />
            </div>
          </div>
        )}
      </section>

      {/* Card 3: Isolated Proxy */}
      <section className="dvx-card">
        <h3 className="dvx-card-title">{t('sectionProxy')}</h3>
        <p className="dvx-subtitle">{t('proxyCoverNote')}</p>

        <label className="dvx-check-label">
          <input
            type="checkbox"
            checked={draft.proxyEnabled}
            onChange={(e) => updateDraft('proxyEnabled', e.target.checked)}
          />
          <span>{t('proxyEnabledLabel')}</span>
        </label>

        <div className="dvx-field">
          <label className="dvx-label">{t('proxyUrlLabel')}</label>
          <input
            className="dvx-input"
            value={draft.proxyUrl}
            onChange={(e) => updateDraft('proxyUrl', e.target.value)}
            placeholder={t('proxyUrlPlaceholder')}
          />
          <p className="dvx-hint">{t('proxyUrlHint')}</p>
        </div>

        <div className="dvx-chip-row">
          <span className="dvx-hint">{t('proxyPresetsLabel')}</span>
          {PROXY_PRESETS.map((preset) => (
            <button
              key={preset}
              type="button"
              className="dvx-btn small"
              onClick={() => {
                updateDraft('proxyEnabled', true);
                updateDraft('proxyUrl', preset);
              }}
            >
              {preset}
            </button>
          ))}
        </div>

        <div className="dvx-field">
          <label className="dvx-label">{t('proxyNoProxyLabel')}</label>
          <input
            className="dvx-input"
            value={draft.proxyNoProxy}
            onChange={(e) => updateDraft('proxyNoProxy', e.target.value)}
            placeholder={t('proxyNoProxyPlaceholder')}
          />
        </div>

        <div className="dvx-grid-2">
          <label className="dvx-check-label">
            <input
              type="checkbox"
              checked={draft.proxyRejectUnauthorized}
              onChange={(e) => updateDraft('proxyRejectUnauthorized', e.target.checked)}
            />
            <span>{t('proxyRejectUnauthLabel')}</span>
          </label>
          <label className="dvx-check-label">
            <input
              type="checkbox"
              checked={draft.proxyFallbackToEnv}
              onChange={(e) => updateDraft('proxyFallbackToEnv', e.target.checked)}
            />
            <span>{t('proxyFallbackEnvLabel')}</span>
          </label>
        </div>
      </section>

      {/* Card 4: Models & Agents */}
      <section className="dvx-card">
        <div className="dvx-label-row">
          <div>
            <h3 className="dvx-card-title">{t('sectionModels')}</h3>
            <p className="dvx-subtitle">{t('modelsSubtitle')}</p>
          </div>
        </div>

        <div className="dvx-chip-row">
          <select
            className="dvx-select"
            style={{ maxWidth: 320 }}
            value={presetToAdd}
            onChange={(e) => setPresetToAdd(e.target.value)}
            aria-label={t('presetPickerLabel')}
          >
            {presetOptions.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name || m.id} ({m.id})
              </option>
            ))}
          </select>
          <button type="button" className="dvx-btn" onClick={handleAddPreset}>
            {t('addPresetBtn')}
          </button>
          <button type="button" className="dvx-btn" onClick={handleAddCustomModel}>
            {t('addCustomModelBtn')}
          </button>
          <button
            type="button"
            className="dvx-btn"
            onClick={() => void handleDiscover()}
            disabled={discovering}
          >
            {discovering ? t('discoveringBtn') : t('discoverModelsBtn')}
          </button>
          <button type="button" className="dvx-btn" onClick={handleResetToLatestPresets}>
            {t('resetPresetsBtn')}
          </button>
        </div>

        <div className="dvx-model-list">
          {draft.models.map((model, idx) => (
            <div key={`${idx}-${model.id}`} className="dvx-model-row">
              <div className="dvx-model-top">
                <div className="dvx-field">
                  <label className="dvx-label">{t('modelIdLabel')}</label>
                  <input
                    className="dvx-input dvx-code"
                    value={model.id}
                    onChange={(e) => updateModelAt(idx, { id: e.target.value })}
                  />
                </div>
                <div className="dvx-field">
                  <label className="dvx-label">{t('modelNameLabel')}</label>
                  <input
                    className="dvx-input"
                    value={model.name ?? ''}
                    onChange={(e) => updateModelAt(idx, { name: e.target.value })}
                  />
                </div>
                <div className="dvx-field">
                  <label className="dvx-label">{t('modelModeLabel')}</label>
                  <select
                    className="dvx-select"
                    value={model.apiMode ?? 'auto'}
                    onChange={(e) => updateModelAt(idx, { apiMode: e.target.value as VertexApiMode })}
                  >
                    <option value="auto">auto</option>
                    <option value="interactions">interactions</option>
                    <option value="generate-content">generate-content</option>
                    <option value="openapi">openapi</option>
                  </select>
                </div>
                <button
                  type="button"
                  className="dvx-btn small danger"
                  onClick={() => removeModelAt(idx)}
                >
                  {t('removeModelBtn')}
                </button>
              </div>

              <div className="dvx-model-meta">
                <label className="dvx-check-label">
                  <input
                    type="checkbox"
                    checked={Boolean(model.isAgent)}
                    onChange={(e) => updateModelAt(idx, { isAgent: e.target.checked })}
                  />
                  <span>{t('modelAgentLabel')}</span>
                </label>

                <label className="dvx-check-label">
                  <input
                    type="checkbox"
                    checked={isImageGenerationModel(model.id, model)}
                    onChange={(e) =>
                      updateModelAt(idx, {
                        isImageModel: e.target.checked,
                        input: ['text', 'image'],
                      })
                    }
                  />
                  <span>{t('modelImageLabel')}</span>
                </label>

                <label className="dvx-check-label">
                  <input
                    type="checkbox"
                    checked={model.reasoning !== false}
                    onChange={(e) => updateModelAt(idx, { reasoning: e.target.checked })}
                  />
                  <span>{t('modelReasoningLabel')}</span>
                </label>

                {isImageGenerationModel(model.id, model) && (
                  <>
                    <label className="dvx-check-label">
                      <span>{t('modelAspectRatioLabel')}</span>
                      <select
                        className="dvx-select"
                        style={{ width: 92 }}
                        value={model.imageConfig?.aspectRatio ?? 'auto'}
                        onChange={(e) =>
                          updateModelAt(idx, {
                            imageConfig: {
                              ...(model.imageConfig ?? {}),
                              aspectRatio: e.target.value,
                            },
                          })
                        }
                      >
                        {VERTEX_ASPECT_RATIOS.map((r) => (
                          <option key={r} value={r}>
                            {r}
                          </option>
                        ))}
                      </select>
                    </label>

                    <label className="dvx-check-label">
                      <span>{t('modelImageSizeLabel')}</span>
                      <select
                        className="dvx-select"
                        style={{ width: 84 }}
                        value={model.imageConfig?.imageSize ?? 'auto'}
                        onChange={(e) =>
                          updateModelAt(idx, {
                            imageConfig: {
                              ...(model.imageConfig ?? {}),
                              imageSize: e.target.value,
                            },
                          })
                        }
                      >
                        {VERTEX_IMAGE_SIZES.map((s) => (
                          <option key={s} value={s}>
                            {s}
                          </option>
                        ))}
                      </select>
                    </label>
                  </>
                )}

                <label className="dvx-check-label">
                  <span>{t('modelContextLabel')}</span>
                  <input
                    type="number"
                    className="dvx-input"
                    style={{ width: 105 }}
                    value={model.contextWindow ?? draft.defaultContextWindow}
                    onChange={(e) => updateModelAt(idx, { contextWindow: Number(e.target.value) || undefined })}
                  />
                </label>

                <label className="dvx-check-label">
                  <span>{t('modelMaxTokensLabel')}</span>
                  <input
                    type="number"
                    className="dvx-input"
                    style={{ width: 95 }}
                    value={model.maxTokens ?? draft.defaultMaxTokens}
                    onChange={(e) => updateModelAt(idx, { maxTokens: Number(e.target.value) || undefined })}
                  />
                </label>

                {model.reasoning !== false &&
                  !model.isAgent &&
                  (() => {
                    const defaultProfile = getDefaultModelThinkingProfile(model.id, model);
                    const activeEfforts: VertexReasoningEffort[] =
                      model.reasoningEfforts && model.reasoningEfforts.length > 0
                        ? model.reasoningEfforts
                        : (defaultProfile?.efforts ?? ['off', 'low', 'medium', 'high']);

                    const toggleEffort = (level: VertexReasoningEffort, checked: boolean) => {
                      const order: readonly VertexReasoningEffort[] = [...VERTEX_SELECTABLE_THINKING_LEVELS, 'max'];
                      const set = new Set<VertexReasoningEffort>(activeEfforts);
                      if (checked) {
                        set.add(level);
                      } else if (set.size > 1) {
                        set.delete(level);
                      } else {
                        return;
                      }
                      const nextEfforts = order.filter((e) => set.has(e));
                      let nextDefault = model.defaultReasoningEffort;
                      if (nextDefault && !nextEfforts.includes(nextDefault)) {
                        nextDefault =
                          defaultProfile?.defaultEffort && nextEfforts.includes(defaultProfile.defaultEffort)
                            ? defaultProfile.defaultEffort
                            : nextEfforts[nextEfforts.length - 1];
                      }
                      updateModelAt(idx, {
                        reasoningEfforts: nextEfforts,
                        ...(nextDefault !== undefined ? { defaultReasoningEffort: nextDefault } : {}),
                      });
                    };

                    return (
                      <>
                        <label className="dvx-check-label">
                          <span>{t('modelDefaultThinkingLabel')}</span>
                          <select
                            className="dvx-select"
                            style={{ width: 120 }}
                            value={model.defaultReasoningEffort ?? ''}
                            onChange={(e) =>
                              updateModelAt(idx, {
                                defaultReasoningEffort: e.target.value
                                  ? (e.target.value as VertexReasoningEffort)
                                  : undefined,
                              })
                            }
                          >
                            <option value="">{t('modelThinkingAuto')}</option>
                            {activeEfforts.map((effortOpt) => (
                              <option key={effortOpt} value={effortOpt}>
                                {effortOpt}
                              </option>
                            ))}
                          </select>
                        </label>

                        <div className="dvx-chip-row" style={{ width: '100%' }}>
                          <span className="dvx-hint">{t('modelThinkingLevelsLabel')}:</span>
                          {VERTEX_SELECTABLE_THINKING_LEVELS.map((levelOpt) => (
                            <label key={levelOpt} className="dvx-check-label">
                              <input
                                type="checkbox"
                                checked={activeEfforts.includes(levelOpt)}
                                onChange={(e) => toggleEffort(levelOpt, e.target.checked)}
                              />
                              <span className="dvx-code">{levelOpt}</span>
                            </label>
                          ))}
                        </div>
                      </>
                    );
                  })()}
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Card 5: Chat Image Generation & Built-in Skill */}
      <section className="dvx-card">
        <div className="dvx-label-row">
          <h3 className="dvx-card-title" style={{ marginBottom: 0 }}>
            {t('sectionChatImage')}
          </h3>
          <div className="dvx-chip-row">
            <span className="dvx-pill info dvx-code">{t('chatImageToolBadge')}</span>
            <span className="dvx-pill muted dvx-code">{t('chatImageSkillBadge')}</span>
          </div>
        </div>
        <p className="dvx-hint">{t('chatImageSubtitle')}</p>

        <div className="dvx-grid-2">
          <div>
            <label className="dvx-check-label">
              <input
                type="checkbox"
                checked={draft.chatImageEnabled}
                onChange={(e) => updateDraft('chatImageEnabled', e.target.checked)}
              />
              <span>{t('chatImageEnabledLabel')}</span>
            </label>
            <p className="dvx-hint">{t('chatImageEnabledDesc')}</p>
          </div>

          <div>
            <label className="dvx-check-label">
              <input
                type="checkbox"
                checked={draft.chatImageRegisterSkill}
                disabled={!draft.chatImageEnabled}
                onChange={(e) => updateDraft('chatImageRegisterSkill', e.target.checked)}
              />
              <span>{t('chatImageSkillLabel')}</span>
            </label>
            <p className="dvx-hint">{t('chatImageSkillDesc')}</p>
          </div>
        </div>

        <div className="dvx-grid-2">
          <div className="dvx-field">
            <label className="dvx-label">{t('chatImageModelLabel')}</label>
            <select
              className="dvx-select"
              value={draft.chatImageModelId}
              disabled={!draft.chatImageEnabled}
              onChange={(e) => updateDraft('chatImageModelId', e.target.value)}
            >
              {(() => {
                const seen = new Set<string>();
                const items: VertexModelConfig[] = [];
                for (const m of [...draft.models, ...DEFAULT_VERTEX_MODELS]) {
                  if (!isImageGenerationModel(m.id, m) || seen.has(m.id)) continue;
                  seen.add(m.id);
                  items.push(m);
                }
                if (draft.chatImageModelId && !seen.has(draft.chatImageModelId)) {
                  items.unshift({ id: draft.chatImageModelId, name: draft.chatImageModelId });
                }
                return items.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name ? `${m.name} (${m.id})` : m.id}
                  </option>
                ));
              })()}
            </select>
            <input
              className="dvx-input dvx-code"
              style={{ marginTop: 6 }}
              value={draft.chatImageModelId}
              disabled={!draft.chatImageEnabled}
              onChange={(e) => updateDraft('chatImageModelId', e.target.value)}
              placeholder={t('chatImageCustomModelPlaceholder') || DEFAULT_CHAT_IMAGE_MODEL}
            />
          </div>

          <div className="dvx-field">
            <label className="dvx-label">{t('chatImageReasoningLabel')}</label>
            <select
              className="dvx-select"
              value={draft.chatImageReasoningEffort}
              disabled={!draft.chatImageEnabled}
              onChange={(e) => updateDraft('chatImageReasoningEffort', e.target.value as VertexReasoningEffort)}
            >
              {(() => {
                const matchedModel =
                  draft.models.find((m) => m.id === draft.chatImageModelId) ??
                  DEFAULT_VERTEX_MODELS.find((m) => m.id === draft.chatImageModelId);
                const opts =
                  matchedModel?.reasoningEfforts && matchedModel.reasoningEfforts.length > 0
                    ? matchedModel.reasoningEfforts
                    : (getDefaultModelThinkingProfile(draft.chatImageModelId, matchedModel)?.efforts ?? [
                        'off',
                        'minimal',
                        'low',
                        'medium',
                        'high',
                      ]);
                const list = opts.includes(draft.chatImageReasoningEffort)
                  ? opts
                  : [...opts, draft.chatImageReasoningEffort];
                return list.map((effortOpt) => (
                  <option key={effortOpt} value={effortOpt}>
                    {effortOpt}
                  </option>
                ));
              })()}
            </select>
          </div>

          <div className="dvx-field">
            <label className="dvx-label">{t('chatImageAspectRatioLabel')}</label>
            <select
              className="dvx-select"
              value={draft.chatImageAspectRatio}
              disabled={!draft.chatImageEnabled}
              onChange={(e) => updateDraft('chatImageAspectRatio', e.target.value)}
            >
              {VERTEX_ASPECT_RATIOS.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </div>

          <div className="dvx-field">
            <label className="dvx-label">{t('chatImageSizeLabel')}</label>
            <select
              className="dvx-select"
              value={draft.chatImageSize}
              disabled={!draft.chatImageEnabled}
              onChange={(e) => updateDraft('chatImageSize', e.target.value)}
            >
              {VERTEX_IMAGE_SIZES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </div>
        </div>
      </section>

      {/* Card 5.5: Safety Settings (safetySettings) */}
      <section className="dvx-card">
        <h3 className="dvx-card-title">{t('sectionSafety')}</h3>
        <p className="dvx-subtitle">{t('safetySubtitle')}</p>

        <div className="dvx-chip-row">
          <span className="dvx-hint">{t('safetyPresetsLabel')}</span>
          {(
            [
              { threshold: 'DEFAULT', labelKey: 'safetyPresetDefault' },
              { threshold: 'BLOCK_ONLY_HIGH', labelKey: 'safetyPresetOnlyHigh' },
              { threshold: 'BLOCK_NONE', labelKey: 'safetyPresetBlockNone' },
              { threshold: 'OFF', labelKey: 'safetyPresetOff' },
            ] as const
          ).map((preset) => (
            <button
              key={preset.threshold}
              type="button"
              className="dvx-btn small"
              onClick={() => {
                setDraft((prev) =>
                  prev
                    ? {
                        ...prev,
                        safetyHarassment: preset.threshold,
                        safetyHateSpeech: preset.threshold,
                        safetySexuallyExplicit: preset.threshold,
                        safetyDangerousContent: preset.threshold,
                        safetyCivicIntegrity: preset.threshold,
                      }
                    : prev,
                );
                setNoticeMsg(null);
              }}
            >
              {t(preset.labelKey)}
            </button>
          ))}
        </div>

        <div className="dvx-grid-2">
          {(
            [
              { field: 'safetyHarassment', labelKey: 'safetyHarassmentLabel' },
              { field: 'safetyHateSpeech', labelKey: 'safetyHateSpeechLabel' },
              { field: 'safetySexuallyExplicit', labelKey: 'safetySexuallyExplicitLabel' },
              { field: 'safetyDangerousContent', labelKey: 'safetyDangerousContentLabel' },
              { field: 'safetyCivicIntegrity', labelKey: 'safetyCivicIntegrityLabel' },
            ] as const
          ).map((item) => {
            const thresholdLabelKey: Record<VertexSafetyThreshold, VertexLocaleKey> = {
              DEFAULT: 'safetyOptDefault',
              OFF: 'safetyOptOff',
              BLOCK_NONE: 'safetyOptBlockNone',
              BLOCK_ONLY_HIGH: 'safetyOptOnlyHigh',
              BLOCK_MEDIUM_AND_ABOVE: 'safetyOptMediumAndAbove',
              BLOCK_LOW_AND_ABOVE: 'safetyOptLowAndAbove',
            };
            return (
              <div key={item.field} className="dvx-field">
                <label className="dvx-label">{t(item.labelKey)}</label>
                <select
                  className="dvx-select"
                  value={draft[item.field]}
                  onChange={(e) => updateDraft(item.field, e.target.value as VertexSafetyThreshold)}
                >
                  {VERTEX_SAFETY_THRESHOLDS.map((th) => (
                    <option key={th} value={th}>
                      {t(thresholdLabelKey[th])}
                    </option>
                  ))}
                </select>
              </div>
            );
          })}
        </div>
      </section>

      {/* Card 6: Advanced Settings */}
      <section className="dvx-card">
        <button
          type="button"
          className="dvx-details-toggle"
          onClick={() => setShowAdvanced((v) => !v)}
        >
          {showAdvanced ? '▾ ' : '▸ '}
          {t('sectionAdvanced')}
        </button>

        {showAdvanced && (
          <>
            <div className="dvx-grid-2">
              <div className="dvx-field">
                <label className="dvx-label">{t('requestTimeoutLabel')}</label>
                <input
                  type="number"
                  className="dvx-input"
                  value={draft.requestTimeoutMs}
                  onChange={(e) => updateDraft('requestTimeoutMs', Number(e.target.value) || 300000)}
                />
              </div>
              <div className="dvx-field">
                <label className="dvx-label">{t('idleTimeoutLabel')}</label>
                <input
                  type="number"
                  className="dvx-input"
                  value={draft.streamIdleTimeoutMs}
                  onChange={(e) => updateDraft('streamIdleTimeoutMs', Number(e.target.value) || 90000)}
                />
              </div>
              <div className="dvx-field">
                <label className="dvx-label">{t('defaultContextLabel')}</label>
                <input
                  type="number"
                  className="dvx-input"
                  value={draft.defaultContextWindow}
                  onChange={(e) => updateDraft('defaultContextWindow', Number(e.target.value) || 1048576)}
                />
              </div>
              <div className="dvx-field">
                <label className="dvx-label">{t('defaultMaxTokensLabel')}</label>
                <input
                  type="number"
                  className="dvx-input"
                  value={draft.defaultMaxTokens}
                  onChange={(e) => updateDraft('defaultMaxTokens', Number(e.target.value) || 65536)}
                />
              </div>
              <div className="dvx-field">
                <label className="dvx-label">{t('retryModeLabel')}</label>
                <select
                  className="dvx-select"
                  value={draft.retryMode}
                  onChange={(e) => updateDraft('retryMode', e.target.value as 'normal' | 'always')}
                >
                  <option value="normal">{t('retryModeNormal')}</option>
                  <option value="always">{t('retryModeAlways')}</option>
                </select>
              </div>
              <div className="dvx-field">
                <label className="dvx-label">{t('retryMaxLabel')}</label>
                <input
                  type="number"
                  min={0}
                  max={8}
                  className="dvx-input"
                  value={draft.retryMaxRetries}
                  onChange={(e) => updateDraft('retryMaxRetries', Number(e.target.value) || 0)}
                />
              </div>
            </div>

            <div className="dvx-field">
              <label className="dvx-label">{t('customHeadersLabel')}</label>
              <textarea
                className="dvx-textarea"
                value={draft.headersText}
                onChange={(e) => updateDraft('headersText', e.target.value)}
                placeholder={'{\n  "X-Goog-User-Project": "my-project"\n}'}
              />
            </div>
          </>
        )}
      </section>

      {/* Diagnostics Result */}
      {diagResult && (
        <section className={`dvx-banner ${diagResult.ok ? 'ok' : 'error'}`}>
          <div className="dvx-title-row">
            <strong>
              {t('diagTitle')}: {diagResult.ok ? t('diagOk') : t('diagFail')}
            </strong>
            <span className="dvx-pill muted">
              {t('diagLatency')}: {diagResult.totalLatencyMs} ms
            </span>
          </div>
          {diagResult.error && <div style={{ marginTop: 6 }}>{diagResult.error}</div>}
          <div className="dvx-diag-list">
            {diagResult.authMethod && (
              <div className="dvx-diag-step">
                <strong>{t('diagAuthMethod')}:</strong>
                <span className="dvx-code">{diagResult.authMethod}</span>
              </div>
            )}
            {diagResult.apiMode && (
              <div className="dvx-diag-step">
                <strong>{t('diagApiMode')}:</strong>
                <span className="dvx-code">{diagResult.apiMode}</span>
              </div>
            )}
            {diagResult.endpoint && (
              <div className="dvx-diag-step">
                <strong>{t('diagEndpoint')}:</strong>
                <span className="dvx-code">{diagResult.endpoint}</span>
              </div>
            )}
            <div className="dvx-diag-step">
              <strong>{t('diagProxy')}:</strong>
              <span className="dvx-code">{diagResult.proxyUsed || t('diagDirect')}</span>
            </div>
            {diagResult.steps.map((step, i) => (
              <div key={i} className="dvx-diag-step">
                <span>{step.ok ? '✓' : '✗'}</span>
                <strong>{step.name}:</strong>
                <span className="dvx-code">
                  {step.detail}
                  {typeof step.latencyMs === 'number' ? ` (${step.latencyMs} ms)` : ''}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Sticky Footer Action Bar */}
      <div className="dvx-actions-bar">
        <div className="dvx-chip-row">
          <span className="dvx-hint">{t('testModelSelectLabel')}:</span>
          <select
            className="dvx-select"
            style={{ width: 220 }}
            value={testModelId}
            onChange={(e) => setTestModelId(e.target.value)}
          >
            {(draft.models.length > 0 ? draft.models : presetOptions).map((m) => (
              <option key={m.id} value={m.id}>
                {m.id}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="dvx-btn"
            onClick={() => void handleTest()}
            disabled={testing || saving}
          >
            {testing ? t('testingBtn') : t('testBtn')}
          </button>
        </div>

        <button
          type="button"
          className="dvx-btn primary"
          onClick={() => void handleSave()}
          disabled={saving || testing || !uiState.writable}
        >
          {saving ? t('savingBtn') : t('saveBtn')}
        </button>
      </div>
    </div>
  );
}
