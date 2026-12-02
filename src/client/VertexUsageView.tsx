/**
 * Usage Statistics page for dsh-vertex, rendered as a native left-sidebar main panel.
 */

import { useCallback, useEffect, useState } from 'react';
import type {
  VertexUsageDailyPoint,
  VertexUsageRange,
  VertexUsageSummaryResponse,
} from '../shared.js';
import {
  clearVertexUsage,
  exportVertexUsage,
  fetchVertexUsage,
} from './api.js';
import { translate, type UiLang, type VertexLocaleKey } from './locales.js';

export interface VertexUsageViewProps {
  lang: UiLang;
}

function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  return n.toLocaleString();
}

function formatUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.00';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

function formatTimestamp(ms: number): string {
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return String(ms);
  }
}

function DailyUsageChart({
  daily,
  t,
}: {
  daily: VertexUsageDailyPoint[];
  t: (k: VertexLocaleKey, params?: Record<string, unknown>) => string;
}) {
  if (daily.length === 0) return null;

  const maxTokens = Math.max(
    1,
    ...daily.map((d) => d.inputTokens + d.outputTokens + d.reasoningTokens + d.cacheReadTokens),
  );
  const svgHeight = 148;
  const barAreaH = 112;
  const barGap = 10;
  const barWidth = Math.max(20, Math.min(46, Math.floor(640 / Math.max(1, daily.length)) - barGap));
  const svgWidth = Math.max(320, daily.length * (barWidth + barGap) + 24);

  return (
    <section className="dvx-card">
      <div className="dvx-label-row" style={{ flexWrap: 'wrap' }}>
        <h3 className="dvx-card-title">{t('usageChartTitle')}</h3>
        <div className="dvx-chart-legend">
          <span>
            <i className="dvx-legend-dot" style={{ background: '#3b82f6' }} />
            {t('usageChartLegendInput')}
          </span>
          <span>
            <i className="dvx-legend-dot" style={{ background: '#10b981' }} />
            {t('usageChartLegendOutput')}
          </span>
          <span>
            <i className="dvx-legend-dot" style={{ background: '#a855f7' }} />
            {t('usageChartLegendThinking')}
          </span>
          <span>
            <i className="dvx-legend-dot" style={{ background: '#f59e0b' }} />
            {t('usageChartLegendCache')}
          </span>
        </div>
      </div>

      <div className="dvx-chart-wrap">
        <svg width={svgWidth} height={svgHeight} viewBox={`0 0 ${svgWidth} ${svgHeight}`} role="img" aria-label={t('usageChartTitle')}>
          <line x1={8} y1={barAreaH + 8} x2={svgWidth - 8} y2={barAreaH + 8} stroke="rgba(128,128,128,0.3)" strokeWidth={1} />
          {daily.map((d, idx) => {
            const sum = d.inputTokens + d.outputTokens + d.reasoningTokens + d.cacheReadTokens;
            const totalH = sum > 0 ? Math.max(4, Math.round((sum / maxTokens) * barAreaH)) : 2;
            const x = 12 + idx * (barWidth + barGap);
            const segs = [
              { val: d.inputTokens, color: '#3b82f6' },
              { val: d.cacheReadTokens, color: '#f59e0b' },
              { val: d.reasoningTokens, color: '#a855f7' },
              { val: d.outputTokens, color: '#10b981' },
            ];
            let curY = barAreaH + 8;
            const tooltip = `${d.day}\nReqs: ${d.requests}\nIn: ${d.inputTokens.toLocaleString()}\nCache: ${d.cacheReadTokens.toLocaleString()}\nThinking: ${d.reasoningTokens.toLocaleString()}\nOut: ${d.outputTokens.toLocaleString()}\nCost: ${formatUsd(d.estimatedCostUsd)}`;

            return (
              <g key={d.day}>
                <title>{tooltip}</title>
                {sum === 0 ? (
                  <rect x={x} y={curY - 2} width={barWidth} height={2} rx={1} fill="rgba(128,128,128,0.4)" />
                ) : (
                  segs.map((seg, sIdx) => {
                    if (seg.val <= 0) return null;
                    const h = Math.max(1, Math.round((seg.val / sum) * totalH));
                    curY -= h;
                    return (
                      <rect
                        key={sIdx}
                        x={x}
                        y={curY}
                        width={barWidth}
                        height={h}
                        rx={1.5}
                        fill={seg.color}
                      />
                    );
                  })
                )}
                <text
                  x={x + barWidth / 2}
                  y={barAreaH + 24}
                  textAnchor="middle"
                  fontSize={10}
                  fill="currentColor"
                  opacity={0.72}
                >
                  {d.day.slice(5)}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </section>
  );
}

export function VertexUsageView({ lang }: VertexUsageViewProps) {
  const t = useCallback(
    (key: VertexLocaleKey, params?: Record<string, unknown>) => translate(lang, key, params),
    [lang],
  );

  const [range, setRange] = useState<VertexUsageRange>('7d');
  const [includeProbes, setIncludeProbes] = useState(true);
  const [summary, setSummary] = useState<VertexUsageSummaryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadUsage = useCallback(
    async (targetRange = range, targetProbes = includeProbes) => {
      setLoading(true);
      setErrorMsg(null);
      try {
        const res = await fetchVertexUsage(targetRange, targetProbes);
        setSummary(res);
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [range, includeProbes],
  );

  useEffect(() => {
    void loadUsage(range, includeProbes);
  }, [range, includeProbes, loadUsage]);

  const handleClear = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const next = await clearVertexUsage(range, includeProbes);
      setSummary(next);
      setConfirmClear(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleExport = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const data = await exportVertexUsage();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `dsh-vertex-usage-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      URL.revokeObjectURL(url);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const totals = summary?.totals;
  const successRate =
    totals && totals.requests > 0
      ? `${((totals.okRequests / totals.requests) * 100).toFixed(1)}%`
      : '—';

  const rangeOptions: Array<{ id: VertexUsageRange; labelKey: VertexLocaleKey }> = [
    { id: 'today', labelKey: 'usageRangeToday' },
    { id: '7d', labelKey: 'usageRange7d' },
    { id: '30d', labelKey: 'usageRange30d' },
    { id: 'all', labelKey: 'usageRangeAll' },
  ];

  return (
    <div className="dvx-root">
      {/* Header & Controls */}
      <div className="dvx-header">
        <div className="dvx-title-wrap">
          <div className="dvx-title-row">
            <h2 className="dvx-title">{t('usagePageTitle')}</h2>
            {summary && (
              <span className="dvx-pill muted">
                {t('usageTotalRecords')}: {summary.totalStoredRecords}
              </span>
            )}
          </div>
          <p className="dvx-subtitle">{t('usagePageSubtitle')}</p>
          {summary?.ledgerPathDisplay && (
            <p className="dvx-hint dvx-code">
              {t('usageLedgerPath')}: {summary.ledgerPathDisplay}
            </p>
          )}
        </div>

        <div className="dvx-chip-row">
          <div className="dvx-seg" role="tablist">
            {rangeOptions.map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={`dvx-seg-btn${range === opt.id ? ' active' : ''}`}
                onClick={() => setRange(opt.id)}
              >
                {t(opt.labelKey)}
              </button>
            ))}
          </div>

          <button
            type="button"
            className="dvx-btn"
            onClick={() => void loadUsage()}
            disabled={loading || busy}
          >
            {t('usageRefreshBtn')}
          </button>

          <button
            type="button"
            className="dvx-btn"
            onClick={() => void handleExport()}
            disabled={busy || !summary || summary.totalStoredRecords === 0}
          >
            {t('usageExportBtn')}
          </button>

          {!confirmClear ? (
            <button
              type="button"
              className="dvx-btn danger"
              onClick={() => setConfirmClear(true)}
              disabled={busy || !summary || summary.totalStoredRecords === 0}
            >
              {t('usageClearBtn')}
            </button>
          ) : (
            <>
              <button
                type="button"
                className="dvx-btn danger"
                onClick={() => void handleClear()}
                disabled={busy}
              >
                {t('usageClearConfirmBtn')}
              </button>
              <button
                type="button"
                className="dvx-btn"
                onClick={() => setConfirmClear(false)}
                disabled={busy}
              >
                {t('usageClearCancelBtn')}
              </button>
            </>
          )}
        </div>
      </div>

      <label className="dvx-check-label">
        <input
          type="checkbox"
          checked={includeProbes}
          onChange={(e) => setIncludeProbes(e.target.checked)}
        />
        <span>{t('usageIncludeProbes')}</span>
      </label>

      {errorMsg && <div className="dvx-banner error">{errorMsg}</div>}

      {/* KPI Grid */}
      {totals && (
        <div className="dvx-kpi-grid">
          <div className="dvx-kpi-card">
            <span className="dvx-kpi-label">{t('usageKpiRequests')}</span>
            <span className="dvx-kpi-value">{totals.requests.toLocaleString()}</span>
            <span className="dvx-kpi-sub">
              {t('usageKpiSuccessRate')}: {successRate} ({totals.okRequests} / {totals.failedRequests})
            </span>
          </div>

          <div className="dvx-kpi-card">
            <span className="dvx-kpi-label">{t('usageKpiTotalTokens')}</span>
            <span className="dvx-kpi-value">{formatTokens(totals.totalTokens)}</span>
            <span className="dvx-kpi-sub">
              {t('usageKpiInputOutput')}: {formatTokens(totals.inputTokens)} / {formatTokens(totals.outputTokens)}
            </span>
          </div>

          <div className="dvx-kpi-card">
            <span className="dvx-kpi-label">{t('usageKpiEstimatedCost')}</span>
            <span className="dvx-kpi-value">{formatUsd(totals.estimatedCostUsd)}</span>
            <span className="dvx-kpi-sub">
              {t('usageKpiReasoningCache')}: {formatTokens(totals.reasoningTokens)} / {formatTokens(totals.cacheReadTokens)}
            </span>
          </div>

          <div className="dvx-kpi-card">
            <span className="dvx-kpi-label">{t('usageKpiLatency')}</span>
            <span className="dvx-kpi-value">{totals.requests > 0 ? `${totals.avgLatencyMs} ms` : '—'}</span>
            <span className="dvx-kpi-sub">
              {t('usageKpiTtft')}: {typeof totals.avgTtftMs === 'number' ? `${totals.avgTtftMs} ms` : '—'}
            </span>
          </div>
        </div>
      )}

      {!loading && summary && totals && totals.requests === 0 && (
        <section className="dvx-card">
          <h3 className="dvx-card-title">{t('usageEmptyTitle')}</h3>
          <p className="dvx-subtitle">{t('usageEmptyDesc')}</p>
        </section>
      )}

      {/* Daily Trend SVG Chart */}
      {summary && summary.daily.length > 0 && <DailyUsageChart daily={summary.daily} t={t} />}

      {/* Model Breakdown */}
      {summary && summary.byModel.length > 0 && (
        <section className="dvx-card">
          <h3 className="dvx-card-title">{t('usageByModelTitle')}</h3>
          <div className="dvx-table-wrap">
            <table className="dvx-table">
              <thead>
                <tr>
                  <th>{t('usageColModel')}</th>
                  <th className="num">{t('usageColRequests')}</th>
                  <th className="num">{t('usageColOkErr')}</th>
                  <th className="num">{t('usageColInput')}</th>
                  <th className="num">{t('usageColOutput')}</th>
                  <th className="num">{t('usageColThinking')}</th>
                  <th className="num">{t('usageColCache')}</th>
                  <th className="num">{t('usageColLatency')}</th>
                  <th className="num">{t('usageColCost')}</th>
                </tr>
              </thead>
              <tbody>
                {summary.byModel.map((row) => (
                  <tr key={row.model}>
                    <td className="dvx-code">{row.model}</td>
                    <td className="num">{row.requests}</td>
                    <td className="num">
                      {row.okRequests} / {row.failedRequests}
                    </td>
                    <td className="num">{formatTokens(row.inputTokens)}</td>
                    <td className="num">{formatTokens(row.outputTokens)}</td>
                    <td className="num">{formatTokens(row.reasoningTokens)}</td>
                    <td className="num">{formatTokens(row.cacheReadTokens)}</td>
                    <td className="num">{row.avgLatencyMs} ms</td>
                    <td className="num">{formatUsd(row.estimatedCostUsd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Protocol & Proxy Breakdowns */}
      {summary && (summary.byApiMode.length > 0 || summary.byProxy.length > 0) && (
        <div className="dvx-grid-2">
          <section className="dvx-card">
            <h3 className="dvx-card-title">{t('usageByProtocolTitle')}</h3>
            <div className="dvx-table-wrap">
              <table className="dvx-table">
                <thead>
                  <tr>
                    <th>{t('usageColProtocol')}</th>
                    <th className="num">{t('usageColRequests')}</th>
                    <th className="num">{t('usageColTokens')}</th>
                    <th className="num">{t('usageColLatency')}</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.byApiMode.map((row) => (
                    <tr key={row.apiMode}>
                      <td className="dvx-code">{row.apiMode}</td>
                      <td className="num">{row.requests}</td>
                      <td className="num">{formatTokens(row.totalTokens)}</td>
                      <td className="num">{row.avgLatencyMs} ms</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="dvx-card">
            <h3 className="dvx-card-title">{t('usageByProxyTitle')}</h3>
            <div className="dvx-table-wrap">
              <table className="dvx-table">
                <thead>
                  <tr>
                    <th>{t('usageColProxy')}</th>
                    <th className="num">{t('usageColRequests')}</th>
                    <th className="num">{t('usageColOkErr')}</th>
                    <th className="num">{t('usageColLatency')}</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.byProxy.map((row) => (
                    <tr key={row.proxyUsed}>
                      <td className="dvx-code">{row.proxyUsed}</td>
                      <td className="num">{row.requests}</td>
                      <td className="num">
                        {row.okRequests} / {row.failedRequests}
                      </td>
                      <td className="num">{row.avgLatencyMs} ms</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}

      {/* Recent Activity Log */}
      {summary && summary.recent.length > 0 && (
        <section className="dvx-card">
          <h3 className="dvx-card-title">{t('usageRecentTitle')}</h3>
          <div className="dvx-table-wrap">
            <table className="dvx-table">
              <thead>
                <tr>
                  <th>{t('usageColTime')}</th>
                  <th>{t('usageColStatus')}</th>
                  <th>{t('usageColModel')}</th>
                  <th>{t('usageColProtocol')}</th>
                  <th>{t('usageColProxy')}</th>
                  <th className="num">{t('usageColTokens')}</th>
                  <th className="num">{t('usageColLatency')}</th>
                  <th className="num">{t('usageColCost')}</th>
                </tr>
              </thead>
              <tbody>
                {summary.recent.map((item) => (
                  <tr key={item.id} title={item.errorMessage || undefined}>
                    <td>{formatTimestamp(item.timestampMs)}</td>
                    <td>
                      <span className={`dvx-pill ${item.ok ? 'ok' : 'err'}`}>
                        {item.ok ? t('usageStatusOk') : item.errorCode || t('usageStatusErr')}
                      </span>
                      {item.isProbe && (
                        <span className="dvx-pill info" style={{ marginLeft: 4 }}>
                          {t('usageBadgeProbe')}
                        </span>
                      )}
                    </td>
                    <td className="dvx-code">{item.model}</td>
                    <td className="dvx-code">{item.apiMode}</td>
                    <td className="dvx-code">{item.proxyUsed}</td>
                    <td className="num">{formatTokens(item.totalTokens)}</td>
                    <td className="num">{item.latencyMs} ms</td>
                    <td className="num">{formatUsd(item.estimatedCostUsd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="dvx-hint">{summary.pricingNote}</p>
        </section>
      )}
    </div>
  );
}
