/**
 * Isolated, per-plugin outbound proxy transport built on `undici` and `socks`.
 * Supports `http://`, `https://`, `socks4://`, `socks4a://`, `socks5://`, and `socks5h://`
 * proxies without mutating `globalThis.fetch` or `process.env`.
 *
 * @module dsh-vertex/proxy
 */

import * as net from 'node:net';
import * as tls from 'node:tls';
import { SocksClient, type SocksProxy } from 'socks';
import { Agent, ProxyAgent, fetch as undiciFetch, type Dispatcher } from 'undici';
import { redactProxyUrl, type VertexProxyConfig } from './shared.ts';

export type SupportedProxyProtocol = 'http:' | 'https:' | 'socks:' | 'socks4:' | 'socks4a:' | 'socks5:' | 'socks5h:';

export interface ParsedProxyTarget {
  raw: string;
  redacted: string;
  protocol: SupportedProxyProtocol;
  hostname: string;
  port: number;
  username?: string;
  password?: string;
}

export interface ResolvedProxyPolicy {
  enabled: boolean;
  target?: ParsedProxyTarget;
  noProxy: string;
  rejectUnauthorized: boolean;
  source: 'plugin' | 'env' | 'none';
}

const SUPPORTED_PROTOCOLS = new Set<string>([
  'http:',
  'https:',
  'socks:',
  'socks4:',
  'socks4a:',
  'socks5:',
  'socks5h:',
]);

const DEFAULT_PORTS: Record<string, number> = {
  'http:': 80,
  'https:': 443,
  'socks:': 1080,
  'socks4:': 1080,
  'socks4a:': 1080,
  'socks5:': 1080,
  'socks5h:': 1080,
};

/**
 * Parse and validate a proxy URL. Throws an explicit error naming the scheme/format if invalid.
 */
export function parseProxyUrl(raw: string): ParsedProxyTarget {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid proxy URL: "${redactProxyUrl(trimmed)}"`);
  }

  if (!SUPPORTED_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(
      `Unsupported proxy scheme "${parsed.protocol}" in "${redactProxyUrl(trimmed)}"; expected http://, https://, socks5://, socks5h://, or socks4://`,
    );
  }

  const hostname = parsed.hostname.replace(/^\[(.*)\]$/, '$1');
  if (!hostname) {
    throw new Error(`Proxy URL "${redactProxyUrl(trimmed)}" is missing a hostname`);
  }

  const port = parsed.port ? Number(parsed.port) : DEFAULT_PORTS[parsed.protocol];
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Proxy URL "${redactProxyUrl(trimmed)}" has an invalid port`);
  }

  const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
  const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;

  return {
    raw: trimmed,
    redacted: redactProxyUrl(trimmed),
    protocol: parsed.protocol as SupportedProxyProtocol,
    hostname,
    port,
    ...(username !== undefined ? { username } : {}),
    ...(password !== undefined ? { password } : {}),
  };
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
  if (normalized === 'localhost' || normalized === '::1' || normalized === '0.0.0.0') return true;
  if (normalized.startsWith('127.')) return true;
  if (normalized.startsWith('::ffff:127.')) return true;
  return false;
}

/**
 * Match `NO_PROXY` rules against a target URL.
 * Supports `*`, `host`, `.domain`, `*.domain`, and `:port`. Loopback is always bypassed.
 */
export function matchesNoProxy(noProxy: string | undefined, targetUrl: URL): boolean {
  const targetHost = targetUrl.hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
  if (isLoopbackHostname(targetHost)) return true;
  if (!noProxy || !noProxy.trim()) return false;

  const targetPort = targetUrl.port || (targetUrl.protocol === 'https:' ? '443' : '80');

  for (const rawRule of noProxy.split(',')) {
    const rule = rawRule.trim().toLowerCase();
    if (!rule) continue;
    if (rule === '*') return true;

    let ruleHost = rule;
    let rulePort: string | undefined;
    // Split host:port unless bracketed IPv6 without port
    const bracketMatch = /^\[([^\]]+)\](?::(\d+))?$/.exec(rule);
    if (bracketMatch) {
      ruleHost = bracketMatch[1];
      rulePort = bracketMatch[2];
    } else {
      const colonIdx = rule.lastIndexOf(':');
      if (colonIdx > 0 && /^\d+$/.test(rule.slice(colonIdx + 1))) {
        ruleHost = rule.slice(0, colonIdx);
        rulePort = rule.slice(colonIdx + 1);
      }
    }

    if (rulePort !== undefined && rulePort !== targetPort) continue;

    if (ruleHost.startsWith('*.')) {
      ruleHost = ruleHost.slice(2);
    } else if (ruleHost.startsWith('.')) {
      ruleHost = ruleHost.slice(1);
    }
    if (!ruleHost) continue;

    if (targetHost === ruleHost || targetHost.endsWith(`.${ruleHost}`)) {
      return true;
    }
  }
  return false;
}

export function readEnvProxyCandidate(getEnv: (name: string) => string | undefined): {
  url?: string;
  noProxy?: string;
} {
  const url =
    getEnv('https_proxy')?.trim() ||
    getEnv('HTTPS_PROXY')?.trim() ||
    getEnv('all_proxy')?.trim() ||
    getEnv('ALL_PROXY')?.trim() ||
    getEnv('http_proxy')?.trim() ||
    getEnv('HTTP_PROXY')?.trim() ||
    undefined;
  const noProxy = getEnv('no_proxy')?.trim() || getEnv('NO_PROXY')?.trim() || undefined;
  return { url, noProxy };
}

export function resolveProxyPolicy(
  config: VertexProxyConfig | undefined,
  getEnv: (name: string) => string | undefined = (k) => process.env[k],
): ResolvedProxyPolicy {
  const enabled = config?.enabled ?? true;
  const rejectUnauthorized = config?.rejectUnauthorized ?? true;
  const fallbackToEnv = config?.fallbackToEnv ?? true;
  const pluginUrl = config?.url?.trim();
  const envFallback = fallbackToEnv ? readEnvProxyCandidate(getEnv) : {};

  if (!enabled) {
    return {
      enabled: false,
      noProxy: config?.noProxy?.trim() || '',
      rejectUnauthorized,
      source: 'none',
    };
  }

  const chosenUrl = pluginUrl || envFallback.url;
  const source: 'plugin' | 'env' | 'none' = pluginUrl ? 'plugin' : envFallback.url ? 'env' : 'none';
  const noProxy = [config?.noProxy?.trim(), envFallback.noProxy].filter(Boolean).join(',');

  if (!chosenUrl) {
    return {
      enabled: true,
      noProxy,
      rejectUnauthorized,
      source: 'none',
    };
  }

  return {
    enabled: true,
    target: parseProxyUrl(chosenUrl),
    noProxy,
    rejectUnauthorized,
    source,
  };
}

const KEEP_ALIVE_OPTIONS = {
  keepAliveTimeout: 60_000,
  keepAliveMaxTimeout: 300_000,
  keepAliveTimeoutThreshold: 1_000,
  connectTimeout: 20_000,
} as const;

function createSocksDispatcher(target: ParsedProxyTarget, rejectUnauthorized: boolean): Dispatcher {
  const socksType: 4 | 5 = target.protocol === 'socks4:' || target.protocol === 'socks4a:' ? 4 : 5;

  const proxySpec: SocksProxy = {
    host: target.hostname,
    port: target.port,
    type: socksType,
    ...(target.username !== undefined ? { userId: target.username } : {}),
    ...(target.password !== undefined ? { password: target.password } : {}),
  };

  return new Agent({
    ...KEEP_ALIVE_OPTIONS,
    connect(options, callback) {
      const destHost = (options.hostname || '').replace(/^\[(.*)\]$/, '$1');
      const isHttps = options.protocol === 'https:';
      const destPort = Number(options.port) || (isHttps ? 443 : 80);
      const optTimeout = (options as { timeout?: number }).timeout;
      const timeout = typeof optTimeout === 'number' && optTimeout > 0 ? optTimeout : 30000;

      SocksClient.createConnection({
        proxy: proxySpec,
        command: 'connect',
        destination: {
          host: destHost,
          port: destPort,
        },
        timeout,
      })
        .then(({ socket }) => {
          if (!isHttps) {
            callback(null, socket);
            return;
          }

          const servername =
            typeof options.servername === 'string' && options.servername.length > 0
              ? options.servername
              : net.isIP(destHost) === 0
                ? destHost
                : undefined;

          const tlsSocket = tls.connect({
            socket,
            ...(servername ? { servername } : {}),
            rejectUnauthorized,
            ALPNProtocols: ['http/1.1'],
          });

          const onError = (err: Error) => {
            tlsSocket.removeListener('secureConnect', onSecureConnect);
            socket.destroy();
            callback(err, null);
          };

          const onSecureConnect = () => {
            tlsSocket.removeListener('error', onError);
            callback(null, tlsSocket);
          };

          tlsSocket.once('error', onError);
          tlsSocket.once('secureConnect', onSecureConnect);
        })
        .catch((err: unknown) => {
          const error = err instanceof Error ? err : new Error(String(err));
          callback(error, null);
        });
    },
  });
}

function createHttpProxyDispatcher(target: ParsedProxyTarget, rejectUnauthorized: boolean): Dispatcher {
  const cleanUrl = new URL(`${target.protocol}//${net.isIPv6(target.hostname) ? `[${target.hostname}]` : target.hostname}:${target.port}`);
  const token =
    target.username !== undefined || target.password !== undefined
      ? `Basic ${Buffer.from(`${target.username ?? ''}:${target.password ?? ''}`).toString('base64')}`
      : undefined;

  return new ProxyAgent({
    ...KEEP_ALIVE_OPTIONS,
    uri: cleanUrl.toString().replace(/\/$/, ''),
    ...(token ? { token } : {}),
    requestTls: { rejectUnauthorized },
    proxyTls: { rejectUnauthorized },
  });
}

/**
 * Manages cached undici Dispatchers per `(proxyUrl, rejectUnauthorized)` pair and
 * cleanly disposes stale agents when configuration updates or the plugin unloads.
 */
export class ProxyTransportManager {
  private readonly cache = new Map<string, Dispatcher>();
  private readonly directCache = new Map<string, Dispatcher>();

  private getDirectDispatcher(rejectUnauthorized: boolean): Dispatcher {
    const key = String(rejectUnauthorized);
    let dispatcher = this.directCache.get(key);
    if (!dispatcher) {
      dispatcher = new Agent({
        ...KEEP_ALIVE_OPTIONS,
        connect: { rejectUnauthorized },
      });
      this.directCache.set(key, dispatcher);
    }
    return dispatcher;
  }

  private getProxyDispatcher(target: ParsedProxyTarget, rejectUnauthorized: boolean): Dispatcher {
    const key = `${target.raw}|${rejectUnauthorized}`;
    let dispatcher = this.cache.get(key);
    if (!dispatcher) {
      dispatcher =
        target.protocol === 'http:' || target.protocol === 'https:'
          ? createHttpProxyDispatcher(target, rejectUnauthorized)
          : createSocksDispatcher(target, rejectUnauthorized);
      this.cache.set(key, dispatcher);
    }
    return dispatcher;
  }

  /**
   * Select the effective dispatcher and redacted proxy label for one target URL.
   */
  routeFor(url: URL, policy: ResolvedProxyPolicy): { dispatcher: Dispatcher; proxyLabel?: string } {
    if (!policy.enabled || !policy.target || matchesNoProxy(policy.noProxy, url)) {
      return {
        dispatcher: this.getDirectDispatcher(policy.rejectUnauthorized),
      };
    }

    return {
      dispatcher: this.getProxyDispatcher(policy.target, policy.rejectUnauthorized),
      proxyLabel: policy.target.redacted,
    };
  }

  /**
   * Perform an HTTP request through the resolved proxy policy using `undici.fetch`.
   */
  async fetch(
    input: string | URL,
    init: RequestInit & { dispatcher?: Dispatcher },
    policy: ResolvedProxyPolicy,
  ): Promise<Response> {
    const url = input instanceof URL ? input : new URL(input);
    const { dispatcher } = this.routeFor(url, policy);
    const response = await undiciFetch(url, {
      ...(init as Parameters<typeof undiciFetch>[1]),
      dispatcher: init.dispatcher ?? dispatcher,
    });
    return response as unknown as Response;
  }

  /**
   * Gracefully close all cached dispatchers so in-flight streams complete cleanly.
   */
  async closeAll(): Promise<void> {
    const closers: Array<Promise<void>> = [];
    for (const dispatcher of this.cache.values()) {
      closers.push(dispatcher.close().catch(() => {}));
    }
    for (const dispatcher of this.directCache.values()) {
      closers.push(dispatcher.close().catch(() => {}));
    }
    this.cache.clear();
    this.directCache.clear();
    await Promise.all(closers);
  }
}
