/**
 * Client-side HTTP API helpers targeting fenced `ctx.webServer` host routes.
 * Uses relative paths resolved from `document.baseURI` so Electron (`dsh-app://`),
 * local web (`http://127.0.0.1:PORT/`), and reverse proxies work uniformly.
 */

import {
  VERTEX_API_PREFIX,
  type VertexGeneratedImageRecord,
  type VertexGenerateImageRequest,
  type VertexGenerateImageResponse,
  type VertexPluginConfig,
  type VertexTestResponse,
  type VertexUiStateResponse,
  type VertexUsageRange,
  type VertexUsageRecord,
  type VertexUsageSummaryResponse,
} from '../shared.js';

export interface DiscoveredModelSummary {
  id: string;
  name?: string;
  provider?: string;
}

export interface SecretPatchPayload {
  apiKey?: string | null;
  serviceAccountJson?: string | null;
  accessToken?: string | null;
}

export interface DraftSecretPayload {
  apiKey?: string;
  serviceAccountJson?: string;
  accessToken?: string;
}

function resolveHostRouteUrl(subPath: string): string {
  const baseStr = typeof document !== 'undefined' && document.baseURI
    ? document.baseURI
    : typeof window !== 'undefined' && window.location
      ? window.location.href
      : 'http://127.0.0.1/';

  let dirBase = baseStr;
  try {
    const parsed = new URL(baseStr);
    if (!parsed.pathname.endsWith('/')) {
      const idx = parsed.pathname.lastIndexOf('/');
      parsed.pathname = idx >= 0 ? parsed.pathname.slice(0, idx + 1) : '/';
    }
    parsed.search = '';
    parsed.hash = '';
    dirBase = parsed.toString();
  } catch {
    // fall back to original string
  }

  const cleanPrefix = VERTEX_API_PREFIX.replace(/^\/+/, '').replace(/\/+$/, '');
  const cleanSub = subPath.replace(/^\/+/, '');
  return new URL(`${cleanPrefix}/${cleanSub}`, dirBase).toString();
}

async function parseJsonResponse<T>(res: Response): Promise<T> {
  const text = await res.text();
  if (!text) {
    throw new Error(`Empty response from server (HTTP ${res.status})`);
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`Invalid JSON response (HTTP ${res.status}): ${text.slice(0, 180)}`);
  }
}

export async function fetchVertexState(): Promise<VertexUiStateResponse> {
  const res = await fetch(resolveHostRouteUrl('state'), {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  const payload = await parseJsonResponse<{ ok: boolean; state?: VertexUiStateResponse; error?: string }>(res);
  if (!res.ok || !payload.ok || !payload.state) {
    throw new Error(payload.error || `HTTP ${res.status}`);
  }
  return payload.state;
}

export async function saveVertexConfig(input: {
  configPatch: VertexPluginConfig;
  secrets?: SecretPatchPayload;
  expectedRevision?: number;
}): Promise<{ ok: true; state: VertexUiStateResponse } | { ok: false; conflict: true; error: string }> {
  const res = await fetch(resolveHostRouteUrl('save'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(input),
  });
  const payload = await parseJsonResponse<{
    ok: boolean;
    state?: VertexUiStateResponse;
    code?: string;
    error?: string;
  }>(res);

  if (res.status === 409 || payload.code === 'settings-conflict') {
    return {
      ok: false,
      conflict: true,
      error: payload.error || 'Settings revision conflict',
    };
  }
  if (!res.ok || !payload.ok || !payload.state) {
    throw new Error(payload.error || `Save failed (HTTP ${res.status})`);
  }
  return { ok: true, state: payload.state };
}

export async function testVertexConnection(input: {
  draftConfig?: VertexPluginConfig;
  draftSecrets?: DraftSecretPayload;
  modelId?: string;
}): Promise<VertexTestResponse> {
  const res = await fetch(resolveHostRouteUrl('test'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(input),
  });
  const payload = await parseJsonResponse<VertexTestResponse & { error?: string }>(res);
  if (!res.ok && !Array.isArray(payload.steps)) {
    throw new Error(payload.error || `Test failed (HTTP ${res.status})`);
  }
  return payload;
}

export async function discoverVertexModels(input: {
  draftConfig?: VertexPluginConfig;
  draftSecrets?: DraftSecretPayload;
}): Promise<DiscoveredModelSummary[]> {
  const res = await fetch(resolveHostRouteUrl('discover'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(input),
  });
  const payload = await parseJsonResponse<{
    ok: boolean;
    models?: DiscoveredModelSummary[];
    error?: string;
  }>(res);
  if (!res.ok || !payload.ok || !Array.isArray(payload.models)) {
    throw new Error(payload.error || `Discover failed (HTTP ${res.status})`);
  }
  return payload.models;
}

export async function fetchVertexUsage(
  range: VertexUsageRange,
  includeProbes: boolean,
): Promise<VertexUsageSummaryResponse> {
  const query = `usage?range=${encodeURIComponent(range)}&includeProbes=${includeProbes ? '1' : '0'}`;
  const res = await fetch(resolveHostRouteUrl(query), {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  const payload = await parseJsonResponse<{
    ok: boolean;
    summary?: VertexUsageSummaryResponse;
    error?: string;
  }>(res);
  if (!res.ok || !payload.ok || !payload.summary) {
    throw new Error(payload.error || `Load usage failed (HTTP ${res.status})`);
  }
  return payload.summary;
}

export async function clearVertexUsage(
  range: VertexUsageRange,
  includeProbes: boolean,
): Promise<VertexUsageSummaryResponse> {
  const res = await fetch(resolveHostRouteUrl('usage/clear'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ range, includeProbes }),
  });
  const payload = await parseJsonResponse<{
    ok: boolean;
    summary?: VertexUsageSummaryResponse;
    error?: string;
  }>(res);
  if (!res.ok || !payload.ok || !payload.summary) {
    throw new Error(payload.error || `Clear usage failed (HTTP ${res.status})`);
  }
  return payload.summary;
}

export async function exportVertexUsage(): Promise<{
  exportedAt: string;
  count: number;
  records: VertexUsageRecord[];
}> {
  const res = await fetch(resolveHostRouteUrl('usage/export'), {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  const payload = await parseJsonResponse<{
    ok: boolean;
    exportedAt?: string;
    count?: number;
    records?: VertexUsageRecord[];
    error?: string;
  }>(res);
  if (!res.ok || !payload.ok || !Array.isArray(payload.records)) {
    throw new Error(payload.error || `Export usage failed (HTTP ${res.status})`);
  }
  return {
    exportedAt: payload.exportedAt || new Date().toISOString(),
    count: payload.count ?? payload.records.length,
    records: payload.records,
  };
}

export async function listVertexImages(options?: {
  includeDataUrls?: boolean;
  limit?: number;
}): Promise<{ displayDir: string; images: VertexGeneratedImageRecord[] }> {
  const params = new URLSearchParams();
  if (options?.includeDataUrls === false) params.set('includeDataUrls', '0');
  if (options?.limit !== undefined) params.set('limit', String(options.limit));
  const query = params.toString();
  const res = await fetch(resolveHostRouteUrl(query ? `images?${query}` : 'images'), {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  const payload = await parseJsonResponse<{
    ok: boolean;
    displayDir?: string;
    images?: VertexGeneratedImageRecord[];
    error?: string;
  }>(res);
  if (!res.ok || !payload.ok || !Array.isArray(payload.images)) {
    throw new Error(payload.error || `Load images failed (HTTP ${res.status})`);
  }
  return {
    displayDir: payload.displayDir || '',
    images: payload.images,
  };
}

export async function readVertexImageItem(id: string): Promise<VertexGeneratedImageRecord> {
  const res = await fetch(resolveHostRouteUrl(`images/item?id=${encodeURIComponent(id)}`), {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  const payload = await parseJsonResponse<{
    ok: boolean;
    image?: VertexGeneratedImageRecord;
    error?: string;
  }>(res);
  if (!res.ok || !payload.ok || !payload.image) {
    throw new Error(payload.error || `Load image item failed (HTTP ${res.status})`);
  }
  return payload.image;
}

export async function generateVertexImagesApi(
  input: VertexGenerateImageRequest,
): Promise<VertexGenerateImageResponse> {
  const res = await fetch(resolveHostRouteUrl('images/generate'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(input),
  });
  const payload = await parseJsonResponse<VertexGenerateImageResponse & { error?: string }>(res);
  if (!res.ok) {
    throw new Error(payload.error || `Generate image failed (HTTP ${res.status})`);
  }
  return payload;
}

export async function deleteVertexImagesApi(
  input: { id: string } | { clearAll: true },
): Promise<{ deleted?: boolean; cleared?: boolean }> {
  const res = await fetch(resolveHostRouteUrl('images/delete'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(input),
  });
  const payload = await parseJsonResponse<{
    ok: boolean;
    deleted?: boolean;
    cleared?: boolean;
    error?: string;
  }>(res);
  if (!res.ok || !payload.ok) {
    throw new Error(payload.error || `Delete image failed (HTTP ${res.status})`);
  }
  return payload;
}
