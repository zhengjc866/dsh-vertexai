/**
 * Interactive Vertex AI Image Studio & Local Gallery panel.
 * Supports text-to-image generation, multi-image reference editing (up to 14 images),
 * resolution (1K/2K/4K) & aspect ratio controls, cost/latency display, and persistent history.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_VERTEX_MODELS,
  getDefaultModelThinkingProfile,
  isImageGenerationModel,
  VERTEX_ASPECT_RATIOS,
  VERTEX_IMAGE_SIZES,
  type VertexGeneratedImageRecord,
  type VertexGenerateImageResponse,
  type VertexModelConfig,
  type VertexReasoningEffort,
} from '../shared.js';
import {
  deleteVertexImagesApi,
  fetchVertexState,
  generateVertexImagesApi,
  listVertexImages,
  readVertexImageItem,
} from './api.js';
import { translate, type UiLang, type VertexLocaleKey } from './locales.js';

export interface VertexImagesViewProps {
  lang: UiLang;
}

interface ReferenceImageDraft {
  id: string;
  name: string;
  mediaType: string;
  dataUrl: string;
}

const MAX_REFS = 14;
const FALLBACK_IMAGE_EFFORTS: readonly VertexReasoningEffort[] = ['off', 'minimal', 'medium', 'high'];

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error(`Failed to read ${file.name}`));
      }
    };
    reader.onerror = () => reject(reader.error || new Error(`Failed to read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

function triggerDownload(dataUrl: string, fileName: string): void {
  const anchor = document.createElement('a');
  anchor.href = dataUrl;
  anchor.download = fileName || 'vertex-image.png';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
}

export function VertexImagesView({ lang }: VertexImagesViewProps) {
  const t = useCallback(
    (key: VertexLocaleKey, params?: Record<string, unknown>) => translate(lang, key, params),
    [lang],
  );

  const [models, setModels] = useState<VertexModelConfig[]>(() =>
    DEFAULT_VERTEX_MODELS.filter((m) => isImageGenerationModel(m.id, m)),
  );
  const [modelId, setModelId] = useState<string>('gemini-nano-banana-2.1');
  const [aspectRatio, setAspectRatio] = useState<string>('1:1');
  const [imageSize, setImageSize] = useState<string>('1K');
  const [reasoningEffort, setReasoningEffort] = useState<VertexReasoningEffort>('medium');
  const [prompt, setPrompt] = useState<string>('');
  const [refs, setRefs] = useState<ReferenceImageDraft[]>([]);

  const [generating, setGenerating] = useState(false);
  const [loadingGallery, setLoadingGallery] = useState(true);
  const [gallery, setGallery] = useState<VertexGeneratedImageRecord[]>([]);
  const [displayDir, setDisplayDir] = useState<string>('');
  const [activeResult, setActiveResult] = useState<VertexGenerateImageResponse | null>(null);
  const [selectedRecord, setSelectedRecord] = useState<VertexGeneratedImageRecord | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [clearConfirm, setClearConfirm] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const imageModelChoices = useMemo(() => {
    const map = new Map<string, VertexModelConfig>();
    for (const m of models) {
      if (isImageGenerationModel(m.id, m)) {
        map.set(m.id, m);
      }
    }
    if (map.size === 0) {
      for (const preset of DEFAULT_VERTEX_MODELS) {
        if (isImageGenerationModel(preset.id, preset)) {
          map.set(preset.id, preset);
        }
      }
    }
    if (modelId && !map.has(modelId)) {
      map.set(modelId, { id: modelId, name: modelId });
    }
    return [...map.values()];
  }, [models, modelId]);

  const imageThinkingOptions = useMemo(() => {
    const activeCfg = imageModelChoices.find((m) => m.id === modelId);
    const efforts =
      activeCfg?.reasoningEfforts && activeCfg.reasoningEfforts.length > 0
        ? activeCfg.reasoningEfforts
        : (getDefaultModelThinkingProfile(modelId, activeCfg)?.efforts ?? FALLBACK_IMAGE_EFFORTS);
    return efforts.includes(reasoningEffort) ? efforts : [...efforts, reasoningEffort];
  }, [imageModelChoices, modelId, reasoningEffort]);

  const loadInitial = useCallback(async () => {
    setLoadingGallery(true);
    try {
      const [uiState, imgList] = await Promise.all([
        fetchVertexState().catch(() => null),
        listVertexImages({ includeDataUrls: true, limit: 36 }),
      ]);
      if (uiState) {
        const configuredImageModels = uiState.config.models.filter((m) => isImageGenerationModel(m.id, m));
        if (configuredImageModels.length > 0) {
          setModels(configuredImageModels);
        }
        const preferredId = uiState.config.chatImage?.modelId;
        if (preferredId) {
          setModelId(preferredId);
        } else if (configuredImageModels[0]) {
          setModelId((prev) =>
            configuredImageModels.some((m) => m.id === prev) ? prev : configuredImageModels[0].id,
          );
        }
        if (uiState.config.chatImage?.aspectRatio) {
          setAspectRatio(uiState.config.chatImage.aspectRatio);
        } else if (configuredImageModels[0]?.imageConfig?.aspectRatio) {
          setAspectRatio(configuredImageModels[0].imageConfig.aspectRatio);
        }
        if (uiState.config.chatImage?.imageSize) {
          setImageSize(uiState.config.chatImage.imageSize);
        } else if (configuredImageModels[0]?.imageConfig?.imageSize) {
          setImageSize(configuredImageModels[0].imageConfig.imageSize);
        }
        if (uiState.config.chatImage?.reasoningEffort) {
          setReasoningEffort(uiState.config.chatImage.reasoningEffort);
        }
      }
      setDisplayDir(imgList.displayDir);
      setGallery(imgList.images);
      if (imgList.images[0] && !selectedRecord) {
        setSelectedRecord(imgList.images[0]);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingGallery(false);
    }
  }, [selectedRecord]);

  useEffect(() => {
    void loadInitial();
    // Load once on mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleModelChange = (nextId: string) => {
    setModelId(nextId);
    const cfg = imageModelChoices.find((m) => m.id === nextId);
    if (cfg?.imageConfig?.aspectRatio) setAspectRatio(cfg.imageConfig.aspectRatio);
    if (cfg?.imageConfig?.imageSize) setImageSize(cfg.imageConfig.imageSize);
    const profile = getDefaultModelThinkingProfile(nextId, cfg);
    const nextEfforts =
      cfg?.reasoningEfforts && cfg.reasoningEfforts.length > 0
        ? cfg.reasoningEfforts
        : (profile?.efforts ?? FALLBACK_IMAGE_EFFORTS);
    const nextDefault =
      cfg?.defaultReasoningEffort && nextEfforts.includes(cfg.defaultReasoningEffort)
        ? cfg.defaultReasoningEffort
        : profile?.defaultEffort && nextEfforts.includes(profile.defaultEffort)
          ? profile.defaultEffort
          : nextEfforts[0];
    if (nextDefault) {
      setReasoningEffort(nextDefault);
    }
  };

  const handleAddFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setErrorMsg(null);
    const remaining = MAX_REFS - refs.length;
    if (remaining <= 0) {
      setErrorMsg(t('imagesMaxRefsError'));
      return;
    }
    const picked = Array.from(files).slice(0, remaining);
    try {
      const added: ReferenceImageDraft[] = [];
      for (const f of picked) {
        const dataUrl = await readFileAsDataUrl(f);
        added.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          name: f.name,
          mediaType: f.type || 'image/png',
          dataUrl,
        });
      }
      setRefs((prev) => [...prev, ...added].slice(0, MAX_REFS));
      if (files.length > remaining) {
        setErrorMsg(t('imagesMaxRefsError'));
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleUseRecordAsReference = async (rec: VertexGeneratedImageRecord) => {
    setErrorMsg(null);
    if (refs.length >= MAX_REFS) {
      setErrorMsg(t('imagesMaxRefsError'));
      return;
    }
    try {
      const dataUrl = rec.dataUrl ?? (await readVertexImageItem(rec.id)).dataUrl;
      if (!dataUrl) return;
      setRefs((prev) => [
        ...prev,
        {
          id: `gal-${rec.id}-${Date.now()}`,
          name: rec.fileName,
          mediaType: rec.mediaType,
          dataUrl,
        },
      ]);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCopyPath = async (rec: VertexGeneratedImageRecord) => {
    try {
      await navigator.clipboard.writeText(rec.filePath);
      setCopiedId(rec.id);
      setTimeout(() => setCopiedId((prev) => (prev === rec.id ? null : prev)), 2000);
    } catch {
      // Ignore clipboard failures
    }
  };

  const handleGenerate = async () => {
    const cleanPrompt = prompt.trim();
    if (!cleanPrompt || generating) return;
    setGenerating(true);
    setErrorMsg(null);
    try {
      const res = await generateVertexImagesApi({
        modelId,
        prompt: cleanPrompt,
        aspectRatio,
        imageSize,
        reasoningEffort,
        ...(refs.length > 0
          ? {
              referenceImages: refs.map((r) => ({
                name: r.name,
                mediaType: r.mediaType,
                dataUrl: r.dataUrl,
              })),
            }
          : {}),
      });
      setActiveResult(res);
      if (!res.ok) {
        setErrorMsg(res.error || 'Image generation failed');
        return;
      }
      if (res.images.length > 0) {
        setSelectedRecord(res.images[0]);
        setGallery((prev) => {
          const existingIds = new Set(res.images.map((i) => i.id));
          return [...res.images, ...prev.filter((p) => !existingIds.has(p.id))].slice(0, 48);
        });
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setGenerating(false);
    }
  };

  const handleDeleteOne = async (id: string) => {
    try {
      await deleteVertexImagesApi({ id });
      setGallery((prev) => prev.filter((item) => item.id !== id));
      if (selectedRecord?.id === id) {
        setSelectedRecord(null);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleClearGallery = async () => {
    try {
      await deleteVertexImagesApi({ clearAll: true });
      setGallery([]);
      setSelectedRecord(null);
      setActiveResult(null);
      setClearConfirm(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const previewRecord = activeResult?.images?.[0] ?? selectedRecord;

  return (
    <div className="dvx-root">
      <div className="dvx-header">
        <div className="dvx-title-wrap">
          <div className="dvx-title-row">
            <h2 className="dvx-title">{t('imagesPageTitle')}</h2>
            {displayDir && (
              <span className="dvx-pill muted dvx-code" title={displayDir}>
                {t('imagesStoragePath')}: {displayDir}
              </span>
            )}
          </div>
          <p className="dvx-subtitle">{t('imagesPageSubtitle')}</p>
        </div>
        <div className="dvx-actions-bar">
          <button
            type="button"
            className="dvx-btn small"
            onClick={() => void loadInitial()}
            disabled={loadingGallery || generating}
          >
            {t('usageRefreshBtn')}
          </button>
        </div>
      </div>

      {errorMsg && <div className="dvx-banner error">{errorMsg}</div>}

      <div className="dvx-studio-grid">
        {/* Left: Composer Card */}
        <section className="dvx-card">
          <div className="dvx-card-title">{t('imagesPromptLabel')}</div>

          <div className="dvx-grid-2">
            <div className="dvx-field">
              <label className="dvx-label">{t('imagesModelLabel')}</label>
              <select
                className="dvx-select"
                value={modelId}
                onChange={(e) => handleModelChange(e.target.value)}
              >
                {imageModelChoices.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name ? `${m.name} (${m.id})` : m.id}
                  </option>
                ))}
              </select>
            </div>

            <div className="dvx-field">
              <label className="dvx-label">{t('imagesReasoningLabel')}</label>
              <select
                className="dvx-select"
                value={reasoningEffort}
                onChange={(e) => setReasoningEffort(e.target.value as VertexReasoningEffort)}
              >
                {imageThinkingOptions.map((eVal) => (
                  <option key={eVal} value={eVal}>
                    {eVal}
                  </option>
                ))}
              </select>
            </div>

            <div className="dvx-field">
              <label className="dvx-label">{t('imagesAspectRatioLabel')}</label>
              <select
                className="dvx-select"
                value={aspectRatio}
                onChange={(e) => setAspectRatio(e.target.value)}
              >
                {VERTEX_ASPECT_RATIOS.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </div>

            <div className="dvx-field">
              <label className="dvx-label">{t('imagesSizeLabel')}</label>
              <select
                className="dvx-select"
                value={imageSize}
                onChange={(e) => setImageSize(e.target.value)}
              >
                {VERTEX_IMAGE_SIZES.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="dvx-field">
            <div className="dvx-label-row">
              <label className="dvx-label">{t('imagesRefsLabel')}</label>
              <div className="dvx-chip-row">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  multiple
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    void handleAddFiles(e.target.files);
                    e.target.value = '';
                  }}
                />
                <button
                  type="button"
                  className="dvx-btn small"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={refs.length >= MAX_REFS}
                >
                  {t('imagesRefsAddBtn')} ({refs.length}/{MAX_REFS})
                </button>
                {refs.length > 0 && (
                  <button
                    type="button"
                    className="dvx-btn small danger"
                    onClick={() => setRefs([])}
                  >
                    {t('imagesRefsClearBtn')}
                  </button>
                )}
              </div>
            </div>

            {refs.length > 0 && (
              <div className="dvx-ref-strip">
                {refs.map((ref) => (
                  <div key={ref.id} className="dvx-ref-thumb" title={ref.name}>
                    <img src={ref.dataUrl} alt={ref.name} />
                    <button
                      type="button"
                      className="dvx-ref-remove"
                      onClick={() => setRefs((prev) => prev.filter((r) => r.id !== ref.id))}
                      aria-label="Remove reference"
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="dvx-field">
            <textarea
              className="dvx-textarea"
              rows={5}
              value={prompt}
              placeholder={t('imagesPromptPlaceholder')}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void handleGenerate();
                }
              }}
            />
          </div>

          <div className="dvx-actions-bar">
            <button
              type="button"
              className="dvx-btn primary"
              onClick={() => void handleGenerate()}
              disabled={generating || !prompt.trim()}
            >
              {generating ? t('imagesGeneratingBtn') : t('imagesGenerateBtn')}
            </button>
          </div>
        </section>

        {/* Right: Active Result Preview Card */}
        <section className="dvx-card">
          <div className="dvx-card-title">{t('imagesPreviewTitle')}</div>

          {!previewRecord ? (
            <div className="dvx-hint">{t('imagesPreviewEmpty')}</div>
          ) : (
            <div className="dvx-preview-box">
              {previewRecord.dataUrl && (
                <img
                  className="dvx-preview-img"
                  src={previewRecord.dataUrl}
                  alt={previewRecord.prompt || previewRecord.fileName}
                />
              )}

              <div className="dvx-chip-row">
                <span className="dvx-pill info dvx-code">{previewRecord.model}</span>
                {previewRecord.aspectRatio && <span className="dvx-pill muted">{previewRecord.aspectRatio}</span>}
                {previewRecord.imageSize && <span className="dvx-pill muted">{previewRecord.imageSize}</span>}
                {activeResult?.latencyMs !== undefined && activeResult.images.some((i) => i.id === previewRecord.id) && (
                  <span className="dvx-pill muted">
                    {t('imagesLatencyLabel')}: {(activeResult.latencyMs / 1000).toFixed(2)}s
                  </span>
                )}
                {activeResult?.usage && activeResult.images.some((i) => i.id === previewRecord.id) && (
                  <>
                    <span className="dvx-pill muted">
                      {t('imagesUsageLabel')}: {activeResult.usage.inputTokens}↑ / {activeResult.usage.outputTokens}↓
                      {activeResult.usage.imageOutputTokens
                        ? ` (${activeResult.usage.imageOutputTokens} img)`
                        : ''}
                    </span>
                    {activeResult.usage.estimatedCostUsd !== undefined && (
                      <span className="dvx-pill ok">
                        {t('imagesCostLabel')}: ${activeResult.usage.estimatedCostUsd.toFixed(4)}
                      </span>
                    )}
                  </>
                )}
              </div>

              {previewRecord.prompt && (
                <div className="dvx-hint" style={{ color: 'var(--dsw-alias-label-primary, #eceef2)' }}>
                  {previewRecord.prompt}
                </div>
              )}

              <div className="dvx-preview-actions">
                <button
                  type="button"
                  className="dvx-btn small primary"
                  onClick={() => void handleUseRecordAsReference(previewRecord)}
                >
                  {t('imagesUseAsRefBtn')}
                </button>
                {previewRecord.dataUrl && (
                  <button
                    type="button"
                    className="dvx-btn small"
                    onClick={() => triggerDownload(previewRecord.dataUrl!, previewRecord.fileName)}
                  >
                    {t('imagesDownloadBtn')}
                  </button>
                )}
                <button
                  type="button"
                  className="dvx-btn small"
                  onClick={() => void handleCopyPath(previewRecord)}
                >
                  {copiedId === previewRecord.id ? t('imagesCopiedPathBtn') : t('imagesCopyPathBtn')}
                </button>
              </div>

              {(activeResult?.text || activeResult?.thoughts) &&
                activeResult.images.some((i) => i.id === previewRecord.id) && (
                  <div className="dvx-banner info" style={{ flexDirection: 'column', gap: 4 }}>
                    <strong>{t('imagesThoughtsTitle')}</strong>
                    {activeResult.text && <div>{activeResult.text}</div>}
                    {activeResult.thoughts && (
                      <div style={{ opacity: 0.85, fontSize: 12 }}>{activeResult.thoughts}</div>
                    )}
                  </div>
                )}
            </div>
          )}
        </section>
      </div>

      {/* Bottom: Saved Gallery */}
      <section className="dvx-card">
        <div className="dvx-label-row">
          <div className="dvx-card-title" style={{ margin: 0 }}>
            {t('imagesGalleryTitle')} ({gallery.length})
          </div>
          {gallery.length > 0 && (
            <div className="dvx-chip-row">
              {clearConfirm ? (
                <>
                  <button
                    type="button"
                    className="dvx-btn small danger"
                    onClick={() => void handleClearGallery()}
                  >
                    {t('imagesClearGalleryConfirm')}
                  </button>
                  <button
                    type="button"
                    className="dvx-btn small"
                    onClick={() => setClearConfirm(false)}
                  >
                    {t('imagesCancelBtn')}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="dvx-btn small danger"
                  onClick={() => setClearConfirm(true)}
                >
                  {t('imagesClearGalleryBtn')}
                </button>
              )}
            </div>
          )}
        </div>

        {gallery.length === 0 ? (
          <div className="dvx-hint">{t('imagesGalleryEmpty')}</div>
        ) : (
          <div className="dvx-gallery-grid">
            {gallery.map((rec) => (
              <div key={rec.id} className="dvx-gallery-card">
                {rec.dataUrl && (
                  <img
                    className="dvx-gallery-thumb"
                    src={rec.dataUrl}
                    alt={rec.prompt || rec.fileName}
                    onClick={() => {
                      setActiveResult(null);
                      setSelectedRecord(rec);
                    }}
                  />
                )}
                <div className="dvx-gallery-body">
                  <div className="dvx-gallery-prompt" title={rec.prompt}>
                    {rec.prompt || rec.fileName}
                  </div>
                  <div className="dvx-gallery-meta">
                    <span className="dvx-code">{rec.model}</span>
                    {rec.aspectRatio && <span>· {rec.aspectRatio}</span>}
                    {rec.imageSize && <span>· {rec.imageSize}</span>}
                  </div>
                  <div className="dvx-chip-row">
                    <button
                      type="button"
                      className="dvx-btn small"
                      onClick={() => void handleUseRecordAsReference(rec)}
                    >
                      {t('imagesUseAsRefBtn')}
                    </button>
                    {rec.dataUrl && (
                      <button
                        type="button"
                        className="dvx-btn small"
                        onClick={() => triggerDownload(rec.dataUrl!, rec.fileName)}
                      >
                        {t('imagesDownloadBtn')}
                      </button>
                    )}
                    <button
                      type="button"
                      className="dvx-btn small danger"
                      onClick={() => void handleDeleteOne(rec.id)}
                    >
                      {t('imagesDeleteBtn')}
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
