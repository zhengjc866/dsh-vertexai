/**
 * Durable per-plugin usage & telemetry ledger for Vertex AI / Agent Platform requests.
 * Persists safely via `@deepseek-ai/dsh-atomic-write` under `$DSH_HOME/storages/dsh-vertex/usage-ledger.json`.
 *
 * @module dsh-vertex/usage
 */

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write';
import { dshHomeDisplay, resolveDshHome } from '@deepseek-ai/dsh-home-paths';
import {
  estimateVertexCostUsd,
  type VertexApiMode,
  type VertexUsageAggregateBucket,
  type VertexUsageDailyPoint,
  type VertexUsageRange,
  type VertexUsageRecord,
  type VertexUsageSummaryResponse,
} from './shared.js';

const MAX_DETAILED_RECORDS = 1000;
const RECENT_LIST_LIMIT = 60;

interface ArchivedUsageBucket {
  day: string;
  model: string;
  apiMode: Exclude<VertexApiMode, 'auto'>;
  authMethod: string;
  proxyUsed: string;
  isProbe: boolean;
  requests: number;
  okRequests: number;
  failedRequests: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  latencySumMs: number;
  ttftSumMs: number;
  ttftCount: number;
}

interface UsageLedgerDocument {
  version: 1;
  archived: ArchivedUsageBucket[];
  records: VertexUsageRecord[];
}

export interface RecordVertexUsageInput {
  timestampMs?: number;
  provider: string;
  model: string;
  apiMode: Exclude<VertexApiMode, 'auto'>;
  authMethod: string;
  location: string;
  proxyUsed: string;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  imageOutputTokens?: number;
  cacheReadTokens?: number;
  totalTokens?: number;
  latencyMs: number;
  ttftMs?: number;
  ok: boolean;
  errorCode?: string;
  errorMessage?: string;
  isProbe?: boolean;
}

export function localDayKey(timestampMs: number): string {
  const d = new Date(timestampMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function emptyAccumulator() {
  return {
    requests: 0,
    okRequests: 0,
    failedRequests: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
    latencySumMs: 0,
    ttftSumMs: 0,
    ttftCount: 0,
  };
}

type Accumulator = ReturnType<typeof emptyAccumulator>;

function finalizeBucket(acc: Accumulator): VertexUsageAggregateBucket {
  const avgLatencyMs = acc.requests > 0 ? Math.round(acc.latencySumMs / acc.requests) : 0;
  const avgTtftMs = acc.ttftCount > 0 ? Math.round(acc.ttftSumMs / acc.ttftCount) : undefined;
  return {
    requests: acc.requests,
    okRequests: acc.okRequests,
    failedRequests: acc.failedRequests,
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    reasoningTokens: acc.reasoningTokens,
    cacheReadTokens: acc.cacheReadTokens,
    totalTokens: acc.totalTokens,
    estimatedCostUsd: Math.round(acc.estimatedCostUsd * 1_000_000) / 1_000_000,
    avgLatencyMs,
    ...(avgTtftMs !== undefined ? { avgTtftMs } : {}),
  };
}

function archiveKey(r: Pick<VertexUsageRecord, 'day' | 'model' | 'apiMode' | 'authMethod' | 'proxyUsed' | 'isProbe'>): string {
  return JSON.stringify([r.day, r.model, r.apiMode, r.authMethod, r.proxyUsed, Boolean(r.isProbe)]);
}

function addArchiveBucket(list: ArchivedUsageBucket[], record: VertexUsageRecord): void {
  const targetKey = archiveKey(record);
  let bucket = list.find(
    (b) =>
      b.day === record.day &&
      b.model === record.model &&
      b.apiMode === record.apiMode &&
      b.authMethod === record.authMethod &&
      b.proxyUsed === record.proxyUsed &&
      Boolean(b.isProbe) === Boolean(record.isProbe),
  );
  if (!bucket) {
    bucket = {
      day: record.day,
      model: record.model,
      apiMode: record.apiMode,
      authMethod: record.authMethod,
      proxyUsed: record.proxyUsed,
      isProbe: Boolean(record.isProbe),
      ...emptyAccumulator(),
    };
    list.push(bucket);
  }
  bucket.requests += 1;
  if (record.ok) bucket.okRequests += 1;
  else bucket.failedRequests += 1;
  bucket.inputTokens += record.inputTokens;
  bucket.outputTokens += record.outputTokens;
  bucket.reasoningTokens += record.reasoningTokens;
  bucket.cacheReadTokens += record.cacheReadTokens;
  bucket.totalTokens += record.totalTokens;
  bucket.estimatedCostUsd += record.estimatedCostUsd;
  bucket.latencySumMs += record.latencyMs;
  if (typeof record.ttftMs === 'number') {
    bucket.ttftSumMs += record.ttftMs;
    bucket.ttftCount += 1;
  }
  void targetKey;
}

function cutoffDayForRange(range: VertexUsageRange, nowMs: number): string | undefined {
  if (range === 'all') return undefined;
  const daysBack = range === 'today' ? 0 : range === '7d' ? 6 : 29;
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - daysBack);
  return localDayKey(d.getTime());
}

function resolveEffectiveUsageCost(item: {
  model: string;
  apiMode: Exclude<VertexApiMode, 'auto'>;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
}): number {
  if (item.estimatedCostUsd > 0) return item.estimatedCostUsd;
  if (
    item.inputTokens <= 0 &&
    item.outputTokens <= 0 &&
    item.reasoningTokens <= 0 &&
    item.cacheReadTokens <= 0
  ) {
    return 0;
  }
  const excludedThought =
    item.apiMode === 'interactions' &&
    item.reasoningTokens > 0 &&
    (item.outputTokens < item.reasoningTokens ||
      (item.totalTokens > 0 &&
        Math.abs(
          item.totalTokens -
            (item.inputTokens + item.cacheReadTokens + item.outputTokens + item.reasoningTokens),
        ) <= 2));
  const billedOut = excludedThought ? item.outputTokens + item.reasoningTokens : item.outputTokens;
  return estimateVertexCostUsd(item.model, {
    inputTokens: item.inputTokens,
    outputTokens: billedOut,
    reasoningTokens: item.reasoningTokens,
    cacheReadTokens: item.cacheReadTokens,
  });
}

export class VertexUsageLedger {
  readonly filePath: string;
  readonly displayPath: string;
  private writeQueue: Promise<unknown> = Promise.resolve();
  private cachedDoc?: UsageLedgerDocument;
  private cachedMtimeMs?: number;
  private cachedSize?: number;

  constructor(options?: { filePath?: string; dshHome?: string }) {
    if (options?.filePath) {
      this.filePath = options.filePath;
      this.displayPath = options.filePath;
    } else {
      const home = resolveDshHome(options?.dshHome);
      this.filePath = join(home, 'storages', 'dsh-vertex', 'usage-ledger.json');
      this.displayPath = `${dshHomeDisplay(home)}/storages/dsh-vertex/usage-ledger.json`;
    }
  }

  private async readDoc(): Promise<UsageLedgerDocument> {
    if (!existsSync(this.filePath)) {
      this.cachedDoc = undefined;
      this.cachedMtimeMs = undefined;
      this.cachedSize = undefined;
      return { version: 1, archived: [], records: [] };
    }
    try {
      const st = await stat(this.filePath);
      if (this.cachedDoc && st.mtimeMs === this.cachedMtimeMs && st.size === this.cachedSize) {
        return structuredClone(this.cachedDoc);
      }
      const raw = await readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<UsageLedgerDocument>;
      const doc: UsageLedgerDocument = {
        version: 1,
        archived: Array.isArray(parsed.archived) ? parsed.archived : [],
        records: Array.isArray(parsed.records) ? parsed.records : [],
      };
      this.cachedDoc = structuredClone(doc);
      this.cachedMtimeMs = st.mtimeMs;
      this.cachedSize = st.size;
      return doc;
    } catch {
      return { version: 1, archived: [], records: [] };
    }
  }

  private async writeDoc(doc: UsageLedgerDocument): Promise<void> {
    await writeFileAtomic(this.filePath, JSON.stringify(doc, null, 2), {
      mode: 0o600,
      dirMode: 0o700,
    });
    this.cachedDoc = structuredClone(doc);
    try {
      const st = await stat(this.filePath);
      this.cachedMtimeMs = st.mtimeMs;
      this.cachedSize = st.size;
    } catch {
      this.cachedMtimeMs = undefined;
      this.cachedSize = undefined;
    }
  }

  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(op, op);
    this.writeQueue = next.catch(() => {});
    return next;
  }

  async record(input: RecordVertexUsageInput): Promise<VertexUsageRecord> {
    const ts = input.timestampMs ?? Date.now();
    const inputTokens = Math.max(0, Math.round(input.inputTokens ?? 0));
    const outputTokens = Math.max(0, Math.round(input.outputTokens ?? 0));
    const reasoningTokens = Math.max(0, Math.round(input.reasoningTokens ?? 0));
    const cacheReadTokens = Math.max(0, Math.round(input.cacheReadTokens ?? 0));
    const totalTokens = Math.max(
      0,
      Math.round(input.totalTokens ?? inputTokens + outputTokens + cacheReadTokens),
    );
    const imageOutputTokens = Math.max(0, Math.round(input.imageOutputTokens ?? 0));
    const estimatedCostUsd = estimateVertexCostUsd(input.model, {
      inputTokens,
      outputTokens,
      reasoningTokens,
      ...(imageOutputTokens > 0 ? { imageOutputTokens } : {}),
      cacheReadTokens,
    });

    const entry: VertexUsageRecord = {
      id: randomUUID(),
      timestampMs: ts,
      day: localDayKey(ts),
      provider: input.provider,
      model: input.model,
      apiMode: input.apiMode,
      authMethod: input.authMethod,
      location: input.location,
      proxyUsed: input.proxyUsed || 'direct',
      inputTokens,
      outputTokens,
      reasoningTokens,
      cacheReadTokens,
      totalTokens,
      estimatedCostUsd,
      latencyMs: Math.max(0, Math.round(input.latencyMs)),
      ...(typeof input.ttftMs === 'number' ? { ttftMs: Math.max(0, Math.round(input.ttftMs)) } : {}),
      ok: input.ok,
      ...(input.errorCode ? { errorCode: input.errorCode } : {}),
      ...(input.errorMessage ? { errorMessage: input.errorMessage.slice(0, 240) } : {}),
      ...(input.isProbe ? { isProbe: true } : {}),
    };

    return this.enqueue(async () => {
      const doc = await this.readDoc();
      doc.records.push(entry);
      while (doc.records.length > MAX_DETAILED_RECORDS) {
        const oldest = doc.records.shift();
        if (oldest) addArchiveBucket(doc.archived, oldest);
      }
      await this.writeDoc(doc);
      return entry;
    });
  }

  async clear(): Promise<void> {
    return this.enqueue(async () => {
      await this.writeDoc({ version: 1, archived: [], records: [] });
      this.cachedDoc = undefined;
      this.cachedMtimeMs = undefined;
      this.cachedSize = undefined;
    });
  }

  async exportRecords(): Promise<VertexUsageRecord[]> {
    const doc = await this.readDoc();
    return [...doc.records].sort((a, b) => b.timestampMs - a.timestampMs);
  }

  async summarize(
    range: VertexUsageRange = '7d',
    options?: { includeProbes?: boolean; nowMs?: number },
  ): Promise<VertexUsageSummaryResponse> {
    const nowMs = options?.nowMs ?? Date.now();
    const includeProbes = options?.includeProbes ?? true;
    const cutoffDay = cutoffDayForRange(range, nowMs);
    const doc = await this.readDoc();

    const totals = emptyAccumulator();
    const modelMap = new Map<string, Accumulator>();
    const modeMap = new Map<string, Accumulator>();
    const authMap = new Map<string, Accumulator>();
    const proxyMap = new Map<string, Accumulator>();
    const dailyMap = new Map<string, VertexUsageDailyPoint>();

    const getOrInit = (map: Map<string, Accumulator>, key: string): Accumulator => {
      let hit = map.get(key);
      if (!hit) {
        hit = emptyAccumulator();
        map.set(key, hit);
      }
      return hit;
    };

    const mergeInto = (
      acc: Accumulator,
      item: {
        requests: number;
        okRequests: number;
        failedRequests: number;
        inputTokens: number;
        outputTokens: number;
        reasoningTokens: number;
        cacheReadTokens: number;
        totalTokens: number;
        estimatedCostUsd: number;
        latencySumMs: number;
        ttftSumMs: number;
        ttftCount: number;
      },
    ) => {
      acc.requests += item.requests;
      acc.okRequests += item.okRequests;
      acc.failedRequests += item.failedRequests;
      acc.inputTokens += item.inputTokens;
      acc.outputTokens += item.outputTokens;
      acc.reasoningTokens += item.reasoningTokens;
      acc.cacheReadTokens += item.cacheReadTokens;
      acc.totalTokens += item.totalTokens;
      acc.estimatedCostUsd += item.estimatedCostUsd;
      acc.latencySumMs += item.latencySumMs;
      acc.ttftSumMs += item.ttftSumMs;
      acc.ttftCount += item.ttftCount;
    };

    const ingestItem = (item: ArchivedUsageBucket) => {
      if (!includeProbes && item.isProbe) return;
      if (cutoffDay && item.day < cutoffDay) return;

      mergeInto(totals, item);
      mergeInto(getOrInit(modelMap, item.model), item);
      mergeInto(getOrInit(modeMap, item.apiMode), item);
      mergeInto(getOrInit(authMap, item.authMethod), item);
      mergeInto(getOrInit(proxyMap, item.proxyUsed), item);

      let dp = dailyMap.get(item.day);
      if (!dp) {
        dp = {
          day: item.day,
          requests: 0,
          okRequests: 0,
          inputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          totalTokens: 0,
          estimatedCostUsd: 0,
        };
        dailyMap.set(item.day, dp);
      }
      dp.requests += item.requests;
      dp.okRequests += item.okRequests;
      dp.inputTokens += item.inputTokens;
      dp.outputTokens += item.outputTokens;
      dp.reasoningTokens += item.reasoningTokens;
      dp.cacheReadTokens += item.cacheReadTokens;
      dp.totalTokens += item.totalTokens;
      dp.estimatedCostUsd += item.estimatedCostUsd;
    };

    for (const arch of doc.archived) {
      const effectiveCost = resolveEffectiveUsageCost(arch);
      ingestItem(effectiveCost !== arch.estimatedCostUsd ? { ...arch, estimatedCostUsd: effectiveCost } : arch);
    }

    const filteredRecent: VertexUsageRecord[] = [];
    for (const rec of doc.records) {
      const effectiveCost = resolveEffectiveUsageCost(rec);
      ingestItem({
        day: rec.day,
        model: rec.model,
        apiMode: rec.apiMode,
        authMethod: rec.authMethod,
        proxyUsed: rec.proxyUsed,
        isProbe: Boolean(rec.isProbe),
        requests: 1,
        okRequests: rec.ok ? 1 : 0,
        failedRequests: rec.ok ? 0 : 1,
        inputTokens: rec.inputTokens,
        outputTokens: rec.outputTokens,
        reasoningTokens: rec.reasoningTokens,
        cacheReadTokens: rec.cacheReadTokens,
        totalTokens: rec.totalTokens,
        estimatedCostUsd: effectiveCost,
        latencySumMs: rec.latencyMs,
        ttftSumMs: typeof rec.ttftMs === 'number' ? rec.ttftMs : 0,
        ttftCount: typeof rec.ttftMs === 'number' ? 1 : 0,
      });
      if ((includeProbes || !rec.isProbe) && (!cutoffDay || rec.day >= cutoffDay)) {
        filteredRecent.push(
          effectiveCost !== rec.estimatedCostUsd ? { ...rec, estimatedCostUsd: effectiveCost } : rec,
        );
      }
    }

    filteredRecent.sort((a, b) => b.timestampMs - a.timestampMs);

    const byModel = [...modelMap.entries()]
      .map(([model, acc]) => ({ model, ...finalizeBucket(acc) }))
      .sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests);

    const byApiMode = [...modeMap.entries()]
      .map(([apiMode, acc]) => ({ apiMode, ...finalizeBucket(acc) }))
      .sort((a, b) => b.requests - a.requests);

    const byAuthMethod = [...authMap.entries()]
      .map(([authMethod, acc]) => ({ authMethod, ...finalizeBucket(acc) }))
      .sort((a, b) => b.requests - a.requests);

    const byProxy = [...proxyMap.entries()]
      .map(([proxyUsed, acc]) => ({ proxyUsed, ...finalizeBucket(acc) }))
      .sort((a, b) => b.requests - a.requests);

    const daily = [...dailyMap.values()]
      .sort((a, b) => a.day.localeCompare(b.day))
      .map((d) => ({
        ...d,
        estimatedCostUsd: Math.round(d.estimatedCostUsd * 1_000_000) / 1_000_000,
      }));

    const totalArchivedRequests = doc.archived.reduce((sum, a) => sum + a.requests, 0);

    return {
      range,
      includeProbes,
      ledgerPathDisplay: this.displayPath,
      totals: finalizeBucket(totals),
      byModel,
      byApiMode,
      byAuthMethod,
      byProxy,
      daily,
      recent: filteredRecent.slice(0, RECENT_LIST_LIMIT),
      totalStoredRecords: doc.records.length + totalArchivedRequests,
      pricingNote: 'Estimated USD from Vertex AI public reference list prices (tokens only; grounding/media surcharges excluded).',
    };
  }
}
