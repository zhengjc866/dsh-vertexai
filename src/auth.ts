/**
 * Vertex AI / Gemini Enterprise Agent Platform authentication resolver.
 * Supports:
 * 1. Service Account JSON (stored in `ctx.credentials`, file path, or `GOOGLE_APPLICATION_CREDENTIALS`)
 * 2. Application Default Credentials (`authorized_user` or `service_account` from gcloud ADC file)
 * 3. Vertex Express Mode API Key (`x-goog-api-key`)
 * 4. Direct OAuth2 Bearer access token
 *
 * All OAuth2 token exchanges execute exclusively through the plugin's
 * {@link ProxyTransportManager} so proxy rules cover both auth and model calls.
 *
 * @module dsh-vertex/auth
 */

import { createSign } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  credentialRef,
  isCredentialRefName,
  type CredentialProvider,
} from '@deepseek-ai/dsh-credentials';
import { LlmError } from '@deepseek-ai/dsh-llm';
import type { ResolvedVertexConfig } from './config.ts';
import type { ProxyTransportManager, ResolvedProxyPolicy } from './proxy.ts';
import type { VertexEnvDetection } from './shared.ts';

const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const TOKEN_REFRESH_MARGIN_MS = 60_000;
const LEGAL_API_KEY_PATTERN = /^[\x21-\x7E]+$/;

/**
 * Validate a raw API key / bearer token for HTTP header transport across both DSH 0.2.x and 0.3.x
 * (`assertUsableApiKey` was removed from `@deepseek-ai/dsh-llm` in DSH 0.3.0).
 */
function assertUsableApiKey(raw: string, pkg: string, ref: string): string {
  const value = raw.trim();
  if (value.length === 0) {
    throw new LlmError(
      `${pkg}: the API key resolved from ${ref} is blank; set ${ref} to the raw key or export it in the launching environment`,
      'INVALID_CREDENTIAL',
    );
  }
  if (!LEGAL_API_KEY_PATTERN.test(value)) {
    throw new LlmError(
      `${pkg}: the API key resolved from ${ref} contains characters no HTTP header can carry; set ${ref} to the raw key alone`,
      'INVALID_CREDENTIAL',
    );
  }
  return value;
}

export interface ServiceAccountJson {
  type?: string;
  project_id?: string;
  private_key_id?: string;
  private_key?: string;
  client_email?: string;
  token_uri?: string;
}

export interface AuthorizedUserAdcJson {
  type: 'authorized_user';
  client_id: string;
  client_secret: string;
  refresh_token: string;
  quota_project_id?: string;
  token_uri?: string;
}

export interface ImpersonatedAdcJson {
  type: 'impersonated_service_account';
  service_account_impersonation_url?: string;
  source_credentials?: ServiceAccountJson | AuthorizedUserAdcJson;
  quota_project_id?: string;
}

export interface ResolvedVertexAuth {
  method: 'service-account' | 'adc' | 'api-key' | 'access-token';
  headers: Record<string, string>;
  project?: string;
  location: string;
  label: string;
}

interface CachedToken {
  accessToken: string;
  expiresAtMs: number;
}

export interface CredentialLookup {
  resolve(ref: string): Promise<string | undefined>;
  getEnv(name: string): string | undefined;
}

/**
 * Build a {@link CredentialLookup} backed by DSH's `ctx.credentials` and launch env.
 */
export function createCredentialLookup(
  credentials: CredentialProvider | undefined,
  getEnv: (name: string) => string | undefined,
): CredentialLookup {
  return {
    async resolve(refName: string): Promise<string | undefined> {
      const trimmed = refName.trim();
      if (!trimmed) return undefined;
      if (credentials && isCredentialRefName(trimmed)) {
        const hit = await credentials.resolve(credentialRef(trimmed));
        if (hit && hit.value.trim().length > 0) {
          return hit.value.trim();
        }
      }
      const envHit = getEnv(trimmed);
      return envHit && envHit.trim().length > 0 ? envHit.trim() : undefined;
    },
    getEnv,
  };
}

/**
 * Resolve standard OS paths where `gcloud auth application-default login` stores ADC.
 */
export function candidateAdcPaths(
  explicitPath: string | undefined,
  getEnv: (name: string) => string | undefined = (k) => process.env[k],
): string[] {
  const candidates: string[] = [];
  if (explicitPath?.trim()) {
    candidates.push(expandHome(explicitPath.trim()));
  }
  const appData = getEnv('APPDATA')?.trim();
  if (appData) {
    candidates.push(join(appData, 'gcloud', 'application_default_credentials.json'));
  }
  const xdgConfig = getEnv('XDG_CONFIG_HOME')?.trim();
  if (xdgConfig) {
    candidates.push(join(xdgConfig, 'gcloud', 'application_default_credentials.json'));
  }
  candidates.push(join(homedir(), '.config', 'gcloud', 'application_default_credentials.json'));
  return [...new Set(candidates)];
}

function expandHome(input: string): string {
  if (input === '~') return homedir();
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return join(homedir(), input.slice(2));
  }
  return input;
}

function base64UrlEncode(data: string | Buffer): string {
  return Buffer.from(data)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

/**
 * Create a signed RS256 JWT assertion for Google OAuth2 Service Account token exchange.
 */
export function signServiceAccountJwt(sa: ServiceAccountJson, nowSec = Math.floor(Date.now() / 1000)): string {
  if (!sa.client_email || !sa.private_key) {
    throw new LlmError('Service account JSON is missing required client_email or private_key', 'INVALID_CREDENTIAL');
  }
  const tokenUri = sa.token_uri || DEFAULT_TOKEN_URI;
  const header = base64UrlEncode(
    JSON.stringify({
      alg: 'RS256',
      typ: 'JWT',
      ...(sa.private_key_id ? { kid: sa.private_key_id } : {}),
    }),
  );
  const payload = base64UrlEncode(
    JSON.stringify({
      iss: sa.client_email,
      sub: sa.client_email,
      scope: CLOUD_PLATFORM_SCOPE,
      aud: tokenUri,
      iat: nowSec,
      exp: nowSec + 3600,
    }),
  );
  const unsigned = `${header}.${payload}`;
  const signer = createSign('RSA-SHA256');
  signer.update(unsigned);
  signer.end();
  const signature = base64UrlEncode(signer.sign(sa.private_key));
  return `${unsigned}.${signature}`;
}

export function parseServiceAccountJson(raw: string, sourceLabel: string): ServiceAccountJson {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new LlmError(
      `dsh-vertex: invalid JSON in service account credential (${sourceLabel})`,
      'INVALID_CREDENTIAL',
      { cause: err },
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new LlmError(
      `dsh-vertex: service account credential (${sourceLabel}) must be a JSON object`,
      'INVALID_CREDENTIAL',
    );
  }
  const obj = parsed as ServiceAccountJson;
  if (!obj.client_email || !obj.private_key) {
    throw new LlmError(
      `dsh-vertex: service account JSON (${sourceLabel}) is missing client_email or private_key`,
      'INVALID_CREDENTIAL',
    );
  }
  return obj;
}

export function detectVertexEnvironment(
  config: Pick<ResolvedVertexConfig, 'adcPath' | 'serviceAccountPath'>,
  getEnv: (name: string) => string | undefined = (k) => process.env[k],
): VertexEnvDetection {
  const project = getEnv('GOOGLE_CLOUD_PROJECT')?.trim() || getEnv('GCLOUD_PROJECT')?.trim() || undefined;
  const location = getEnv('GOOGLE_CLOUD_LOCATION')?.trim() || undefined;
  const gac = getEnv('GOOGLE_APPLICATION_CREDENTIALS')?.trim();
  const serviceAccountFileDetected = gac && existsSync(expandHome(gac)) ? gac : undefined;
  const adcPathDetected = candidateAdcPaths(config.adcPath, getEnv).find((p) => existsSync(p));
  const envProxyDetected =
    getEnv('https_proxy')?.trim() ||
    getEnv('HTTPS_PROXY')?.trim() ||
    getEnv('all_proxy')?.trim() ||
    getEnv('ALL_PROXY')?.trim() ||
    getEnv('http_proxy')?.trim() ||
    getEnv('HTTP_PROXY')?.trim() ||
    undefined;

  return {
    ...(project ? { project } : {}),
    ...(location ? { location } : {}),
    ...(adcPathDetected ? { adcPathDetected } : {}),
    ...(serviceAccountFileDetected ? { serviceAccountFileDetected } : {}),
    ...(envProxyDetected ? { envProxyDetected } : {}),
  };
}

/**
 * Manages token minting/refreshing and credential resolution across all Vertex auth modes.
 */
export class VertexAuthManager {
  private readonly tokenCache = new Map<string, CachedToken>();
  private readonly inFlight = new Map<string, Promise<CachedToken>>();
  private parsedSaCache?: { raw: string; parsed: ServiceAccountJson };

  clearCache(): void {
    this.tokenCache.clear();
    this.parsedSaCache = undefined;
  }

  private async fetchOAuthToken(
    cacheKey: string,
    tokenUri: string,
    formParams: Record<string, string> | (() => Record<string, string>),
    transport: ProxyTransportManager,
    proxyPolicy: ResolvedProxyPolicy,
    signal?: AbortSignal,
  ): Promise<string> {
    const now = Date.now();
    const cached = this.tokenCache.get(cacheKey);
    if (cached && cached.expiresAtMs - TOKEN_REFRESH_MARGIN_MS > now) {
      return cached.accessToken;
    }

    const pending = this.inFlight.get(cacheKey);
    if (pending) {
      return (await pending).accessToken;
    }

    const work = (async (): Promise<CachedToken> => {
      const resolvedParams = typeof formParams === 'function' ? formParams() : formParams;
      const body = new URLSearchParams(resolvedParams).toString();
      let response: Response;
      try {
        response = await transport.fetch(
          tokenUri,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/x-www-form-urlencoded',
              accept: 'application/json',
            },
            body,
            ...(signal ? { signal } : {}),
          },
          proxyPolicy,
        );
      } catch (err) {
        if (signal?.aborted) {
          throw new LlmError('Vertex OAuth2 token request aborted', 'ABORTED', { cause: err });
        }
        throw new LlmError(
          `Vertex OAuth2 token request to ${tokenUri} failed: ${err instanceof Error ? err.message : String(err)}`,
          'TRANSPORT',
          { cause: err },
        );
      }

      const rawText = await response.text().catch(() => '');
      let json: Record<string, unknown> = {};
      try {
        json = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        // leave empty
      }

      if (!response.ok) {
        const desc =
          (typeof json.error_description === 'string' && json.error_description) ||
          (typeof json.error === 'string' && json.error) ||
          rawText.slice(0, 300) ||
          `HTTP ${response.status}`;
        throw new LlmError(
          `Vertex OAuth2 token exchange failed (${response.status}): ${desc}`,
          response.status === 401 || response.status === 403 || response.status === 400 ? 'AUTH' : 'SERVER',
          { status: response.status },
        );
      }

      const accessToken = typeof json.access_token === 'string' ? json.access_token : '';
      if (!accessToken) {
        throw new LlmError('Vertex OAuth2 token response missing access_token', 'AUTH');
      }
      const expiresIn = typeof json.expires_in === 'number' && json.expires_in > 0 ? json.expires_in : 3600;
      const entry: CachedToken = {
        accessToken,
        expiresAtMs: Date.now() + expiresIn * 1000,
      };
      this.tokenCache.set(cacheKey, entry);
      return entry;
    })();

    this.inFlight.set(cacheKey, work);
    try {
      return (await work).accessToken;
    } finally {
      this.inFlight.delete(cacheKey);
    }
  }

  private async authenticateServiceAccount(
    sa: ServiceAccountJson,
    label: string,
    config: ResolvedVertexConfig,
    lookup: CredentialLookup,
    transport: ProxyTransportManager,
    proxyPolicy: ResolvedProxyPolicy,
    signal?: AbortSignal,
  ): Promise<ResolvedVertexAuth> {
    const tokenUri = sa.token_uri || DEFAULT_TOKEN_URI;
    const proxyKey = proxyPolicy.enabled && proxyPolicy.target ? proxyPolicy.target.raw : 'direct';
    const cacheKey = `sa:${sa.client_email}:${tokenUri}:${proxyKey}`;
    const token = await this.fetchOAuthToken(
      cacheKey,
      tokenUri,
      () => ({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: signServiceAccountJwt(sa),
      }),
      transport,
      proxyPolicy,
      signal,
    );

    const project =
      config.project ||
      sa.project_id?.trim() ||
      lookup.getEnv('GOOGLE_CLOUD_PROJECT')?.trim() ||
      lookup.getEnv('GCLOUD_PROJECT')?.trim() ||
      undefined;
    const location =
      config.location ||
      lookup.getEnv('GOOGLE_CLOUD_LOCATION')?.trim() ||
      'global';

    return {
      method: 'service-account',
      headers: {
        authorization: `Bearer ${token}`,
        ...(project ? { 'x-goog-user-project': project } : {}),
      },
      ...(project ? { project } : {}),
      location,
      label,
    };
  }

  private async authenticateAdcFile(
    filePath: string,
    config: ResolvedVertexConfig,
    lookup: CredentialLookup,
    transport: ProxyTransportManager,
    proxyPolicy: ResolvedProxyPolicy,
    signal?: AbortSignal,
  ): Promise<ResolvedVertexAuth> {
    let raw: string;
    try {
      raw = await readFile(expandHome(filePath), 'utf8');
    } catch (err) {
      throw new LlmError(
        `dsh-vertex: unable to read credentials file "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
        'MISSING_CREDENTIAL',
        { cause: err },
      );
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch (err) {
      throw new LlmError(
        `dsh-vertex: invalid JSON in credentials file "${filePath}"`,
        'INVALID_CREDENTIAL',
        { cause: err },
      );
    }

    const credType = parsed.type;
    if (credType === 'service_account' || (parsed.client_email && parsed.private_key)) {
      const sa = parseServiceAccountJson(raw, filePath);
      return this.authenticateServiceAccount(
        sa,
        `Service Account (${sa.client_email})`,
        config,
        lookup,
        transport,
        proxyPolicy,
        signal,
      );
    }

    if (credType === 'authorized_user') {
      const adc = parsed as unknown as AuthorizedUserAdcJson;
      if (!adc.client_id || !adc.client_secret || !adc.refresh_token) {
        throw new LlmError(
          `dsh-vertex: authorized_user ADC file "${filePath}" is missing client_id, client_secret, or refresh_token`,
          'INVALID_CREDENTIAL',
        );
      }
      const tokenUri = adc.token_uri || DEFAULT_TOKEN_URI;
      const proxyKey = proxyPolicy.enabled && proxyPolicy.target ? proxyPolicy.target.raw : 'direct';
      const cacheKey = `adc:${adc.client_id}:${adc.refresh_token.slice(-8)}:${proxyKey}`;
      const token = await this.fetchOAuthToken(
        cacheKey,
        tokenUri,
        {
          client_id: adc.client_id,
          client_secret: adc.client_secret,
          refresh_token: adc.refresh_token,
          grant_type: 'refresh_token',
        },
        transport,
        proxyPolicy,
        signal,
      );

      const project =
        config.project ||
        lookup.getEnv('GOOGLE_CLOUD_PROJECT')?.trim() ||
        lookup.getEnv('GCLOUD_PROJECT')?.trim() ||
        adc.quota_project_id?.trim() ||
        undefined;
      const location =
        config.location ||
        lookup.getEnv('GOOGLE_CLOUD_LOCATION')?.trim() ||
        'global';

      return {
        method: 'adc',
        headers: {
          authorization: `Bearer ${token}`,
          ...(project ? { 'x-goog-user-project': project } : {}),
        },
        ...(project ? { project } : {}),
        location,
        label: `gcloud ADC (${filePath})`,
      };
    }

    throw new LlmError(
      `dsh-vertex: unsupported ADC credential type "${String(credType)}" in "${filePath}"; use service_account or authorized_user`,
      'INVALID_CREDENTIAL',
    );
  }

  /**
   * Resolve credentials according to `config.authMode` and available credential sources.
   */
  async resolve(
    config: ResolvedVertexConfig,
    lookup: CredentialLookup,
    transport: ProxyTransportManager,
    proxyPolicy: ResolvedProxyPolicy,
    signal?: AbortSignal,
  ): Promise<ResolvedVertexAuth> {
    const location =
      config.location ||
      lookup.getEnv('GOOGLE_CLOUD_LOCATION')?.trim() ||
      'global';
    const envProject =
      config.project ||
      lookup.getEnv('GOOGLE_CLOUD_PROJECT')?.trim() ||
      lookup.getEnv('GCLOUD_PROJECT')?.trim() ||
      undefined;

    const tryServiceAccount = async (): Promise<ResolvedVertexAuth | undefined> => {
      if (config.serviceAccountJsonEnv) {
        const inlineRaw = await lookup.resolve(config.serviceAccountJsonEnv);
        if (inlineRaw) {
          let sa: ServiceAccountJson;
          if (this.parsedSaCache?.raw === inlineRaw) {
            sa = this.parsedSaCache.parsed;
          } else {
            sa = parseServiceAccountJson(inlineRaw, config.serviceAccountJsonEnv);
            this.parsedSaCache = { raw: inlineRaw, parsed: sa };
          }
          return this.authenticateServiceAccount(
            sa,
            `Service Account (${sa.client_email})`,
            config,
            lookup,
            transport,
            proxyPolicy,
            signal,
          );
        }
      }

      const filePath = config.serviceAccountPath || lookup.getEnv('GOOGLE_APPLICATION_CREDENTIALS')?.trim();
      if (filePath) {
        return this.authenticateAdcFile(filePath, config, lookup, transport, proxyPolicy, signal);
      }
      return undefined;
    };

    const tryAdc = async (): Promise<ResolvedVertexAuth | undefined> => {
      const gac = lookup.getEnv('GOOGLE_APPLICATION_CREDENTIALS')?.trim();
      if (gac && existsSync(expandHome(gac))) {
        return this.authenticateAdcFile(gac, config, lookup, transport, proxyPolicy, signal);
      }
      for (const candidate of candidateAdcPaths(config.adcPath, lookup.getEnv)) {
        if (existsSync(candidate)) {
          return this.authenticateAdcFile(candidate, config, lookup, transport, proxyPolicy, signal);
        }
      }
      return undefined;
    };

    const tryApiKey = async (): Promise<ResolvedVertexAuth | undefined> => {
      const candidates = [config.apiKeyEnv, 'GOOGLE_CLOUD_API_KEY', 'VERTEX_API_KEY'].filter(Boolean);
      for (const ref of candidates) {
        const raw = await lookup.resolve(ref);
        if (raw) {
          const usable = assertUsableApiKey(raw, 'dsh-vertex', ref);
          return {
            method: 'api-key',
            headers: {
              'x-goog-api-key': usable,
            },
            ...(envProject ? { project: envProject } : {}),
            location,
            label: `Vertex Express API Key (${ref})`,
          };
        }
      }
      return undefined;
    };

    const tryAccessToken = async (): Promise<ResolvedVertexAuth | undefined> => {
      const candidates = [config.accessTokenEnv, 'GOOGLE_CLOUD_ACCESS_TOKEN', 'VERTEX_ACCESS_TOKEN'].filter(Boolean);
      for (const ref of candidates) {
        const raw = await lookup.resolve(ref);
        if (raw) {
          const stripped = raw.trim().replace(/^bearer\s+/i, '').trim();
          const usable = assertUsableApiKey(stripped, 'dsh-vertex', ref);
          return {
            method: 'access-token',
            headers: {
              authorization: `Bearer ${usable}`,
              ...(envProject ? { 'x-goog-user-project': envProject } : {}),
            },
            ...(envProject ? { project: envProject } : {}),
            location,
            label: `Bearer Access Token (${ref})`,
          };
        }
      }
      return undefined;
    };

    switch (config.authMode) {
      case 'service-account': {
        const hit = await tryServiceAccount();
        if (hit) return hit;
        throw new LlmError(
          `dsh-vertex: authMode is "service-account", but neither "${config.serviceAccountJsonEnv}" credential nor serviceAccountPath / GOOGLE_APPLICATION_CREDENTIALS is configured`,
          'MISSING_CREDENTIAL',
        );
      }
      case 'adc': {
        const hit = await tryAdc();
        if (hit) return hit;
        throw new LlmError(
          'dsh-vertex: authMode is "adc", but no Application Default Credentials file was found; run `gcloud auth application-default login` or configure service account JSON',
          'MISSING_CREDENTIAL',
        );
      }
      case 'api-key': {
        const hit = await tryApiKey();
        if (hit) return hit;
        throw new LlmError(
          `dsh-vertex: authMode is "api-key", but "${config.apiKeyEnv}" (or GOOGLE_CLOUD_API_KEY) is not set`,
          'MISSING_CREDENTIAL',
        );
      }
      case 'access-token': {
        const hit = await tryAccessToken();
        if (hit) return hit;
        throw new LlmError(
          `dsh-vertex: authMode is "access-token", but "${config.accessTokenEnv}" is not set`,
          'MISSING_CREDENTIAL',
        );
      }
      case 'auto': {
        const sa = await tryServiceAccount();
        if (sa) return sa;
        const tok = await tryAccessToken();
        if (tok) return tok;
        const key = await tryApiKey();
        if (key) return key;
        const adc = await tryAdc();
        if (adc) return adc;
        throw new LlmError(
          `dsh-vertex: no Vertex AI credentials found. Configure Service Account JSON (${config.serviceAccountJsonEnv}), Vertex Express API Key (${config.apiKeyEnv}), or run \`gcloud auth application-default login\`.`,
          'MISSING_CREDENTIAL',
        );
      }
    }
  }
}
