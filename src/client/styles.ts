/**
 * Scoped CSS injected into document.head when the dsh-vertex client plugin mounts.
 * Uses DSH design tokens (--dsw-alias-*) with clean fallbacks for light and dark themes.
 */

export const STYLE_ELEMENT_ID = 'dsh-vertex-client-styles';

export const VERTEX_SCOPED_CSS = `
.dvx-root {
  display: flex;
  flex-direction: column;
  gap: 16px;
  color: var(--dsw-alias-label-primary, #e6edf3);
  font-size: 13px;
  line-height: 1.5;
  padding-bottom: 24px;
}

.dvx-compact-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.25));
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.08));
  margin-top: 8px;
}

.dvx-compact-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, #9da7b3);
}

.dvx-header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 16px;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.24));
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.06));
}

.dvx-title-wrap {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: 1 1 320px;
}

.dvx-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.dvx-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, inherit);
}

.dvx-subtitle {
  margin: 0;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, #9da7b3);
}

.dvx-card {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 16px;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.24));
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.06));
}

.dvx-card-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, inherit);
}

.dvx-grid-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

@media (max-width: 680px) {
  .dvx-grid-2 {
    grid-template-columns: 1fr;
  }
}

.dvx-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.dvx-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.dvx-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary, inherit);
}

.dvx-hint {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, #7d8590);
  margin: 0;
}

.dvx-input,
.dvx-select,
.dvx-textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.3));
  background: var(--dsw-alias-bg-layer-3, rgba(0, 0, 0, 0.16));
  color: var(--dsw-alias-label-primary, inherit);
  font-family: inherit;
  font-size: 12.5px;
  outline: none;
  transition: border-color 0.15s ease;
}

.dvx-input:focus,
.dvx-select:focus,
.dvx-textarea:focus {
  border-color: var(--dsw-alias-accent-primary, #4f8ff7);
}

.dvx-textarea {
  min-height: 76px;
  resize: vertical;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11.5px;
}

.dvx-toggle-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.dvx-check-label {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  cursor: pointer;
  font-size: 12.5px;
  user-select: none;
}

.dvx-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  border: 1px solid transparent;
}

.dvx-pill.ok {
  background: rgba(34, 197, 94, 0.14);
  color: #22c55e;
  border-color: rgba(34, 197, 94, 0.35);
}

.dvx-pill.warn {
  background: rgba(245, 158, 11, 0.14);
  color: #f59e0b;
  border-color: rgba(245, 158, 11, 0.35);
}

.dvx-pill.muted {
  background: rgba(148, 163, 184, 0.14);
  color: var(--dsw-alias-label-secondary, #9da7b3);
  border-color: rgba(148, 163, 184, 0.25);
}

.dvx-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.3));
  background: var(--dsw-alias-bg-layer-3, rgba(128, 128, 128, 0.12));
  color: var(--dsw-alias-label-primary, inherit);
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: opacity 0.15s ease, border-color 0.15s ease;
}

.dvx-btn:hover:not(:disabled) {
  border-color: var(--dsw-alias-accent-primary, #4f8ff7);
}

.dvx-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.dvx-btn.primary {
  background: var(--dsw-alias-accent-primary, #3b82f6);
  border-color: var(--dsw-alias-accent-primary, #3b82f6);
  color: #ffffff;
}

.dvx-btn.small {
  padding: 3px 8px;
  font-size: 11px;
  border-radius: 6px;
}

.dvx-btn.danger {
  color: var(--dsw-alias-state-error-primary, #ef4444);
}

.dvx-chip-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.dvx-banner {
  padding: 10px 12px;
  border-radius: 9px;
  font-size: 12px;
  border: 1px solid transparent;
}

.dvx-banner.ok {
  background: rgba(34, 197, 94, 0.12);
  border-color: rgba(34, 197, 94, 0.35);
  color: #22c55e;
}

.dvx-banner.error {
  background: rgba(239, 68, 68, 0.12);
  border-color: rgba(239, 68, 68, 0.35);
  color: var(--dsw-alias-state-error-primary, #ef4444);
}

.dvx-banner.info {
  background: rgba(59, 130, 246, 0.11);
  border-color: rgba(59, 130, 246, 0.3);
  color: var(--dsw-alias-label-primary, inherit);
}

.dvx-model-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.dvx-model-row {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border-radius: 9px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.22));
  background: var(--dsw-alias-bg-layer-3, rgba(0, 0, 0, 0.12));
}

.dvx-model-top {
  display: grid;
  grid-template-columns: 1.4fr 1.2fr 0.9fr auto;
  gap: 8px;
  align-items: end;
}

.dvx-model-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
}

@media (max-width: 720px) {
  .dvx-model-top {
    grid-template-columns: 1fr;
  }
}

.dvx-actions-bar {
  position: sticky;
  bottom: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.28));
  background: var(--dsw-alias-bg-layer-2, rgba(24, 24, 28, 0.94));
  backdrop-filter: blur(8px);
}

.dvx-diag-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 8px;
}

.dvx-diag-step {
  display: flex;
  align-items: baseline;
  gap: 8px;
  font-size: 12px;
}

.dvx-code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11.5px;
  word-break: break-all;
}

.dvx-details-toggle {
  background: none;
  border: none;
  padding: 0;
  color: var(--dsw-alias-accent-primary, #4f8ff7);
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;
  align-self: flex-start;
}

.dvx-main-page {
  width: 100%;
  height: 100%;
  overflow-y: auto;
  box-sizing: border-box;
  padding: 20px 28px 36px;
  background: var(--dsw-alias-bg-base, transparent);
  color: var(--dsw-alias-label-primary, #e6edf3);
}

.dvx-main-inner {
  max-width: 960px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.dvx-seg {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border-radius: 9px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.28));
  background: var(--dsw-alias-bg-layer-3, rgba(0, 0, 0, 0.14));
  gap: 2px;
}

.dvx-seg-btn {
  padding: 4px 10px;
  border-radius: 7px;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #9da7b3);
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}

.dvx-seg-btn.active {
  background: var(--dsw-alias-accent-primary, #3b82f6);
  color: #ffffff;
}

.dvx-kpi-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
}

@media (max-width: 820px) {
  .dvx-kpi-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

.dvx-kpi-card {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.22));
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.06));
}

.dvx-kpi-label {
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary, #9da7b3);
}

.dvx-kpi-value {
  font-size: 20px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary, inherit);
}

.dvx-kpi-sub {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, #7d8590);
  font-variant-numeric: tabular-nums;
}

.dvx-table-wrap {
  width: 100%;
  overflow-x: auto;
}

.dvx-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.dvx-table th,
.dvx-table td {
  padding: 7px 9px;
  text-align: left;
  border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.18));
  white-space: nowrap;
}

.dvx-table th {
  font-size: 11px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary, #9da7b3);
}

.dvx-table td.num,
.dvx-table th.num {
  text-align: right;
}

.dvx-pill.err {
  background: rgba(239, 68, 68, 0.14);
  color: var(--dsw-alias-state-error-primary, #ef4444);
  border-color: rgba(239, 68, 68, 0.35);
}

.dvx-pill.info {
  background: rgba(59, 130, 246, 0.14);
  color: #60a5fa;
  border-color: rgba(59, 130, 246, 0.35);
}

.dvx-chart-wrap {
  width: 100%;
  overflow-x: auto;
}

.dvx-chart-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, #9da7b3);
}

.dvx-legend-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 2px;
  margin-right: 5px;
}

/* Image Studio & Gallery */
.dvx-studio-grid {
  display: grid;
  grid-template-columns: minmax(300px, 1fr) minmax(320px, 1.1fr);
  gap: 16px;
  align-items: start;
}

@media (max-width: 920px) {
  .dvx-studio-grid {
    grid-template-columns: 1fr;
  }
}

.dvx-ref-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 6px;
}

.dvx-ref-thumb {
  position: relative;
  width: 64px;
  height: 64px;
  border-radius: 8px;
  overflow: hidden;
  border: 1px solid var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.14));
  background: var(--dsw-alias-bg-secondary, rgba(255, 255, 255, 0.04));
}

.dvx-ref-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.dvx-ref-remove {
  position: absolute;
  top: 2px;
  right: 2px;
  width: 18px;
  height: 18px;
  border-radius: 999px;
  border: none;
  background: rgba(0, 0, 0, 0.72);
  color: #fff;
  font-size: 12px;
  line-height: 18px;
  text-align: center;
  cursor: pointer;
  padding: 0;
}

.dvx-preview-box {
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.09));
  background: rgba(0, 0, 0, 0.22);
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.dvx-preview-img {
  width: 100%;
  max-height: 460px;
  object-fit: contain;
  border-radius: 8px;
  background: rgba(0, 0, 0, 0.25);
  display: block;
}

.dvx-preview-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.dvx-gallery-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
  gap: 12px;
}

.dvx-gallery-card {
  border: 1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.09));
  border-radius: 10px;
  background: var(--dsw-alias-bg-secondary, rgba(255, 255, 255, 0.025));
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.dvx-gallery-thumb {
  width: 100%;
  aspect-ratio: 1 / 1;
  object-fit: cover;
  background: rgba(0, 0, 0, 0.28);
  cursor: pointer;
  display: block;
}

.dvx-gallery-body {
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex: 1;
}

.dvx-gallery-prompt {
  font-size: 12px;
  line-height: 1.4;
  color: var(--dsw-alias-label-primary, #eceef2);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}

.dvx-gallery-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, #9da7b3);
}
`;
