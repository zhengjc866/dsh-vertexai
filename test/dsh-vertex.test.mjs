import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createRequire } from 'node:module';
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { Context as CordisContext } from '@deepseek-ai/cordis';
import { brandString } from '@deepseek-ai/dsh-brand';
import {
  apply,
  buildEndpointUrl,
  buildGenerateContentPayload,
  buildInteractionsPayload,
  buildOpenAICompatPayload,
  candidateAdcPaths,
  Config,
  createCredentialLookup,
  DEFAULT_VERTEX_MODELS,
  detectVertexEnvironment,
  discoverVertexModels,
  estimateVertexCostUsd,
  executeVertexStream,
  generateVertexImages,
  isImageGenerationModel,
  matchesNoProxy,
  parseProxyUrl,
  parseServiceAccountJson,
  prepareRequestContext,
  ProxyTransportManager,
  readPlainPluginConfig,
  redactProxyUrl,
  resolveEffectiveApiMode,
  resolvePluginConfig,
  resolveProxyPolicy,
  runConnectionTest,
  signServiceAccountJwt,
  unwrapVolatile,
  VERTEX_CHAT_IMAGE_TOOL_NAME,
  VERTEX_IMAGE_SKILL_NAME,
  VERTEX_PANEL_CONFIG_ID,
  VERTEX_PANEL_IMAGES_ID,
  VERTEX_PANEL_USAGE_ID,
  VertexAuthManager,
  VertexImageStore,
  VertexLlmAdapter,
  VertexUsageLedger,
} from '../lib/index.js';

const require = createRequire(import.meta.url);

async function startUpstreamServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    port: addr.port,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

/**
 * Start a lightweight real HTTP forward + CONNECT proxy that redirects a specific
 * virtual destination host (e.g. `vertex-mock.internal`) onto `targetLoopbackPort`,
 * verifying traffic traveled through the proxy without touching real DNS.
 */
async function startHttpProxyServer({ targetHostAlias, targetLoopbackPort }) {
  const seenRequests = [];
  const sockets = new Set();

  const server = http.createServer((req, res) => {
    seenRequests.push({ type: 'http', method: req.method, url: req.url, headers: req.headers });
    const parsed = new URL(req.url);
    const destHost = parsed.hostname === targetHostAlias ? '127.0.0.1' : parsed.hostname;
    const destPort = parsed.hostname === targetHostAlias ? targetLoopbackPort : Number(parsed.port) || 80;

    const upstreamReq = http.request(
      {
        host: destHost,
        port: destPort,
        method: req.method,
        path: `${parsed.pathname}${parsed.search}`,
        headers: { ...req.headers, host: parsed.host },
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstreamReq.on('error', (err) => {
      res.writeHead(502);
      res.end(err.message);
    });
    req.pipe(upstreamReq);
  });

  server.on('connect', (req, clientSocket, head) => {
    seenRequests.push({ type: 'connect', url: req.url });
    const [host, portStr] = String(req.url).split(':');
    const destHost = host === targetHostAlias ? '127.0.0.1' : host;
    const destPort = host === targetHostAlias ? targetLoopbackPort : Number(portStr) || 443;

    const upstream = net.connect(destPort, destHost, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });

  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    port: addr.port,
    seenRequests,
    close: () =>
      new Promise((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

/**
 * Minimal RFC 1928 SOCKS5 proxy supporting ATYP=0x03 (`socks5h://` remote DNS) and
 * both NO_AUTH (0x00) and USERNAME_PASSWORD (0x02), remapping `targetHostAlias` to `targetLoopbackPort`.
 */
async function startSocks5ProxyServer({ targetHostAlias, targetLoopbackPort, expectedAuth }) {
  const seenConnects = [];
  const sockets = new Set();

  const server = net.createServer((client) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));

    let buf = Buffer.alloc(0);
    let stage = 'greeting';
    let upstream;

    const failAndClose = () => {
      try {
        client.destroy();
      } catch {}
    };

    const handleConnectCommand = (pkt) => {
      if (pkt.length < 7) return false;
      const cmd = pkt[1];
      const atyp = pkt[3];
      if (cmd !== 0x01) {
        failAndClose();
        return true;
      }
      let host = '';
      let portOffset = 0;
      if (atyp === 0x03) {
        const len = pkt[4];
        if (pkt.length < 5 + len + 2) return false;
        host = pkt.subarray(5, 5 + len).toString('utf8');
        portOffset = 5 + len;
      } else if (atyp === 0x01) {
        if (pkt.length < 10) return false;
        host = `${pkt[4]}.${pkt[5]}.${pkt[6]}.${pkt[7]}`;
        portOffset = 8;
      } else {
        failAndClose();
        return true;
      }
      const port = pkt.readUInt16BE(portOffset);
      const rest = pkt.subarray(portOffset + 2);
      seenConnects.push({ atyp, host, port });

      const destHost = host === targetHostAlias ? '127.0.0.1' : host;
      const destPort = host === targetHostAlias ? targetLoopbackPort : port;

      stage = 'piped';
      upstream = net.connect(destPort, destHost, () => {
        const reply = Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]);
        client.write(reply);
        if (rest.length > 0) upstream.write(rest);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.on('error', () => failAndClose());
      client.on('error', () => upstream?.destroy());
      return true;
    };

    client.on('data', (chunk) => {
      if (stage === 'piped') return;
      buf = Buffer.concat([buf, chunk]);

      if (stage === 'greeting') {
        if (buf.length < 2) return;
        const nmethods = buf[1];
        if (buf.length < 2 + nmethods) return;
        const methods = buf.subarray(2, 2 + nmethods);
        buf = buf.subarray(2 + nmethods);

        if (expectedAuth) {
          if (!methods.includes(0x02)) {
            client.write(Buffer.from([0x05, 0xff]));
            failAndClose();
            return;
          }
          client.write(Buffer.from([0x05, 0x02]));
          stage = 'auth';
        } else {
          client.write(Buffer.from([0x05, 0x00]));
          stage = 'request';
        }
      }

      if (stage === 'auth') {
        if (buf.length < 2) return;
        const ulen = buf[1];
        if (buf.length < 2 + ulen + 1) return;
        const user = buf.subarray(2, 2 + ulen).toString('utf8');
        const plen = buf[2 + ulen];
        if (buf.length < 3 + ulen + plen) return;
        const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString('utf8');
        buf = buf.subarray(3 + ulen + plen);

        if (user !== expectedAuth.username || pass !== expectedAuth.password) {
          client.write(Buffer.from([0x01, 0x01]));
          failAndClose();
          return;
        }
        client.write(Buffer.from([0x01, 0x00]));
        stage = 'request';
      }

      if (stage === 'request') {
        handleConnectCommand(buf);
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    port: addr.port,
    seenConnects,
    close: () =>
      new Promise((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

test('config & Schemastery volatile unwrapping resolves defaults and validates inputs', () => {
  assert.ok(Config, 'Schemastery Config schema should be exported');
  const box = (val) => ({ get: () => val });
  assert.equal(unwrapVolatile(box('hello')), 'hello');
  assert.equal(unwrapVolatile('plain'), 'plain');

  const plain = readPlainPluginConfig({
    enabled: box(true),
    providerId: box('my-vertex'),
    location: box('us-central1'),
    proxy: box({ enabled: true, url: 'http://user:pass@127.0.0.1:7890' }),
  });
  assert.equal(plain.providerId, 'my-vertex');
  assert.equal(plain.proxy?.url, 'http://user:pass@127.0.0.1:7890');

  const resolved = resolvePluginConfig(plain);
  assert.equal(resolved.providerId, 'my-vertex');
  assert.equal(resolved.location, 'us-central1');
  assert.ok(resolved.models.some((m) => m.id === 'gemini-4-carbon'));
  assert.ok(resolved.models.some((m) => m.id === 'gemini-4-neon'));
  assert.ok(resolved.models.some((m) => m.id === 'gemini-3.8-flash'));
  assert.ok(!resolved.models.some((m) => m.id === 'deepseek-ai/deepseek-v4.1-flash-maas'));
  assert.ok(resolved.models.some((m) => m.id === 'deep-research-preview-04-2026' && m.isAgent));
  assert.ok(resolved.models.some((m) => m.id === 'deep-research-max-preview-04-2026' && m.isAgent));
  assert.ok(!resolved.models.some((m) => m.id === 'gemini-2.5-pro' || m.id === 'deepseek-ai/deepseek-v3.2-maas'));

  assert.throws(() => resolvePluginConfig({ headers: { 'Bad\nHeader': 'val' } }), /invalid header/i);
  assert.throws(
    () => resolvePluginConfig({ models: [{ id: 'dup' }, { id: 'dup' }] }),
    /duplicate model id/i,
  );
  assert.equal(redactProxyUrl('socks5h://alice:secret@proxy.example:1080/'), 'socks5h://***:***@proxy.example:1080');
});

test('proxy parsing, NO_PROXY matching, and env fallback work without mutating globals', () => {
  const socksTarget = parseProxyUrl('socks5h://u%3Asr:p%40ss@127.0.0.1:1080');
  assert.equal(socksTarget.protocol, 'socks5h:');
  assert.equal(socksTarget.hostname, '127.0.0.1');
  assert.equal(socksTarget.port, 1080);
  assert.equal(socksTarget.username, 'u:sr');
  assert.equal(socksTarget.password, 'p@ss');

  assert.throws(() => parseProxyUrl('ftp://127.0.0.1:21'), /Unsupported proxy scheme/i);

  assert.equal(matchesNoProxy('localhost', new URL('https://127.0.0.1:8080/a')), true);
  assert.equal(matchesNoProxy('.internal,*.corp.net:8443', new URL('https://api.internal/v1')), true);
  assert.equal(matchesNoProxy('*.corp.net:8443', new URL('https://ai.corp.net:8443/v1')), true);
  assert.equal(matchesNoProxy('*.corp.net:8443', new URL('https://ai.corp.net:443/v1')), false);

  const policyFromEnv = resolveProxyPolicy(
    { enabled: true, url: '', fallbackToEnv: true },
    (k) => (k === 'HTTPS_PROXY' ? 'http://env-proxy.local:8888' : undefined),
  );
  assert.equal(policyFromEnv.source, 'env');
  assert.equal(policyFromEnv.target?.hostname, 'env-proxy.local');
});

test('ProxyTransportManager routes live HTTP traffic through HTTP proxy without mutating global fetch', async (t) => {
  const originalFetch = globalThis.fetch;
  const upstream = await startUpstreamServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, url: req.url, via: 'upstream' }));
  });
  const proxy = await startHttpProxyServer({
    targetHostAlias: 'vertex-mock.internal',
    targetLoopbackPort: upstream.port,
  });
  const transport = new ProxyTransportManager();
  t.after(async () => {
    await transport.closeAll();
    await proxy.close();
    await upstream.close();
  });

  const policy = resolveProxyPolicy({
    enabled: true,
    url: `http://127.0.0.1:${proxy.port}`,
    fallbackToEnv: false,
  });

  const resp = await transport.fetch(
    'http://vertex-mock.internal:9999/v1beta1/ping?alt=sse',
    { method: 'GET' },
    policy,
  );
  assert.equal(resp.status, 200);
  const body = await resp.json();
  assert.equal(body.ok, true);
  assert.equal(proxy.seenRequests.length, 1);
  assert.equal(globalThis.fetch, originalFetch);
});

test('ProxyTransportManager routes live TCP/HTTP traffic through authenticated SOCKS5h proxy', async (t) => {
  const upstream = await startUpstreamServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, method: req.method, path: req.url }));
  });
  const socks = await startSocks5ProxyServer({
    targetHostAlias: 'socks-vertex.internal',
    targetLoopbackPort: upstream.port,
    expectedAuth: { username: 'dsh', password: 'pw!' },
  });
  const transport = new ProxyTransportManager();
  t.after(async () => {
    await transport.closeAll();
    await socks.close();
    await upstream.close();
  });

  const policy = resolveProxyPolicy({
    enabled: true,
    url: `socks5h://dsh:${encodeURIComponent('pw!')}@127.0.0.1:${socks.port}`,
    fallbackToEnv: false,
  });

  const resp = await transport.fetch(
    'http://socks-vertex.internal:7777/v1/test-socks',
    { method: 'POST', body: '{}' },
    policy,
  );
  assert.equal(resp.status, 200);
  const data = await resp.json();
  assert.equal(data.ok, true);
  assert.equal(data.path, '/v1/test-socks');
  assert.equal(socks.seenConnects.length, 1);
  assert.equal(socks.seenConnects[0].atyp, 0x03); // Remote DNS resolution (socks5h)
  assert.equal(socks.seenConnects[0].host, 'socks-vertex.internal');
});

test('Auth manager handles Service Account JWT via proxy, gcloud ADC (Win/POSIX), Express API Key, and Bearer token', async (t) => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  let oauthHitCount = 0;
  let lastGrantType = '';
  let lastAssertion = '';

  const oauthServer = await startUpstreamServer(async (req, res) => {
    oauthHitCount++;
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    lastGrantType = params.get('grant_type') || '';
    lastAssertion = params.get('assertion') || '';

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ access_token: `tok_${lastGrantType}_${oauthHitCount}`, expires_in: 3600 }));
  });

  const httpProxy = await startHttpProxyServer({
    targetHostAlias: 'oauth-mock.internal',
    targetLoopbackPort: oauthServer.port,
  });
  const transport = new ProxyTransportManager();
  t.after(async () => {
    await transport.closeAll();
    await httpProxy.close();
    await oauthServer.close();
  });

  const proxyPolicy = resolveProxyPolicy({
    enabled: true,
    url: `http://127.0.0.1:${httpProxy.port}`,
    fallbackToEnv: false,
  });

  // 1. Service Account JWT signature + OAuth2 exchange through HTTP proxy + token cache
  const saObj = {
    type: 'service_account',
    project_id: 'demo-proj-123',
    private_key_id: 'kid-1',
    client_email: 'dsh-sa@demo-proj-123.iam.gserviceaccount.com',
    private_key: privatePem,
    token_uri: 'http://oauth-mock.internal:9000/token',
  };
  const jwt = signServiceAccountJwt(saObj, 1_700_000_000);
  const [hdr, pay, sig] = jwt.split('.');
  assert.equal(verify('RSA-SHA256', Buffer.from(`${hdr}.${pay}`), publicKey, Buffer.from(sig, 'base64url')), true);

  const authMgr = new VertexAuthManager();
  const cfg = resolvePluginConfig({ authMode: 'service-account', location: 'global' });
  const saLookup = {
    resolve: async (ref) => (ref === cfg.serviceAccountJsonEnv ? JSON.stringify(saObj) : undefined),
    getEnv: () => undefined,
  };

  const auth1 = await authMgr.resolve(cfg, saLookup, transport, proxyPolicy);
  assert.equal(auth1.method, 'service-account');
  assert.equal(auth1.project, 'demo-proj-123');
  assert.match(auth1.headers.authorization, /^Bearer tok_urn:ietf:params:oauth:grant-type:jwt-bearer_1$/);
  assert.equal(lastGrantType, 'urn:ietf:params:oauth:grant-type:jwt-bearer');
  assert.ok(lastAssertion.length > 50);
  assert.equal(httpProxy.seenRequests.length, 1);

  // Second call hits in-memory token cache (no extra HTTP hit and no RSA JWT re-signing)
  const auth2 = await authMgr.resolve(cfg, saLookup, transport, proxyPolicy);
  assert.equal(auth2.headers.authorization, auth1.headers.authorization);
  assert.equal(oauthHitCount, 1);

  const noSignLookup = {
    resolve: async (ref) =>
      ref === cfg.serviceAccountJsonEnv
        ? JSON.stringify({ ...saObj, private_key: 'INVALID_SHOULD_NOT_SIGN' })
        : undefined,
    getEnv: () => undefined,
  };
  const auth3 = await authMgr.resolve(cfg, noSignLookup, transport, proxyPolicy);
  assert.equal(auth3.headers.authorization, auth1.headers.authorization);
  assert.equal(oauthHitCount, 1);

  // 2. gcloud ADC authorized_user file + Windows %APPDATA%\gcloud resolution
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-vertex-adc-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const adcFile = join(tmpDir, 'adc.json');
  writeFileSync(
    adcFile,
    JSON.stringify({
      type: 'authorized_user',
      client_id: 'cid-123',
      client_secret: 'csec-456',
      refresh_token: '1//refresh-xyz',
      quota_project_id: 'adc-quota-proj',
      token_uri: 'http://oauth-mock.internal:9000/token',
    }),
  );
  const adcCfg = resolvePluginConfig({ authMode: 'adc', adcPath: adcFile, location: 'us-central1' });
  const adcAuth = await authMgr.resolve(
    adcCfg,
    { resolve: async () => undefined, getEnv: () => undefined },
    transport,
    proxyPolicy,
  );
  assert.equal(adcAuth.method, 'adc');
  assert.equal(adcAuth.project, 'adc-quota-proj');
  assert.equal(adcAuth.headers['x-goog-user-project'], 'adc-quota-proj');
  assert.match(adcAuth.headers.authorization, /^Bearer tok_refresh_token_2$/);

  const winPaths = candidateAdcPaths(undefined, (k) =>
    k === 'APPDATA' ? 'C:\\Users\\Alice\\AppData\\Roaming' : undefined,
  );
  assert.ok(winPaths[0].includes('AppData\\Roaming\\gcloud\\application_default_credentials.json') || winPaths[0].includes('AppData/Roaming/gcloud/application_default_credentials.json'));

  const detected = detectVertexEnvironment({ adcPath: adcFile, serviceAccountPath: '' }, () => undefined);
  assert.equal(detected.adcPathDetected, adcFile);

  // 3. Vertex Express Mode API Key
  const keyCfg = resolvePluginConfig({ authMode: 'api-key' });
  const keyAuth = await authMgr.resolve(
    keyCfg,
    { resolve: async (r) => (r === keyCfg.apiKeyEnv ? 'AQ.Ab8R_test_key_value' : undefined), getEnv: () => undefined },
    transport,
    proxyPolicy,
  );
  assert.equal(keyAuth.method, 'api-key');
  assert.equal(keyAuth.headers['x-goog-api-key'], 'AQ.Ab8R_test_key_value');
  assert.equal(keyAuth.headers.authorization, undefined);

  // 4. Direct OAuth2 Bearer Access Token
  const tokCfg = resolvePluginConfig({ authMode: 'access-token', project: 'direct-proj' });
  const directAuth = await authMgr.resolve(
    tokCfg,
    { resolve: async (r) => (r === tokCfg.accessTokenEnv ? 'Bearer ya29.direct-token' : undefined), getEnv: () => undefined },
    transport,
    proxyPolicy,
  );
  assert.equal(directAuth.method, 'access-token');
  assert.equal(directAuth.headers.authorization, 'Bearer ya29.direct-token');
});

test('endpoint resolution and request conversion preserve Agent calls, MaaS tools, images, and thoughtSignature', async () => {
  const cfg = resolvePluginConfig({ project: 'p1', location: 'global' });
  const oauthAuth = { method: 'service-account', project: 'p1', location: 'global', headers: { authorization: 'Bearer x' }, label: 'sa' };
  const apiKeyAuth = { method: 'api-key', location: 'global', headers: { 'x-goog-api-key': 'k' }, label: 'key' };

  assert.equal(
    resolveEffectiveApiMode({ routeApiMode: 'auto', modelId: 'gemini-4-carbon', hasProjectLocation: true, authMethod: 'service-account' }),
    'interactions',
  );
  assert.equal(
    resolveEffectiveApiMode({ routeApiMode: 'auto', modelId: 'gemini-4-carbon', hasProjectLocation: false, authMethod: 'api-key' }),
    'generate-content',
  );
  assert.equal(
    resolveEffectiveApiMode({ routeApiMode: 'auto', modelId: 'deepseek-ai/deepseek-v4.1-flash-maas', hasProjectLocation: true, authMethod: 'service-account' }),
    'openapi',
  );
  assert.equal(
    resolveEffectiveApiMode({ routeApiMode: 'auto', modelId: 'zai-org/glm-5-maas', hasProjectLocation: true, authMethod: 'service-account' }),
    'openapi',
  );
  assert.equal(
    resolveEffectiveApiMode({ routeApiMode: 'auto', modelId: 'agent:researcher', hasProjectLocation: true, authMethod: 'service-account' }),
    'interactions',
  );

  assert.equal(
    buildEndpointUrl('interactions', 'gemini-4-carbon', cfg, oauthAuth),
    'https://aiplatform.googleapis.com/v1beta1/projects/p1/locations/global/interactions',
  );
  assert.equal(
    buildEndpointUrl('openapi', 'deepseek-ai/deepseek-v4.1-flash-maas', resolvePluginConfig({ project: 'p1', location: 'us-central1' }), oauthAuth),
    'https://us-central1-aiplatform.googleapis.com/v1/projects/p1/locations/us-central1/endpoints/openapi/chat/completions',
  );
  assert.equal(
    buildEndpointUrl('generate-content', 'gemini-3.8-flash', cfg, apiKeyAuth),
    'https://aiplatform.googleapis.com/v1beta1/publishers/google/models/gemini-3.8-flash:streamGenerateContent?alt=sse',
  );

  const imgRef = {
    attachmentId: 'att-img-1',
    mediaType: 'image/png',
    fileName: 'screen.png',
    width: 100,
    height: 100,
  };
  const fakeCallId = brandString('call_weather_1');

  const SIG_THOUGHT = Buffer.from('sig-thought-1').toString('base64');
  const SIG_TOOL = Buffer.from('sig-tool-2').toString('base64');

  const options = {
    provider: 'vertexai',
    model: 'gemini-4-carbon',
    system: 'You are concise.',
    tools: [
      {
        name: 'get_weather',
        description: 'Get weather by city',
        parameters: {
          $schema: 'http://json-schema.org/draft-07/schema#',
          type: 'object',
          additionalProperties: false,
          properties: { city: { type: 'string' } },
          required: ['city'],
        },
      },
    ],
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Check weather & image' },
          { type: 'image', attachment: imgRef },
        ],
      },
      {
        role: 'assistant',
        source: {
          kind: 'model',
          provider: 'vertexai',
          model: 'gemini-4-carbon',
          replayState: {
            response: { kind: 'dsh-vertex', version: 1, provider: 'vertexai', model: 'gemini-4-carbon' },
            blocks: [
              { type: 'reasoning', thoughtSignature: SIG_THOUGHT },
              { type: 'tool-call', thoughtSignature: SIG_TOOL },
            ],
          },
        },
        content: [
          { type: 'reasoning', text: 'I should inspect weather first.' },
          { type: 'tool-call', id: fakeCallId, name: 'get_weather', arguments: '{"city":"Tokyo"}' },
        ],
      },
      {
        role: 'tool',
        source: { kind: 'tool', callId: fakeCallId },
        toolCallId: fakeCallId,
        content: [{ type: 'text', text: '{"tempC":22}' }],
      },
    ],
  };

  const prep = await prepareRequestContext(options, cfg, true, {
    attachments: {
      readImageRequest: async () => ({
        mediaType: 'image/png',
        data: Uint8Array.from([137, 80, 78, 71]),
        bytes: 4,
        width: 100,
        height: 100,
      }),
    },
    resolveImageAccess: () => ({ workspacePath: '/tmp/screen.png' }),
  });

  const withModel = (model, extra = {}) => ({
    ...options,
    ...extra,
    model,
    messages: options.messages.map((m) =>
      m.role === 'assistant'
        ? {
            ...m,
            source: {
              ...m.source,
              model,
              replayState: {
                ...m.source.replayState,
                response: { ...m.source.replayState.response, model },
              },
            },
          }
        : m,
    ),
  });

  // Interactions payload (`gemini-4-*` uses steps-based `step_list` instead of `turn_list`)
  const argonOpts = withModel('gemini-4-argon', { reasoningEffort: 'minimal' });
  const argonBody = buildInteractionsPayload(argonOpts, { ...prep, messages: argonOpts.messages }, cfg);
  assert.equal(argonBody.model, 'gemini-4-argon');
  assert.equal(argonBody.system_instruction, 'You are concise.');
  assert.equal(argonBody.store, false);
  assert.equal(argonBody.stream, true);
  assert.equal(argonBody.generation_config.thinking_level, 'low'); // Gemini 4 clamps minimal -> low
  assert.ok(Array.isArray(argonBody.input));
  assert.equal(argonBody.input.some((s) => 'role' in s), false);
  assert.equal(argonBody.input[0].type, 'user_input');
  assert.ok(argonBody.input.some((s) => s.type === 'thought' && s.signature === SIG_THOUGHT));
  assert.ok(argonBody.input.some((s) => s.type === 'function_call' && s.name === 'get_weather' && s.signature === SIG_TOOL));
  const fnResultStep = argonBody.input.find((s) => s.type === 'function_result');
  assert.ok(fnResultStep);
  assert.equal(fnResultStep.name, 'get_weather');
  assert.deepEqual(fnResultStep.result, [{ type: 'text', text: '{"tempC":22}' }]);

  // `gemini-4-hydrogen` and `gemini-4-neon` support both `xhigh` and legacy `max` -> `xhigh` / `XHIGH`; `gemini-4-carbon` clamps to `high` / `HIGH`
  for (const xhighModel of ['gemini-4-hydrogen', 'gemini-4-neon']) {
    for (const reqEffort of ['xhigh', 'max']) {
      const xhighOpts = withModel(xhighModel, { reasoningEffort: reqEffort });
      const xhighPrep = { ...prep, messages: xhighOpts.messages };
      const xhighBody = buildInteractionsPayload(xhighOpts, xhighPrep, cfg);
      assert.equal(xhighBody.generation_config.thinking_level, 'xhigh');
      const xhighGcBody = buildGenerateContentPayload(xhighOpts, xhighPrep, cfg);
      assert.equal(xhighGcBody.generationConfig.thinkingConfig.thinkingLevel, 'XHIGH');
    }
  }
  const carbonMaxOpts = withModel('gemini-4-carbon', { reasoningEffort: 'xhigh' });
  const carbonMaxPrep = { ...prep, messages: carbonMaxOpts.messages };
  assert.equal(buildInteractionsPayload(carbonMaxOpts, carbonMaxPrep, cfg).generation_config.thinking_level, 'high');
  assert.equal(buildGenerateContentPayload(carbonMaxOpts, carbonMaxPrep, cfg).generationConfig.thinkingConfig.thinkingLevel, 'HIGH');

  // Official thinking-level clamping prevents 400 errors on models with narrower supported sets
  const flash38Min = withModel('gemini-3.8-flash', { reasoningEffort: 'minimal' });
  assert.equal(buildInteractionsPayload(flash38Min, { ...prep, messages: flash38Min.messages }, cfg).generation_config.thinking_level, 'low');
  assert.equal(buildGenerateContentPayload(flash38Min, { ...prep, messages: flash38Min.messages }, cfg).generationConfig.thinkingConfig.thinkingLevel, 'LOW');

  const pro3Med = withModel('gemini-3-pro-preview', { reasoningEffort: 'medium' });
  assert.equal(buildInteractionsPayload(pro3Med, { ...prep, messages: pro3Med.messages }, cfg).generation_config.thinking_level, 'high');
  assert.equal(buildGenerateContentPayload(pro3Med, { ...prep, messages: pro3Med.messages }, cfg).generationConfig.thinkingConfig.thinkingLevel, 'HIGH');

  const liteImgLow = withModel('gemini-3.1-flash-lite-image', { reasoningEffort: 'low' });
  assert.equal(buildGenerateContentPayload(liteImgLow, { ...prep, messages: liteImgLow.messages }, cfg).generationConfig.thinkingConfig.thinkingLevel, 'MINIMAL');
  const liteImgMed = withModel('gemini-3.1-flash-lite-image', { reasoningEffort: 'medium' });
  assert.equal(buildGenerateContentPayload(liteImgMed, { ...prep, messages: liteImgMed.messages }, cfg).generationConfig.thinkingConfig.thinkingLevel, 'HIGH');
  const proImgMin = withModel('gemini-3-pro-image', { reasoningEffort: 'minimal' });
  assert.equal(buildGenerateContentPayload(proImgMin, { ...prep, messages: proImgMin.messages }, cfg).generationConfig.thinkingConfig.thinkingLevel, 'HIGH');

  // `'off'` effort never omits `thinking_level` on Gemini 3/4 (which would fall back to server-default high),
  // suppresses thought summaries / thoughts, and uses lowest valid wire setting across all model families
  const offCfg = resolvePluginConfig({
    project: 'p1',
    location: 'global',
    interactions: { thinkingSummaries: true },
  });
  for (const lowOffModel of ['gemini-4-neon', 'gemini-4-carbon', 'gemini-3.8-flash', 'gemini-3.1-pro-preview']) {
    const offOpts = withModel(lowOffModel, { reasoningEffort: 'off' });
    const offPrep = { ...prep, messages: offOpts.messages };
    const offInt = buildInteractionsPayload(offOpts, offPrep, offCfg);
    assert.equal(offInt.generation_config.thinking_level, 'low');
    assert.equal(offInt.generation_config.thinking_summaries, 'none');
  }
  const liteOffOpts = withModel('gemini-3.1-flash-lite', { reasoningEffort: 'off' });
  const liteOffPrep = { ...prep, messages: liteOffOpts.messages };
  const liteOffInt = buildInteractionsPayload(liteOffOpts, liteOffPrep, offCfg);
  assert.equal(liteOffInt.generation_config.thinking_level, 'minimal');
  assert.equal(liteOffInt.generation_config.thinking_summaries, 'none');

  const g25OffOpts = withModel('gemini-2.5-flash', { reasoningEffort: 'off' });
  const g25OffPrep = { ...prep, messages: g25OffOpts.messages };
  const g25OffInt = buildInteractionsPayload(g25OffOpts, g25OffPrep, offCfg);
  assert.equal(g25OffInt.generation_config.thinking_level, undefined);
  assert.equal(g25OffInt.generation_config.thinking_summaries, 'none');

  for (const gcLowOffModel of ['gemini-4-neon', 'gemini-3.8-flash']) {
    const offOpts = withModel(gcLowOffModel, { reasoningEffort: 'off' });
    const offGc = buildGenerateContentPayload(offOpts, { ...prep, messages: offOpts.messages }, offCfg);
    assert.deepEqual(offGc.generationConfig.thinkingConfig, { includeThoughts: false, thinkingLevel: 'LOW' });
  }
  for (const gcMinOffModel of ['gemini-3.1-flash-lite', 'gemini-nano-banana-2.1']) {
    const offOpts = withModel(gcMinOffModel, { reasoningEffort: 'off' });
    const offGc = buildGenerateContentPayload(offOpts, { ...prep, messages: offOpts.messages }, offCfg);
    assert.deepEqual(offGc.generationConfig.thinkingConfig, { includeThoughts: false, thinkingLevel: 'MINIMAL' });
  }
  const proImgOffOpts = withModel('gemini-3-pro-image', { reasoningEffort: 'off' });
  assert.deepEqual(
    buildGenerateContentPayload(proImgOffOpts, { ...prep, messages: proImgOffOpts.messages }, offCfg).generationConfig.thinkingConfig,
    { includeThoughts: false, thinkingLevel: 'HIGH' },
  );
  assert.deepEqual(
    buildGenerateContentPayload(g25OffOpts, g25OffPrep, offCfg).generationConfig.thinkingConfig,
    { includeThoughts: false, thinkingBudget: 0 },
  );
  const g25ProOffOpts = withModel('gemini-2.5-pro', { reasoningEffort: 'off' });
  assert.deepEqual(
    buildGenerateContentPayload(g25ProOffOpts, { ...prep, messages: g25ProOffOpts.messages }, offCfg).generationConfig.thinkingConfig,
    { includeThoughts: false, thinkingBudget: 128 },
  );
  const maasOffOpts = withModel('deepseek-ai/deepseek-v4.1-flash-maas', { reasoningEffort: 'off' });
  const maasOffBody = buildOpenAICompatPayload(maasOffOpts, { ...prep, messages: maasOffOpts.messages }, offCfg);
  assert.equal(maasOffBody.reasoning_effort, undefined);

  // Legacy model still uses `turn_list` by default
  const legacyOpts = withModel('gemini-3.1-pro-preview');
  const legacyTurnsBody = buildInteractionsPayload(
    legacyOpts,
    { ...prep, messages: legacyOpts.messages },
    cfg,
  );
  const modelTurn = legacyTurnsBody.input.find((t) => t.role === 'model');
  assert.ok(modelTurn.content.some((p) => p.type === 'thought' && p.signature === SIG_THOUGHT));
  assert.ok(modelTurn.content.some((p) => p.type === 'function_call' && p.name === 'get_weather'));

  // Managed Deep Research Agent payload (`background: true` + `store: true`)
  const deepResearchPayload = buildInteractionsPayload(
    { ...options, model: 'deep-research-preview-04-2026' },
    prep,
    cfg,
    { id: 'deep-research-preview-04-2026', isAgent: true },
  );
  assert.equal(deepResearchPayload.agent, 'deep-research-preview-04-2026');
  assert.equal(deepResearchPayload.background, true);
  assert.equal(deepResearchPayload.store, true);
  assert.equal(deepResearchPayload.generation_config, undefined);

  // Generic Vertex Agent payload (`agent:` prefix) preserves stateless default store=false
  const customAgentPayload = buildInteractionsPayload(
    { ...options, model: 'agent:enterprise-researcher' },
    prep,
    cfg,
    { id: 'enterprise-researcher', isAgent: true },
  );
  assert.equal(customAgentPayload.agent, 'enterprise-researcher');
  assert.equal(customAgentPayload.background, undefined);
  assert.equal(customAgentPayload.store, false);

  // Native GenerateContent payload preserves thoughtSignature and sanitizes JSON Schema meta keys
  const gcBody = buildGenerateContentPayload(options, prep, cfg);
  assert.equal(gcBody.systemInstruction.parts[0].text, 'You are concise.');
  assert.equal(gcBody.tools[0].functionDeclarations[0].parametersJsonSchema.$schema, undefined);
  const gcModelTurn = gcBody.contents.find((c) => c.role === 'model');
  assert.equal(gcModelTurn.parts[0].thoughtSignature, SIG_THOUGHT);
  assert.equal(gcModelTurn.parts[1].thoughtSignature, SIG_TOOL);

  // OpenAI-compat MaaS payload
  const maasBody = buildOpenAICompatPayload(
    { ...options, model: 'deepseek-ai/deepseek-v4.1-flash-maas' },
    prep,
    cfg,
  );
  assert.equal(maasBody.model, 'deepseek-ai/deepseek-v4.1-flash-maas');
  assert.equal(maasBody.messages[0].role, 'system');
  assert.ok(maasBody.messages.some((m) => m.role === 'tool' && m.tool_call_id === fakeCallId));
});

test('SSE stream translators work end-to-end across Interactions, GenerateContent, and OpenAI MaaS', async (t) => {
  const SIG_FINAL = Buffer.from('sig-final').toString('base64');
  const GC_SIG = Buffer.from('gc-sig-1').toString('base64');

  const seenInteractionsRequests = [];
  const upstream = await startUpstreamServer(async (req, res) => {
    const reqChunks = [];
    for await (const chunk of req) reqChunks.push(chunk);
    const reqText = Buffer.concat(reqChunks).toString('utf8');

    if (req.url.endsWith('/interactions')) {
      const parsedBody = reqText ? JSON.parse(reqText) : {};
      seenInteractionsRequests.push(parsedBody);
      const isStepList =
        Array.isArray(parsedBody.input) &&
        parsedBody.input.every((s) => s && typeof s === 'object' && !('role' in s));

      if ((parsedBody.model === 'gemini-4-argon' || parsedBody.model === 'gemini-steps-auto-probe') && !isStepList) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              status: 'INVALID_ARGUMENT',
              message: 'When using the steps-based API version, use step_list input format instead of turn_list.',
            },
          }),
        );
        return;
      }

      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (isStepList) {
        res.write('data: {"event_type":"interaction.created","interaction":{"id":"int_step_456","status":"in_progress"}}\n\n');
        res.write('data: {"event_type":"step.start","index":0,"step":{"type":"thought"}}\n\n');
        res.write('data: {"event_type":"step.delta","index":0,"delta":{"type":"thought_summary","content":{"type":"text","text":"Step thinking..."}}}\n\n');
        res.write('data: {"event_type":"step.stop","index":0}\n\n');
        res.write('data: {"event_type":"step.start","index":1,"step":{"type":"model_output"}}\n\n');
        res.write('data: {"event_type":"step.delta","index":1,"delta":{"type":"text","text":"Hello Argon steps"}}\n\n');
        res.write(`data: {"event_type":"step.delta","index":1,"delta":{"type":"thought_signature","signature":"${SIG_FINAL}"}}\n\n`);
        res.write('data: {"event_type":"step.stop","index":1}\n\n');
        res.write('data: {"event_type":"step.start","index":2,"step":{"type":"function_call","id":"fc_step_1","name":"lookup","arguments":{}}}\n\n');
        res.write('data: {"event_type":"step.delta","index":2,"delta":{"type":"arguments","partial_arguments":"{\\"q\\":\\""}}\n\n');
        res.write('data: {"event_type":"step.delta","index":2,"delta":{"type":"arguments","partial_arguments":"steps\\"}"}}\n\n');
        res.write('data: {"event_type":"step.stop","index":2}\n\n');
        res.write('data: {"event_type":"interaction.completed","interaction":{"id":"int_step_456","status":"requires_action","usage":{"total_input_tokens":15,"total_output_tokens":9,"total_thought_tokens":4}}}\n\n');
      } else {
        res.write('data: {"event_type":"interaction.start","interaction":{"id":"int_123"}}\n\n');
        res.write('data: {"event_type":"content.start","index":0,"content":{"type":"thought"}}\n\n');
        res.write('data: {"event_type":"content.delta","index":0,"delta":{"type":"thought_summary","content":{"text":"Thinking..."}}}\n\n');
        res.write('data: {"event_type":"content.stop","index":0}\n\n');
        res.write('data: {"event_type":"content.start","index":1,"content":{"type":"text"}}\n\n');
        res.write('data: {"event_type":"content.delta","index":1,"delta":{"type":"text","text":"Hello Vertex"}}\n\n');
        res.write(`data: {"event_type":"content.delta","index":1,"delta":{"type":"thought_signature","signature":"${SIG_FINAL}"}}\n\n`);
        res.write('data: {"event_type":"content.stop","index":1}\n\n');
        res.write('data: {"event_type":"interaction.complete","interaction":{"id":"int_123","status":"completed","usage":{"total_input_tokens":12,"total_output_tokens":7,"total_thought_tokens":3}}}\n\n');
      }
      res.end();
      return;
    }

    if (req.url.includes(':streamGenerateContent')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: {"candidates":[{"content":{"parts":[{"text":"GC plan","thought":true,"thoughtSignature":"${GC_SIG}"},{"functionCall":{"id":"fc_1","name":"lookup","args":{"q":"dsh"}}}]}}]}\n\n`);
      res.write('data: {"candidates":[{"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":9,"candidatesTokenCount":4,"thoughtsTokenCount":2}}\n\n');
      res.end();
      return;
    }

    if (req.url.endsWith('/chat/completions')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"index":0,"delta":{"reasoning_content":"DeepSeek trace"}}]}\n\n');
      res.write('data: {"choices":[{"index":0,"delta":{"content":"DeepSeek answer"},"finish_reason":"stop"}],"usage":{"prompt_tokens":15,"completion_tokens":8}}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3' });
    res.end(JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED', message: 'Rate limited' } }));
  });

  const proxy = await startHttpProxyServer({
    targetHostAlias: 'vertex-stream.internal',
    targetLoopbackPort: upstream.port,
  });
  const transport = new ProxyTransportManager();
  t.after(async () => {
    await transport.closeAll();
    await proxy.close();
    await upstream.close();
  });

  const cfg = resolvePluginConfig({
    project: 'p1',
    location: 'global',
    baseURL: 'http://vertex-stream.internal:9100/v1beta1',
    proxy: { enabled: true, url: `http://127.0.0.1:${proxy.port}`, fallbackToEnv: false },
  });
  const policy = resolveProxyPolicy(cfg.proxy);
  const auth = { method: 'service-account', project: 'p1', location: 'global', headers: { authorization: 'Bearer test' }, label: 'sa' };

  const collectChunks = async (mode, model) => {
    const opts = {
      provider: 'vertexai',
      model,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    };
    const prep = await prepareRequestContext(opts, cfg, true, {
      attachments: undefined,
      resolveImageAccess: () => undefined,
    });
    const out = [];
    for await (const chunk of executeVertexStream({ mode, options: opts, prep, config: cfg, auth, transport, proxyPolicy: policy })) {
      out.push(chunk);
    }
    return out;
  };

  // 1a. Legacy turns-based Interactions SSE
  const iChunks = await collectChunks('interactions', 'gemini-3.1-pro-preview');
  const iUsage = iChunks.find((c) => c.type === 'usage');
  const iFinish = iChunks.find((c) => c.type === 'finish');
  assert.ok(iUsage);
  assert.ok(iFinish);
  assert.equal(iUsage.usage.inputTokens, 12);
  assert.equal(iUsage.usage.reasoningTokens, 3);
  assert.equal(iFinish.reason.kind, 'stop');
  assert.equal(iFinish.replayState.response.interactionId, 'int_123');
  assert.equal(iFinish.replayState.blocks[1].thoughtSignature, SIG_FINAL);

  // 1b. Gemini 4 Argon sends `step_list` immediately (zero 400 retry) and parses `step.*` SSE
  const reqCountBeforeArgon = seenInteractionsRequests.length;
  const sChunks = await collectChunks('interactions', 'gemini-4-argon');
  assert.equal(seenInteractionsRequests.length - reqCountBeforeArgon, 1);
  assert.equal(seenInteractionsRequests[reqCountBeforeArgon].input[0].type, 'user_input');
  const sUsage = sChunks.find((c) => c.type === 'usage');
  const sFinish = sChunks.find((c) => c.type === 'finish');
  const sToolEnd = sChunks.find((c) => c.type === 'block-end' && c.block.type === 'tool-call');
  assert.equal(sUsage.usage.inputTokens, 15);
  assert.equal(sUsage.usage.outputTokens, 13); // 9 output + 4 thought
  assert.equal(sUsage.usage.reasoningTokens, 4);
  assert.ok(sToolEnd && sToolEnd.block.arguments === '{"q":"steps"}');
  assert.equal(sFinish.reason.kind, 'tool-calls');
  assert.equal(sFinish.replayState.response.interactionId, 'int_step_456');
  assert.equal(sFinish.replayState.blocks[1].thoughtSignature, SIG_FINAL);

  // 1c. 400 auto-adaptation switches `turn_list` -> `step_list`, retries once, and caches format
  const countBeforeAuto = seenInteractionsRequests.length;
  const autoChunks = await collectChunks('interactions', 'gemini-steps-auto-probe');
  assert.equal(seenInteractionsRequests.length - countBeforeAuto, 2); // first 400 + immediate step_list retry
  assert.ok(autoChunks.some((c) => c.type === 'finish'));
  const countSecondAuto = seenInteractionsRequests.length;
  await collectChunks('interactions', 'gemini-steps-auto-probe');
  assert.equal(seenInteractionsRequests.length - countSecondAuto, 1); // cached step_list -> 1 request only

  // 2. GenerateContent SSE
  const gChunks = await collectChunks('generate-content', 'gemini-3.8-flash');
  const gUsage = gChunks.find((c) => c.type === 'usage');
  const gFinish = gChunks.find((c) => c.type === 'finish');
  assert.ok(gUsage);
  assert.ok(gFinish);
  assert.equal(gFinish.reason.kind, 'tool-calls');
  assert.ok(gChunks.some((c) => c.type === 'tool-call-delta' && c.name === 'lookup'));
  assert.equal(gFinish.replayState.blocks[0].thoughtSignature, GC_SIG);

  // 3. OpenAI MaaS SSE
  const oChunks = await collectChunks('openapi', 'deepseek-ai/deepseek-v4.1-flash-maas');
  assert.ok(oChunks.some((c) => c.type === 'reasoning-delta' && c.text === 'DeepSeek trace'));
  assert.ok(oChunks.some((c) => c.type === 'text-delta' && c.text === 'DeepSeek answer'));
  const oUsage = oChunks.find((c) => c.type === 'usage');
  const oFinish = oChunks.find((c) => c.type === 'finish');
  assert.ok(oUsage && oFinish);
  assert.equal(oUsage.usage.outputTokens, 8);
});

test('host plugin lifecycle registers adapter, fenced HTTP routes, usage tracking, and sidebar/main panels', async (t) => {
  const testDshHome = mkdtempSync(join(tmpdir(), 'dsh-vertex-home-'));
  t.after(() => rmSync(testDshHome, { recursive: true, force: true }));

  const upstream = await startUpstreamServer((req, res) => {
    if (req.url.includes(':streamGenerateContent')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"candidates":[{"content":{"parts":[{"text":"Stream reply"}]}}]}\n\n');
      res.write('data: {"candidates":[{"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":100,"candidatesTokenCount":40,"thoughtsTokenCount":10}}\n\n');
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        publisherModels: [{ name: 'publishers/google/models/gemini-4-carbon', displayName: 'Gemini 4 Carbon', inputTokenLimit: 1048576 }],
      }),
    );
  });
  const proxy = await startHttpProxyServer({
    targetHostAlias: 'host-probe.internal',
    targetLoopbackPort: upstream.port,
  });

  const disposes = [];
  const events = new Map();
  const credentialsStore = new Map();
  const httpRoutes = [];
  let registeredAdapter = null;
  let configurableProviders = [];
  let settingsState = {
    enabled: true,
    providerId: 'vertexai',
    displayName: 'Vertex AI Test',
    authMode: 'api-key',
    baseURL: 'http://host-probe.internal:9200/v1beta1',
    proxy: { enabled: true, url: `http://127.0.0.1:${proxy.port}`, fallbackToEnv: false },
  };
  let revision = 1;
  let rejectRequests = false;

  const mockSettings = {
    configure: () => () => {},
    describe: () => [{ ns: 'vertex', writable: true, revision }],
    update: async (_id, patch, expectedRev) => {
      if (expectedRev !== undefined && expectedRev !== revision) {
        const err = new Error('Revision mismatch');
        err.code = 'SETTINGS_CONFLICT';
        throw err;
      }
      settingsState = { ...settingsState, ...patch };
      Object.assign(rawBoxedConfig, settingsState);
      revision += 1;
    },
  };

  const refKey = (ref) => (typeof ref === 'string' ? ref : JSON.stringify(ref));
  const mockCredentials = {
    describe: async (ref) => {
      const val = credentialsStore.get(refKey(ref));
      return { configured: Boolean(val), writable: true, source: val ? 'store' : undefined, masked: val ? '***masked' : undefined };
    },
    resolve: async (ref) => {
      const val = credentialsStore.get(refKey(ref));
      return val ? { value: val } : undefined;
    },
    set: async (ref, val) => {
      credentialsStore.set(refKey(ref), val);
    },
    unset: async (ref) => {
      credentialsStore.delete(refKey(ref));
    },
  };

  const rawBoxedConfig = { ...settingsState };

  const mockCtx = {
    fiber: { entry: { options: { id: 'vertex' } } },
    llm: {
      registerConfigurableProviders: (list) => {
        configurableProviders = [...list];
        return {
          replace: (next) => {
            configurableProviders = [...next];
          },
          dispose: () => {},
        };
      },
      registerAdapter: (_prov, adapter) => {
        registeredAdapter = adapter;
        return {
          replace: () => {},
          dispose: () => {},
        };
      },
      registerModelDiscovery: () => () => {},
    },
    get: (svc) => {
      if (svc === 'credentials') return mockCredentials;
      if (svc === 'settings') return mockSettings;
      if (svc === 'attachments') return undefined;
      if (svc === 'launchEnvironment') {
        return {
          get: (k) => (k === 'DSH_HOME' ? { value: testDshHome } : undefined),
          list: () => [],
          onChanged: () => () => {},
        };
      }
      if (svc === 'connection') {
        return {
          requestRejection: () => (rejectRequests ? { status: 401, message: 'Unauthorized origin' } : undefined),
        };
      }
      return undefined;
    },
    inject: (_deps, fn) => {
      const services = {
        settings: mockSettings,
        webServer: {
          register: (route) => {
            httpRoutes.push(route);
            return () => {};
          },
        },
        launchEnvironment: {
          get: (k) => (k === 'DSH_HOME' ? { value: testDshHome } : undefined),
          list: () => [],
          onChanged: () => () => {},
        },
      };
      const child = {
        ...mockCtx,
        ...services,
        effect: (factory) => {
          const d = factory();
          if (typeof d === 'function') disposes.push(d);
        },
      };
      fn(child);
    },
    on: (ev, cb) => {
      events.set(ev, cb);
      return () => events.delete(ev);
    },
    emit: () => false,
    effect: (factory) => {
      const d = factory();
      if (typeof d === 'function') disposes.push(d);
    },
  };

  t.after(async () => {
    for (const d of disposes.reverse()) {
      await d();
    }
    await proxy.close();
    await upstream.close();
  });

  apply(mockCtx, rawBoxedConfig);
  assert.ok(registeredAdapter instanceof VertexLlmAdapter);
  assert.equal(configurableProviders[0].provider, 'vertexai');
  assert.equal(httpRoutes.length, 1);

  // Spin up local test server delegating to the registered webServer route handler
  const uiApiServer = await startUpstreamServer((req, res) => {
    httpRoutes[0].handler(req, res);
  });
  t.after(() => uiApiServer.close());

  const apiBase = `http://127.0.0.1:${uiApiServer.port}`;

  // Security fence rejects disallowed requests
  rejectRequests = true;
  const blockedRes = await fetch(`${apiBase}/vertex/api/state`);
  assert.equal(blockedRes.status, 401);
  rejectRequests = false;

  // Save API Key secret & safetySettings -> verify masked in state response, round-tripped, and NEVER plaintext leaked
  const saveRes = await fetch(`${apiBase}/vertex/api/save`, {
    method: 'POST',
    body: JSON.stringify({
      configPatch: {
        ...settingsState,
        location: 'us-central1',
        safetySettings: {
          harassment: 'BLOCK_NONE',
          hateSpeech: 'BLOCK_ONLY_HIGH',
          sexuallyExplicit: 'OFF',
          dangerousContent: 'BLOCK_NONE',
        },
      },
      secrets: { apiKey: 'AQ.Ab8R_super_secret_12345' },
      expectedRevision: 1,
    }),
  });
  assert.equal(saveRes.status, 200);
  const savedPayload = await saveRes.json();
  assert.equal(savedPayload.ok, true);
  assert.equal(savedPayload.state.config.location, 'us-central1');
  assert.deepEqual(savedPayload.state.config.safetySettings, {
    harassment: 'BLOCK_NONE',
    hateSpeech: 'BLOCK_ONLY_HIGH',
    sexuallyExplicit: 'OFF',
    dangerousContent: 'BLOCK_NONE',
    civicIntegrity: 'DEFAULT',
  });
  assert.equal(savedPayload.state.credentials.apiKey.configured, true);
  assert.equal(JSON.stringify(savedPayload).includes('super_secret'), false);

  const stateResCheck = await fetch(`${apiBase}/vertex/api/state`);
  const stateCheckJson = await stateResCheck.json();
  assert.deepEqual(stateCheckJson.state.config.safetySettings, savedPayload.state.config.safetySettings);

  // Optimistic locking conflict check (stale expectedRevision=1 returns 409)
  const conflictRes = await fetch(`${apiBase}/vertex/api/save`, {
    method: 'POST',
    body: JSON.stringify({ configPatch: settingsState, expectedRevision: 1 }),
  });
  assert.equal(conflictRes.status, 409);

  // Live connection test & discover through proxy
  const testRes = await fetch(`${apiBase}/vertex/api/test`, {
    method: 'POST',
    body: JSON.stringify({ modelId: 'gemini-3.8-flash' }),
  });
  const testPayload = await testRes.json();
  assert.equal(testPayload.ok, true);
  assert.equal(testPayload.authMethod, 'api-key');
  assert.match(testPayload.proxyUsed, /http:\/\/127\.0\.0\.1:/);

  const discoverRes = await fetch(`${apiBase}/vertex/api/discover`, { method: 'POST', body: '{}' });
  const discoverPayload = await discoverRes.json();
  assert.equal(discoverPayload.ok, true);
  assert.ok(discoverPayload.models.some((m) => m.id === 'gemini-4-carbon'));

  // Verify Gemini 4 / 3.8 reasoning effort & agent metadata resolution via adapter
  const resolvedCarbon = await registeredAdapter.resolveModel('vertexai', 'gemini-4-carbon');
  assert.deepEqual(
    resolvedCarbon.reasoning?.efforts.map((e) => e.id),
    ['off', 'low', 'medium', 'high'],
  );
  const resolvedHydrogen = await registeredAdapter.resolveModel('vertexai', 'gemini-4-hydrogen');
  assert.deepEqual(
    resolvedHydrogen.reasoning?.efforts.map((e) => e.id),
    ['off', 'low', 'medium', 'high', 'xhigh'],
  );
  assert.equal(resolvedHydrogen.reasoning?.defaultEffort, 'high');
  const resolvedNeon = await registeredAdapter.resolveModel('vertexai', 'gemini-4-neon');
  assert.deepEqual(
    resolvedNeon.reasoning?.efforts.map((e) => e.id),
    ['off', 'low', 'medium', 'high', 'xhigh'],
  );
  assert.equal(resolvedNeon.reasoning?.defaultEffort, 'high');
  const resolvedFlash38 = await registeredAdapter.resolveModel('vertexai', 'gemini-3.8-flash');
  assert.deepEqual(
    resolvedFlash38.reasoning?.efforts.map((e) => e.id),
    ['off', 'low', 'medium', 'high'],
  );
  assert.equal(resolvedFlash38.reasoning?.defaultEffort, 'medium');
  const resolvedPro31 = await registeredAdapter.resolveModel('vertexai', 'gemini-3.1-pro-preview');
  assert.deepEqual(
    resolvedPro31.reasoning?.efforts.map((e) => e.id),
    ['off', 'low', 'medium', 'high'],
  );
  assert.equal(resolvedPro31.reasoning?.defaultEffort, 'high');
  const resolvedPro3 = await registeredAdapter.resolveModel('vertexai', 'gemini-3-pro-preview');
  assert.deepEqual(
    resolvedPro3.reasoning?.efforts.map((e) => e.id),
    ['off', 'low', 'high'],
  );
  const resolvedCustomG4 = await registeredAdapter.resolveModel('vertexai', 'gemini-4-custom');
  assert.deepEqual(
    resolvedCustomG4.reasoning?.efforts.map((e) => e.id),
    ['off', 'low', 'medium', 'high'],
  );
  const resolvedAgent = await registeredAdapter.resolveModel('vertexai', 'deep-research-preview-04-2026');
  assert.equal(resolvedAgent.reasoning, undefined);
  const listedModels = await registeredAdapter.listModels('vertexai');
  const nanoModel = listedModels.find((m) => m.id === 'gemini-nano-banana-2.1');
  assert.ok(nanoModel);
  assert.deepEqual(nanoModel.badge, { text: { en: 'Image', zh: '生图' }, tone: 'info' });
  const resolvedNano = await registeredAdapter.resolveModel('vertexai', 'gemini-nano-banana-2.1');
  assert.deepEqual(
    resolvedNano.reasoning?.efforts.map((e) => e.id),
    ['off', 'minimal', 'medium', 'high'],
  );
  assert.equal(resolvedNano.reasoning?.defaultEffort, 'medium');
  const resolvedProImg = await registeredAdapter.resolveModel('vertexai', 'gemini-3-pro-image');
  assert.deepEqual(
    resolvedProImg.reasoning?.efforts.map((e) => e.id),
    ['off', 'high'],
  );
  const resolvedLiteImg = await registeredAdapter.resolveModel('vertexai', 'gemini-3.1-flash-lite-image');
  assert.deepEqual(
    resolvedLiteImg.reasoning?.efforts.map((e) => e.id),
    ['off', 'minimal', 'high'],
  );
  assert.equal(resolvedLiteImg.reasoning?.defaultEffort, 'minimal');

  // Run a real adapter stream call -> verifies chat usage persists automatically
  const chatChunks = [];
  for await (const c of registeredAdapter.stream({
    provider: 'vertexai',
    model: 'gemini-3.8-flash',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  })) {
    chatChunks.push(c);
  }
  assert.ok(chatChunks.some((c) => c.type === 'finish'));
  // Wait briefly for fire-and-forget ledger enqueue write to flush
  await new Promise((r) => setTimeout(r, 40));

  const usageAllRes = await fetch(`${apiBase}/vertex/api/usage?range=today&includeProbes=1`);
  const usageAllPayload = await usageAllRes.json();
  assert.equal(usageAllPayload.ok, true);
  assert.equal(usageAllPayload.summary.totals.requests, 2); // 1 probe + 1 chat stream

  const usageChatOnlyRes = await fetch(`${apiBase}/vertex/api/usage?range=today&includeProbes=0`);
  const usageChatOnly = await usageChatOnlyRes.json();
  assert.equal(usageChatOnly.summary.totals.requests, 1);
  assert.equal(usageChatOnly.summary.totals.inputTokens, 100);
  assert.equal(usageChatOnly.summary.totals.outputTokens, 50);
  assert.equal(usageChatOnly.summary.totals.reasoningTokens, 10);
  assert.ok(usageChatOnly.summary.totals.estimatedCostUsd > 0);
  assert.match(usageChatOnly.summary.byProxy[0].proxyUsed, /http:\/\/127\.0\.0\.1:/);

  const exportRes = await fetch(`${apiBase}/vertex/api/usage/export`);
  const exportPayload = await exportRes.json();
  assert.equal(exportPayload.ok, true);
  assert.equal(exportPayload.count, 2);

  const clearRes = await fetch(`${apiBase}/vertex/api/usage/clear`, { method: 'POST', body: '{}' });
  const clearPayload = await clearRes.json();
  assert.equal(clearPayload.ok, true);
  assert.equal(clearPayload.summary.totalStoredRecords, 0);

  // Test CJS client wrapper (`lib/client.js`) registration against mock __ModuleLoader__
  let capturedModuleDef = null;
  globalThis.window = {
    __ModuleLoader__: {
      load(def) {
        capturedModuleDef = def;
        return def;
      },
    },
  };
  t.after(() => {
    delete globalThis.window;
  });

  const clientUrl = pathToFileURL(join(process.cwd(), 'lib', 'client.js')).href;
  await import(clientUrl);
  assert.ok(capturedModuleDef && capturedModuleDef.id === 'dsh-vertex');

  const registeredSlots = [];
  const registeredLocales = [];
  const clientExports = capturedModuleDef.factory((spec) => {
    if (spec === 'react') return require('react');
    if (spec === 'react/jsx-runtime') return require('react/jsx-runtime');
    throw new Error(`Unexpected require: ${spec}`);
  });

  // Mount through REAL @deepseek-ai/cordis Context so inject resolution matches DSH client boot
  const cordisRoot = new CordisContext();
  cordisRoot.provide('slots', {
    inject: (_name, fn) => fn(),
    register: (opts, comp) => {
      registeredSlots.push({ opts, comp });
      return () => {};
    },
  });
  cordisRoot.provide('locale', {
    getLocale: () => 'zh-CN',
    subscribe: () => () => {},
    register: (ns, lang) => {
      registeredLocales.push({ ns, lang });
      return () => {};
    },
  });
  const clientFiber = cordisRoot.plugin(clientExports);
  await Promise.race([
    clientFiber.await(),
    new Promise((_, reject) => setTimeout(() => reject(new Error(`Client fiber stuck pending: missing ${Object.keys(clientFiber.inject).filter((k) => cordisRoot.get(k) === undefined).join(', ')}`)), 2000)),
  ]);
  assert.equal(clientFiber.state, 2); // FiberState.ACTIVE
  t.after(() => clientFiber.dispose());

  assert.ok(registeredLocales.some((l) => l.lang === 'zh-CN'));

  const slotNames = registeredSlots.map((r) => r.opts.name);
  assert.deepEqual(slotNames, [
    'settings.section',
    'settings.section.icon',
    'plugins.bundle.config',
    'settings.models.provider-card',
    'sidebar.panellist',
    'main',
    'sidebar.panellist',
    'main',
    'sidebar.panellist',
    'main',
  ]);

  const sidebarEntries = registeredSlots.filter((r) => r.opts.name === 'sidebar.panellist');
  assert.deepEqual(sidebarEntries.map((r) => r.opts.id), [
    VERTEX_PANEL_CONFIG_ID,
    VERTEX_PANEL_USAGE_ID,
    VERTEX_PANEL_IMAGES_ID,
  ]);
  assert.equal(sidebarEntries[0].opts.label(), 'Vertex 配置');
  assert.equal(sidebarEntries[1].opts.label(), 'Vertex 用量');
  assert.equal(sidebarEntries[2].opts.label(), 'Vertex 生图');

  const mainEntries = registeredSlots.filter((r) => r.opts.name === 'main');
  assert.deepEqual(mainEntries.map((r) => r.opts.key), [
    VERTEX_PANEL_CONFIG_ID,
    VERTEX_PANEL_USAGE_ID,
    VERTEX_PANEL_IMAGES_ID,
  ]);
});

test('VertexUsageLedger persists atomically, filters ranges, aggregates breakdowns, and estimates USD cost', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-vertex-ledger-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerFile = join(dir, 'usage-ledger.json');

  const costCarbon = estimateVertexCostUsd('gemini-4-carbon', {
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
    reasoningTokens: 500_000,
    cacheReadTokens: 1_000_000,
  });
  // $2.00 + ($10.0 * 1.0M outputTokens which includes reasoning) + $0.10 = $12.10
  assert.equal(costCarbon, 12.1);

  const costFlash38 = estimateVertexCostUsd('gemini-3.8-flash', {
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
    cacheReadTokens: 1_000_000,
  });
  // $0.75 + $3.75 + $0.075 = $4.575
  assert.equal(costFlash38, 4.575);

  const costNeon = estimateVertexCostUsd('gemini-4-neon', {
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
    cacheReadTokens: 1_000_000,
  });
  // $3.00 + $15.00 + $0.15 = $18.15
  assert.equal(costNeon, 18.15);

  const legacyCost = estimateVertexCostUsd('gemini-2.5-pro', {
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
    reasoningTokens: 500_000,
    cacheReadTokens: 1_000_000,
  });
  // Legacy historical rule preserved: $1.25 + $10.0 + $0.3125 = $11.5625
  assert.equal(legacyCost, 11.5625);

  const ledgerA = new VertexUsageLedger({ filePath: ledgerFile });
  const now = new Date('2026-11-16T12:00:00Z').getTime();
  const tenDaysAgo = new Date('2026-11-01T12:00:00Z').getTime();

  await Promise.all([
    ledgerA.record({
      timestampMs: now,
      provider: 'vertexai',
      model: 'gemini-4-carbon',
      apiMode: 'interactions',
      authMethod: 'service-account',
      location: 'global',
      proxyUsed: 'socks5h://127.0.0.1:1080',
      inputTokens: 2000,
      outputTokens: 500,
      reasoningTokens: 300,
      cacheReadTokens: 1000,
      latencyMs: 900,
      ttftMs: 180,
      ok: true,
    }),
    ledgerA.record({
      timestampMs: tenDaysAgo,
      provider: 'vertexai',
      model: 'deepseek-ai/deepseek-v4.1-flash-maas',
      apiMode: 'openapi',
      authMethod: 'adc',
      location: 'us-central1',
      proxyUsed: 'direct',
      inputTokens: 4000,
      outputTokens: 1000,
      latencyMs: 1500,
      ok: false,
      errorCode: 'RATE_LIMIT',
    }),
  ]);

  // Fresh instance reads persisted JSON from disk cleanly
  const ledgerB = new VertexUsageLedger({ filePath: ledgerFile });
  const sum7d = await ledgerB.summarize('7d', { nowMs: now });
  assert.equal(sum7d.totals.requests, 1);
  assert.equal(sum7d.totals.okRequests, 1);
  assert.equal(sum7d.byModel[0].model, 'gemini-4-carbon');
  assert.equal(sum7d.byProxy[0].proxyUsed, 'socks5h://127.0.0.1:1080');

  const sumAll = await ledgerB.summarize('all', { nowMs: now });
  assert.equal(sumAll.totals.requests, 2);
  assert.equal(sumAll.totals.okRequests, 1);
  assert.equal(sumAll.totals.failedRequests, 1);
  assert.equal(sumAll.daily.length, 2);
  assert.equal(sumAll.byApiMode.length, 2);
});

test('image generation models support chat streaming, assistant image replay, image pricing, and Image Studio APIs', async (t) => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'dsh-vertex-images-test-'));
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));

  // 1x1 PNG base64
  const SAMPLE_PNG_B64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const IMG_SIG = Buffer.from('img-thought-sig-1').toString('base64');

  // 1. Verify preset image models, auto routing, and USD image token pricing
  for (const id of ['gemini-nano-banana-2.1', 'gemini-3-pro-image', 'gemini-3.1-flash-lite-image']) {
    const preset = DEFAULT_VERTEX_MODELS.find((m) => m.id === id);
    assert.ok(preset && preset.isImageModel === true, `Missing preset image model ${id}`);
    assert.equal(isImageGenerationModel(id, preset), true);
    assert.equal(
      resolveEffectiveApiMode({
        routeApiMode: 'auto',
        modelConfig: preset,
        modelId: id,
        hasProjectLocation: true,
        authMethod: 'service-account',
      }),
      'generate-content',
    );
  }

  // Nano Banana 2.1: $1.50/M in + $7.50/M text out + $30.00/M image out
  const nanoCost = estimateVertexCostUsd('gemini-nano-banana-2.1', {
    inputTokens: 1_000_000,
    outputTokens: 1_500_000,
    imageOutputTokens: 1_000_000,
  });
  // $1.50 + (0.5M * $7.50 = $3.75) + (1.0M * $30.00 = $30.00) = $35.25
  assert.equal(nanoCost, 35.25);

  const proImgCost = estimateVertexCostUsd('gemini-3-pro-image', {
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
    imageOutputTokens: 1_000_000,
  });
  assert.equal(proImgCost, 122); // $2 + $120

  // 2. Verify payload conversion & multi-turn assistant ImageBlock replay (skipping synthetic link blocks)
  const cfg = resolvePluginConfig({ project: 'p1', location: 'global' });
  const nanoCfg = cfg.models.find((m) => m.id === 'gemini-nano-banana-2.1');
  const genAttachmentRef = {
    attachmentId: 'att-gen-1',
    mediaType: 'image/png',
    fileName: 'gen.png',
    width: 1,
    height: 1,
  };
  const fakeAttachments = {
    async readImageRequest(ref) {
      return {
        attachmentId: ref.attachmentId,
        mediaType: 'image/png',
        data: Buffer.from(SAMPLE_PNG_B64, 'base64'),
        bytes: 68,
        width: 1,
        height: 1,
      };
    },
    async saveImage({ data, mediaType, name }) {
      return {
        attachmentId: `att-saved-${Date.now()}`,
        mediaType,
        fileName: name || 'generated.png',
        width: 1,
        height: 1,
        bytes: data.byteLength,
      };
    },
    imageHostPath(ref) {
      return join(tmpRoot, 'attachments', ref.fileName || `${ref.attachmentId}.png`);
    },
  };

  const multiTurnOpts = {
    provider: 'vertexai',
    model: 'gemini-nano-banana-2.1',
    temperature: 0.7, // must be stripped for gemini-nano-banana
    reasoningEffort: 'high',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Draw a blue cube' }] },
      {
        role: 'assistant',
        source: {
          kind: 'model',
          provider: 'vertexai',
          model: 'gemini-nano-banana-2.1',
          replayState: {
            response: {
              kind: 'dsh-vertex',
              version: 1,
              provider: 'vertexai',
              model: 'gemini-nano-banana-2.1',
              apiMode: 'generate-content',
            },
            blocks: [
              { type: 'image', thoughtSignature: IMG_SIG },
              { type: 'text', synthetic: true },
            ],
          },
        },
        content: [
          { type: 'image', attachment: genAttachmentRef },
          { type: 'text', text: 'Generated image: [gen.png](file:///C:/tmp/gen.png)' },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: 'Turn the cube red' }] },
    ],
  };

  const prep = await prepareRequestContext(multiTurnOpts, cfg, true, {
    attachments: fakeAttachments,
    resolveImageAccess: (_att, ref) => ({ path: `/tmp/${ref.fileName}` }),
  });
  const payload = buildGenerateContentPayload(multiTurnOpts, prep, cfg, nanoCfg, {
    aspectRatio: '16:9',
    imageSize: '2K',
  });
  assert.equal(payload.generationConfig.temperature, undefined);
  assert.deepEqual(payload.generationConfig.responseModalities, ['TEXT', 'IMAGE']);
  assert.deepEqual(payload.generationConfig.imageConfig, { aspectRatio: '16:9', imageSize: '2K' });
  assert.deepEqual(payload.generationConfig.thinkingConfig, { includeThoughts: true, thinkingLevel: 'HIGH' });
  // Model turn replays only inlineData + thoughtSignature, skipping synthetic link TextBlock
  const modelTurn = payload.contents.find((c) => c.role === 'model');
  assert.ok(modelTurn && modelTurn.parts.length === 1);
  assert.equal(modelTurn.parts[0].inlineData.mimeType, 'image/png');
  assert.equal(modelTurn.parts[0].thoughtSignature, IMG_SIG);

  // 3. End-to-end streaming image output + /vertex/api/images* Studio endpoints
  const seenGenerateBodies = [];
  const upstream = await startUpstreamServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const parsed = bodyText ? JSON.parse(bodyText) : {};

    if (req.url.includes(':streamGenerateContent')) {
      seenGenerateBodies.push(parsed);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: 'Planning composition', thought: true },
                  {
                    inlineData: { mimeType: 'image/png', data: SAMPLE_PNG_B64 },
                    thoughtSignature: IMG_SIG,
                  },
                ],
              },
            },
          ],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          candidates: [{ finishReason: 'STOP' }],
          usageMetadata: {
            promptTokenCount: 25,
            candidatesTokenCount: 1125,
            thoughtsTokenCount: 40,
            totalTokenCount: 1190,
            candidatesTokensDetails: [
              { modality: 'TEXT', tokenCount: 5 },
              { modality: 'IMAGE', tokenCount: 1120 },
            ],
          },
        })}\n\n`,
      );
      res.end();
      return;
    }

    if (req.url.includes(':generateContent')) {
      seenGenerateBodies.push(parsed);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  { text: 'Refined shading thoughts', thought: true },
                  { text: 'Here is your edited image.' },
                  { inlineData: { mimeType: 'image/png', data: SAMPLE_PNG_B64 }, thoughtSignature: IMG_SIG },
                ],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 300,
            candidatesTokenCount: 1140,
            thoughtsTokenCount: 80,
            totalTokenCount: 1520,
            candidatesTokensDetails: [
              { modality: 'TEXT', tokenCount: 20 },
              { modality: 'IMAGE', tokenCount: 1120 },
            ],
          },
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end('{}');
  });
  t.after(() => upstream.close());

  const disposes = [];
  const httpRoutes = [];
  let registeredAdapter = null;
  const mockCtx = {
    fiber: { entry: { options: { id: 'vertex' } } },
    llm: {
      registerConfigurableProviders: () => ({ replace: () => {}, dispose: () => {} }),
      registerAdapter: (_p, a) => {
        registeredAdapter = a;
        return { replace: () => {}, dispose: () => {} };
      },
      registerModelDiscovery: () => () => {},
    },
    get: (svc) => {
      if (svc === 'attachments') return fakeAttachments;
      if (svc === 'launchEnvironment') {
        return {
          get: (k) => (k === 'DSH_HOME' ? { value: tmpRoot } : undefined),
          list: () => [],
          onChanged: () => () => {},
        };
      }
      if (svc === 'fs') return { processPathFromHostPath: (p) => p };
      return undefined;
    },
    inject: (_deps, fn) =>
      fn({
        ...mockCtx,
        webServer: {
          register: (r) => {
            httpRoutes.push(r);
            return () => {};
          },
        },
        launchEnvironment: {
          get: (k) => (k === 'DSH_HOME' ? { value: tmpRoot } : undefined),
          list: () => [],
          onChanged: () => () => {},
        },
        settings: { configure: () => () => {} },
        effect: (factory) => {
          const d = factory();
          if (typeof d === 'function') disposes.push(d);
        },
      }),
    effect: (factory) => {
      const d = factory();
      if (typeof d === 'function') disposes.push(d);
    },
    emit: () => false,
    on: () => () => {},
  };

  t.after(async () => {
    for (const d of disposes.reverse()) {
      await d();
    }
  });

  apply(mockCtx, {
    enabled: true,
    authMode: 'api-key',
    baseURL: `http://127.0.0.1:${upstream.port}/v1beta1`,
  });

  const apiKeyBefore = process.env.VERTEX_API_KEY;
  process.env.VERTEX_API_KEY = 'AIza-image-test';
  t.after(() => {
    if (apiKeyBefore === undefined) delete process.env.VERTEX_API_KEY;
    else process.env.VERTEX_API_KEY = apiKeyBefore;
  });

  // 3a. Streaming chat turn through adapter emits ImageBlock + synthetic link + replayState + usage
  const streamChunks = [];
  for await (const c of registeredAdapter.stream({
    provider: 'vertexai',
    model: 'gemini-nano-banana-2.1',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Create a neon fox' }] }],
  })) {
    streamChunks.push(c);
  }
  const imageEnd = streamChunks.find((c) => c.type === 'block-end' && c.block.type === 'image');
  assert.ok(imageEnd, 'Expected streaming ImageBlock emission');
  const synthTextEnd = streamChunks.find(
    (c) => c.type === 'block-end' && c.block.type === 'text' && c.block.text.includes('file:///'),
  );
  assert.ok(synthTextEnd, 'Expected companion clickable file:/// link text block');
  const finishChunk = streamChunks.find((c) => c.type === 'finish');
  assert.equal(finishChunk.replayState.blocks.length, 3); // reasoning + image + synthetic text
  assert.deepEqual(finishChunk.replayState.blocks[1], { type: 'image', thoughtSignature: IMG_SIG });
  assert.deepEqual(finishChunk.replayState.blocks[2], { type: 'text', synthetic: true });

  // 3b. Image Studio HTTP routes via webServer handler
  const prefixRoute = httpRoutes.find((r) => r.kind === 'prefix' && r.path === '/vertex/api');
  assert.ok(prefixRoute);
  const apiServer = await startUpstreamServer((req, res) => prefixRoute.handler(req, res));
  t.after(() => apiServer.close());
  const apiBase = `http://127.0.0.1:${apiServer.port}`;

  const genRes = await fetch(`${apiBase}/vertex/api/images/generate`, {
    method: 'POST',
    body: JSON.stringify({
      modelId: 'gemini-3-pro-image',
      prompt: 'Turn into oil painting',
      aspectRatio: '16:9',
      imageSize: '2K',
      reasoningEffort: 'medium',
      referenceImages: [
        { name: 'ref.png', dataUrl: `data:image/png;base64,${SAMPLE_PNG_B64}` },
      ],
    }),
  });
  const genPayload = await genRes.json();
  assert.equal(genPayload.ok, true);
  assert.equal(genPayload.images.length, 1);
  assert.match(genPayload.images[0].dataUrl, /^data:image\/png;base64,/);
  assert.equal(genPayload.text, 'Here is your edited image.');
  assert.equal(genPayload.thoughts, 'Refined shading thoughts');
  assert.equal(genPayload.usage.imageOutputTokens, 1120);
  assert.ok(genPayload.usage.estimatedCostUsd > 0);
  const lastUpstreamBody = seenGenerateBodies[seenGenerateBodies.length - 1];
  assert.equal(lastUpstreamBody.contents[0].parts[0].inlineData.data, SAMPLE_PNG_B64);
  assert.deepEqual(lastUpstreamBody.generationConfig.imageConfig, { aspectRatio: '16:9', imageSize: '2K' });

  const listRes = await fetch(`${apiBase}/vertex/api/images`);
  const listPayload = await listRes.json();
  assert.equal(listPayload.ok, true);
  assert.equal(listPayload.images.length, 2); // 1 from chat stream + 1 from Image Studio
  assert.ok(listPayload.images[0].dataUrl.startsWith('data:image/png;base64,'));

  const itemRes = await fetch(`${apiBase}/vertex/api/images/item?id=${encodeURIComponent(genPayload.images[0].id)}`);
  const itemPayload = await itemRes.json();
  assert.equal(itemPayload.ok, true);
  assert.equal(itemPayload.image.id, genPayload.images[0].id);

  await new Promise((r) => setTimeout(r, 40));
  const usageRes = await fetch(`${apiBase}/vertex/api/usage?range=today&includeProbes=0`);
  const usagePayload = await usageRes.json();
  assert.equal(usagePayload.summary.totals.requests, 2); // 1 chat stream + 1 studio generation
  assert.ok(usagePayload.summary.totals.estimatedCostUsd > 0.03);

  const delRes = await fetch(`${apiBase}/vertex/api/images/delete`, {
    method: 'POST',
    body: JSON.stringify({ id: genPayload.images[0].id }),
  });
  const delPayload = await delRes.json();
  assert.equal(delPayload.ok, true);
  assert.equal(delPayload.deleted, true);

  const clearRes = await fetch(`${apiBase}/vertex/api/images/delete`, {
    method: 'POST',
    body: JSON.stringify({ clearAll: true }),
  });
  const clearPayload = await clearRes.json();
  assert.equal(clearPayload.ok, true);
  assert.equal(clearPayload.cleared, true);

  const storeCheck = new VertexImageStore({ dshHome: tmpRoot });
  assert.equal((await storeCheck.listImages()).length, 0);
});

test('chat image tool and built-in skill use sidebar chatImage config and toggle dynamically', async (t) => {
  const SAMPLE_PNG_B64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const tmpRoot = mkdtempSync(join(tmpdir(), 'dsh-vertex-chat-img-'));
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));

  const seenCalls = [];
  const upstream = await startUpstreamServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    seenCalls.push({
      url: req.url,
      body: bodyText ? JSON.parse(bodyText) : {},
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        candidates: [
          {
            finishReason: 'STOP',
            content: {
              parts: [
                { text: 'Rendered per chatImage defaults.' },
                { inlineData: { mimeType: 'image/png', data: SAMPLE_PNG_B64 } },
              ],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 40,
          candidatesTokenCount: 1130,
          thoughtsTokenCount: 20,
          totalTokenCount: 1190,
          candidatesTokensDetails: [
            { modality: 'TEXT', tokenCount: 10 },
            { modality: 'IMAGE', tokenCount: 1120 },
          ],
        },
      }),
    );
  });
  t.after(() => upstream.close());

  const apiKeyBefore = process.env.VERTEX_API_KEY;
  process.env.VERTEX_API_KEY = 'AIza-chat-skill-test';
  t.after(() => {
    if (apiKeyBefore === undefined) delete process.env.VERTEX_API_KEY;
    else process.env.VERTEX_API_KEY = apiKeyBefore;
  });

  const registeredTools = new Map();
  const registeredGlobalSkills = new Map();
  const registeredAgentSkills = new Map();
  const httpRoutes = [];
  const disposes = [];
  const events = new Map();
  let currentChatRouteModalities = ['text', 'image'];
  let revision = 1;

  let settingsState = {
    enabled: true,
    authMode: 'api-key',
    baseURL: `http://127.0.0.1:${upstream.port}/v1beta1`,
    chatImage: {
      enabled: true,
      modelId: 'gemini-3-pro-image',
      aspectRatio: '16:9',
      imageSize: '2K',
      reasoningEffort: 'high',
      registerSkill: true,
    },
  };
  const rawBoxedConfig = { ...settingsState };

  const mockAttachments = {
    async saveImage({ data, mediaType, name }) {
      return {
        attachmentId: brandString(`att-${Date.now()}`),
        mediaType,
        bytes: data.byteLength,
        width: 1,
        height: 1,
        name: name || 'generated.png',
      };
    },
  };

  const mockTools = {
    register: (def) => {
      registeredTools.set(def.name, def);
      return () => registeredTools.delete(def.name);
    },
  };

  const createMockSkillRegistry = (targetMap) => ({
    register: (skill) => {
      targetMap.set(skill.name, skill);
      return () => targetMap.delete(skill.name);
    },
  });

  const mockSettings = {
    configure: () => () => {},
    describe: () => [{ ns: 'vertex', writable: true, revision }],
    update: async (_id, patch) => {
      settingsState = { ...settingsState, ...patch };
      Object.assign(rawBoxedConfig, settingsState);
      revision += 1;
    },
  };

  const mockLlm = {
    registerConfigurableProviders: () => ({ replace: () => {}, dispose: () => {} }),
    registerAdapter: () => ({ replace: () => {}, dispose: () => {} }),
    registerModelDiscovery: () => () => {},
    resolveModelInfo: async () => ({
      inputModalities: currentChatRouteModalities,
    }),
  };

  const makeMockCtx = () => {
    const ctx = {
      fiber: { entry: { options: { id: 'vertex' } } },
      llm: mockLlm,
      get: (svc) => {
        if (svc === 'attachments') return mockAttachments;
        if (svc === 'settings') return mockSettings;
        if (svc === 'tools') return mockTools;
        if (svc === 'skills') return createMockSkillRegistry(registeredGlobalSkills);
        if (svc === 'llm') return mockLlm;
        if (svc === 'launchEnvironment') {
          return {
            get: (k) => (k === 'DSH_HOME' ? { value: tmpRoot } : undefined),
            list: () => [],
            onChanged: () => () => {},
          };
        }
        return undefined;
      },
      inject: (_deps, fn) => {
        const child = {
          ...ctx,
          tools: mockTools,
          skills: createMockSkillRegistry(registeredGlobalSkills),
          settings: mockSettings,
          webServer: {
            register: (r) => {
              httpRoutes.push(r);
              return () => {};
            },
          },
          effect: (factory) => {
            const d = factory();
            if (typeof d === 'function') disposes.push(d);
          },
        };
        fn(child);
      },
      on: (ev, cb) => {
        events.set(ev, cb);
        return () => events.delete(ev);
      },
      emit: () => false,
      effect: (factory) => {
        const d = factory();
        if (typeof d === 'function') disposes.push(d);
      },
    };
    return ctx;
  };

  const mockCtx = makeMockCtx();
  t.after(async () => {
    for (const d of disposes.reverse()) {
      await d();
    }
  });

  apply(mockCtx, rawBoxedConfig);

  // 1. Both chat tool and built-in skill are registered immediately
  assert.ok(registeredTools.has(VERTEX_CHAT_IMAGE_TOOL_NAME));
  const skill = registeredGlobalSkills.get(VERTEX_IMAGE_SKILL_NAME);
  assert.ok(skill);
  assert.equal(skill.invocation.modelInvocable, true);
  assert.equal(skill.invocation.userInvocable, true);
  assert.match(skill.content, /vertex_generate_image/);

  // 1b. Agent creation propagates scoped skill registration
  const agentCreatedCb = events.get('agent/created');
  assert.ok(typeof agentCreatedCb === 'function');
  agentCreatedCb({
    agent: {
      ctx: {
        get: (s) => (s === 'skills' ? createMockSkillRegistry(registeredAgentSkills) : undefined),
      },
    },
  });
  assert.ok(registeredAgentSkills.has(VERTEX_IMAGE_SKILL_NAME));

  // 2. UI state exposes chatImage config cleanly
  const prefixRoute = httpRoutes.find((r) => r.kind === 'prefix' && r.path === '/vertex/api');
  const apiServer = await startUpstreamServer((req, res) => prefixRoute.handler(req, res));
  t.after(() => apiServer.close());
  const apiBase = `http://127.0.0.1:${apiServer.port}`;

  const stateRes = await fetch(`${apiBase}/vertex/api/state`);
  const stateJson = await stateRes.json();
  assert.deepEqual(stateJson.state.config.chatImage, {
    enabled: true,
    modelId: 'gemini-3-pro-image',
    aspectRatio: '16:9',
    imageSize: '2K',
    reasoningEffort: 'high',
    registerSkill: true,
  });

  // 3. Tool call on image-capable route uses chatImage defaults & emits ImageBlock + file link
  const toolDef = registeredTools.get(VERTEX_CHAT_IMAGE_TOOL_NAME);
  const visionResult = await toolDef.execute(
    { prompt: 'A cozy isometric bookstore at dusk' },
    {
      callId: brandString('tc_img_1'),
      signal: new AbortController().signal,
      agent: {
        options: { provider: 'vertexai', model: 'gemini-4-carbon' },
        session: { requestHeader: () => ({ config: { provider: 'vertexai', model: 'gemini-4-carbon' } }) },
      },
    },
  );
  assert.equal(seenCalls[0].url.includes('/gemini-3-pro-image:generateContent'), true);
  assert.deepEqual(seenCalls[0].body.generationConfig.imageConfig, { aspectRatio: '16:9', imageSize: '2K' });
  assert.deepEqual(seenCalls[0].body.generationConfig.thinkingConfig, {
    includeThoughts: true,
    thinkingLevel: 'HIGH',
  });
  assert.ok(visionResult.images[0].attachment, 'Image-capable chat route should attach inline ImageBlock');
  const visionBlocks = toolDef.output.render({ prompt: 'A cozy isometric bookstore at dusk' }, visionResult);
  assert.equal(visionBlocks[0].type, 'text');
  assert.equal(visionBlocks[1].type, 'image');

  // 4. Live config update switches chat image model + multi-turn referenceImageIds edit on text-only route
  const saveRes = await fetch(`${apiBase}/vertex/api/save`, {
    method: 'POST',
    body: JSON.stringify({
      expectedRevision: 1,
      configPatch: {
        chatImage: {
          enabled: true,
          modelId: 'gemini-nano-banana-2.1',
          aspectRatio: '9:16',
          imageSize: '4K',
          reasoningEffort: 'medium',
          registerSkill: true,
        },
      },
    }),
  });
  assert.equal((await saveRes.json()).ok, true);

  currentChatRouteModalities = ['text']; // Text-only chat model (e.g. text-only endpoint)
  const textOnlyResult = await toolDef.execute(
    {
      prompt: 'Add falling snow',
      referenceImageIds: [visionResult.images[0].id],
    },
    {
      callId: brandString('tc_img_2'),
      signal: new AbortController().signal,
      agent: {
        options: { provider: 'deepseek', model: 'deepseek-chat' },
        session: { requestHeader: () => ({ config: { provider: 'deepseek', model: 'deepseek-chat' } }) },
      },
    },
  );
  assert.equal(seenCalls[1].url.includes('/gemini-nano-banana-2.1:generateContent'), true);
  assert.equal(seenCalls[1].body.contents[0].parts[0].inlineData.data, SAMPLE_PNG_B64);
  assert.deepEqual(seenCalls[1].body.generationConfig.imageConfig, { aspectRatio: '9:16', imageSize: '4K' });
  assert.equal(textOnlyResult.images[0].attachment, undefined);
  const textOnlyBlocks = toolDef.output.render({ prompt: 'Add falling snow' }, textOnlyResult);
  assert.equal(textOnlyBlocks.length, 1);
  assert.match(textOnlyBlocks[0].text, /file:\/\/\//);

  // 5. Toggling registerSkill and enabled unregisters cleanly
  await fetch(`${apiBase}/vertex/api/save`, {
    method: 'POST',
    body: JSON.stringify({
      expectedRevision: 2,
      configPatch: {
        chatImage: {
          enabled: true,
          modelId: 'gemini-nano-banana-2.1',
          aspectRatio: '9:16',
          imageSize: '4K',
          reasoningEffort: 'medium',
          registerSkill: false,
        },
      },
    }),
  });
  assert.equal(registeredGlobalSkills.has(VERTEX_IMAGE_SKILL_NAME), false);
  assert.equal(registeredTools.has(VERTEX_CHAT_IMAGE_TOOL_NAME), true);

  await fetch(`${apiBase}/vertex/api/save`, {
    method: 'POST',
    body: JSON.stringify({
      expectedRevision: 3,
      configPatch: {
        chatImage: {
          enabled: false,
          modelId: 'gemini-nano-banana-2.1',
          aspectRatio: '9:16',
          imageSize: '4K',
          reasoningEffort: 'medium',
          registerSkill: true,
        },
      },
    }),
  });
  assert.equal(registeredTools.has(VERTEX_CHAT_IMAGE_TOOL_NAME), false);
  assert.equal(registeredGlobalSkills.has(VERTEX_IMAGE_SKILL_NAME), false);
});

test('Interactions thought-token billing, gzip upload fallback, ledger $0 re-estimation, and thought-image filtering work', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-vertex-perf-billing-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const SAMPLE_PNG_B64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

  // 1. Historical $0 gemini-4-neon record (where pre-fix Interactions excluded reasoningTokens) re-estimates on summarize()
  const ledgerFile = join(dir, 'usage-ledger.json');
  const nowMs = new Date('2026-12-01T12:00:00Z').getTime();
  writeFileSync(
    ledgerFile,
    JSON.stringify({
      version: 1,
      archived: [],
      records: [
        {
          id: 'hist-neon-1',
          timestampMs: nowMs - 60_000,
          day: '2026-12-01',
          provider: 'vertexai',
          model: 'gemini-4-neon',
          apiMode: 'interactions',
          authMethod: 'service-account',
          location: 'global',
          proxyUsed: 'http://127.0.0.1:7890',
          inputTokens: 10_000,
          outputTokens: 100,
          reasoningTokens: 2_000,
          cacheReadTokens: 100_000,
          totalTokens: 112_100,
          estimatedCostUsd: 0,
          latencyMs: 1200,
          ttftMs: 300,
          ok: true,
        },
      ],
    }),
  );

  const ledger = new VertexUsageLedger({ filePath: ledgerFile });
  const sum = await ledger.summarize('all', { nowMs });
  // (10_000 * 3 + (100 + 2_000) * 15 + 100_000 * 0.15) / 1e6 = 0.0765
  assert.equal(sum.totals.estimatedCostUsd, 0.0765);
  assert.equal(sum.byModel[0].estimatedCostUsd, 0.0765);
  assert.equal(sum.daily[0].estimatedCostUsd, 0.0765);
  assert.equal(sum.recent[0].estimatedCostUsd, 0.0765);

  // 2. Upstream tests for Interactions thought usage variants, gzip upload & 415 fallback, and thought-image skip
  let interactionsBehavior = 'separate-thought';
  let rejectGzip = false;
  const seenRequests = [];

  const upstream = await startUpstreamServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBuf = Buffer.concat(chunks);
    const contentEncoding = String(req.headers['content-encoding'] || '').toLowerCase();

    if (rejectGzip && contentEncoding === 'gzip') {
      seenRequests.push({ url: req.url, contentEncoding, bytes: rawBuf.byteLength, rejected: true });
      res.writeHead(415, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Unsupported Content-Encoding: gzip', status: 'INVALID_ARGUMENT' } }));
      return;
    }

    const decodedText = contentEncoding === 'gzip' ? gunzipSync(rawBuf).toString('utf8') : rawBuf.toString('utf8');
    const body = decodedText ? JSON.parse(decodedText) : {};
    seenRequests.push({ url: req.url, contentEncoding, bytes: rawBuf.byteLength, model: body.model });

    if (req.url.endsWith('/interactions')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"event_type":"step.start","index":0,"step":{"type":"model_output"}}\n\n');
      res.write('data: {"event_type":"step.delta","index":0,"delta":{"type":"text","text":"OK"}}\n\n');
      res.write('data: {"event_type":"step.stop","index":0}\n\n');
      const usagePayload =
        interactionsBehavior === 'separate-thought'
          ? { total_tokens: 353, total_input_tokens: 56, total_output_tokens: 28, total_thought_tokens: 269 }
          : { total_tokens: 100, total_input_tokens: 60, total_output_tokens: 40, total_thought_tokens: 15 };
      res.write(
        `data: ${JSON.stringify({
          event_type: 'interaction.completed',
          interaction: { id: 'int_billing_check', status: 'completed', usage: usagePayload },
        })}\n\n`,
      );
      res.end();
      return;
    }

    if (req.url.includes(':streamGenerateContent')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: 'Drafting scene...', thought: true },
                  { inlineData: { mimeType: 'image/png', data: SAMPLE_PNG_B64 }, thought: true },
                  { inlineData: { mimeType: 'image/png', data: SAMPLE_PNG_B64 } },
                ],
              },
            },
          ],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          candidates: [{ finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 100, thoughtsTokenCount: 5 },
        })}\n\n`,
      );
      res.end();
      return;
    }

    if (req.url.includes(':generateContent')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  { text: 'Sketching composition', thought: true },
                  { inlineData: { mimeType: 'image/png', data: SAMPLE_PNG_B64 }, thought: true },
                  { inlineData: { mimeType: 'image/png', data: SAMPLE_PNG_B64 } },
                ],
              },
            },
          ],
          usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 120, thoughtsTokenCount: 10 },
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end('{}');
  });
  t.after(() => upstream.close());

  const transport = new ProxyTransportManager();
  t.after(() => transport.closeAll());

  const cfg = resolvePluginConfig({
    project: 'p1',
    location: 'global',
    baseURL: `http://127.0.0.1:${upstream.port}/v1beta1`,
    proxy: { enabled: false },
  });
  const policy = resolveProxyPolicy(cfg.proxy);
  const auth = { method: 'api-key', project: 'p1', location: 'global', headers: { 'x-goog-api-key': 'k' }, label: 'k' };

  const runInteractions = async (text) => {
    const opts = {
      provider: 'vertexai',
      model: 'gemini-4-neon',
      messages: [{ role: 'user', content: [{ type: 'text', text }] }],
    };
    const prep = await prepareRequestContext(opts, cfg, true, { attachments: undefined, resolveImageAccess: () => undefined });
    const chunks = [];
    for await (const c of executeVertexStream({ mode: 'interactions', options: opts, prep, config: cfg, auth, transport, proxyPolicy: policy })) {
      chunks.push(c);
    }
    return chunks.find((c) => c.type === 'usage')?.usage;
  };

  // 2a. Small payload (<4KB) stays uncompressed & adds separate total_thought_tokens into outputTokens
  interactionsBehavior = 'separate-thought';
  const uSep = await runInteractions('short prompt');
  assert.equal(uSep.outputTokens, 297); // 28 + 269
  assert.equal(uSep.reasoningTokens, 269);
  assert.equal(seenRequests[0].contentEncoding, '');

  // 2b. Already-folded total_output_tokens avoids double counting
  interactionsBehavior = 'folded-thought';
  const uFolded = await runInteractions('short prompt');
  assert.equal(uFolded.outputTokens, 40);
  assert.equal(uFolded.reasoningTokens, 15);

  // 2c. Large payload (>4KB) compresses with gzip
  const bigPrompt = 'Repeated prompt segment for gzip benchmark testing.\n'.repeat(180);
  await runInteractions(bigPrompt);
  const gzReq = seenRequests[seenRequests.length - 1];
  assert.equal(gzReq.contentEncoding, 'gzip');
  assert.ok(gzReq.bytes < 1000);

  // 2d. HTTP 415 on gzip triggers immediate uncompressed retry and caches endpoint to skip gzip next time
  const cfgFallback = resolvePluginConfig({
    project: 'p2',
    location: 'global',
    baseURL: `http://127.0.0.1:${upstream.port}/v1beta1`,
    proxy: { enabled: false },
  });
  rejectGzip = true;
  const runFallback = async () => {
    const opts = {
      provider: 'vertexai',
      model: 'gemini-4-neon',
      messages: [{ role: 'user', content: [{ type: 'text', text: bigPrompt }] }],
    };
    const prep = await prepareRequestContext(opts, cfgFallback, true, { attachments: undefined, resolveImageAccess: () => undefined });
    for await (const _ of executeVertexStream({
      mode: 'interactions',
      options: opts,
      prep,
      config: cfgFallback,
      auth: { ...auth, project: 'p2' },
      transport,
      proxyPolicy: policy,
    })) {
      // drain
    }
  };
  const beforeFallbackCount = seenRequests.length;
  await runFallback();
  assert.equal(seenRequests.length - beforeFallbackCount, 2); // gzip 415 + plain retry
  assert.equal(seenRequests[beforeFallbackCount].rejected, true);
  assert.equal(seenRequests[beforeFallbackCount + 1].contentEncoding, '');

  const beforeCachedCount = seenRequests.length;
  await runFallback();
  assert.equal(seenRequests.length - beforeCachedCount, 1); // cached plain directly
  assert.equal(seenRequests[beforeCachedCount].contentEncoding, '');

  // 3. Thought-draft inline images (`part.thought === true`) are skipped in both generateVertexImages and translateGenerateContentSse
  let savedStreamImages = 0;
  const imgOpts = {
    provider: 'vertexai',
    model: 'gemini-nano-banana-2.1',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'draw' }] }],
  };
  const imgPrep = await prepareRequestContext(imgOpts, cfg, true, { attachments: undefined, resolveImageAccess: () => undefined });
  const streamChunks = [];
  for await (const c of executeVertexStream({
    mode: 'generate-content',
    options: imgOpts,
    prep: imgPrep,
    config: cfg,
    auth,
    transport,
    proxyPolicy: policy,
    onGeneratedImage: async () => {
      savedStreamImages += 1;
      return { fileName: 'final.png', filePath: join(dir, 'final.png') };
    },
  })) {
    streamChunks.push(c);
  }
  assert.equal(savedStreamImages, 1);
  assert.ok(streamChunks.some((c) => c.type === 'reasoning-delta' && c.text === 'Drafting scene...'));

  let savedStudioImages = 0;
  const studioRes = await generateVertexImages({
    config: cfg,
    resolveAuth: async () => auth,
    transport,
    proxyPolicy: policy,
    request: { modelId: 'gemini-3-pro-image', prompt: 'draw studio' },
    onSaveGeneratedImage: async ({ mediaType }) => {
      savedStudioImages += 1;
      return {
        id: `img_${savedStudioImages}`,
        createdAtMs: Date.now(),
        model: 'gemini-3-pro-image',
        prompt: 'draw studio',
        mediaType,
        bytes: 68,
        fileName: 'final-studio.png',
        filePath: join(dir, 'final-studio.png'),
      };
    },
  });
  assert.equal(studioRes.ok, true);
  assert.equal(savedStudioImages, 1);
  assert.equal(studioRes.images.length, 1);
  assert.equal(studioRes.thoughts, 'Sketching composition');
});

test('configurable safetySettings map cleanly across GenerateContent, Image Studio, and Interactions API', async (t) => {
  const SAMPLE_PNG_B64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

  const capturedImageBodies = [];
  const upstream = await startUpstreamServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    if (req.url.includes(':generateContent')) {
      capturedImageBodies.push(bodyText ? JSON.parse(bodyText) : {});
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [{ inlineData: { mimeType: 'image/png', data: SAMPLE_PNG_B64 } }],
              },
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  t.after(() => upstream.close());

  // 1. DEFAULT safetySettings omits safetySettings / safety_settings completely
  const defaultCfg = resolvePluginConfig({ project: 'p1', location: 'global' });
  assert.deepEqual(defaultCfg.safetySettings, {
    harassment: 'DEFAULT',
    hateSpeech: 'DEFAULT',
    sexuallyExplicit: 'DEFAULT',
    dangerousContent: 'DEFAULT',
    civicIntegrity: 'DEFAULT',
  });
  const baseOpts = {
    provider: 'vertexai',
    model: 'gemini-4-neon',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  };
  const prep = await prepareRequestContext(baseOpts, defaultCfg, true, {
    attachments: undefined,
    resolveImageAccess: () => undefined,
  });
  assert.equal(buildGenerateContentPayload(baseOpts, prep, defaultCfg).safetySettings, undefined);
  assert.equal(buildInteractionsPayload(baseOpts, prep, defaultCfg).safety_settings, undefined);

  // 2. Non-default thresholds emit exact protocol formats and omit DEFAULT entries
  const relaxedCfg = resolvePluginConfig({
    project: 'p1',
    location: 'global',
    baseURL: `http://127.0.0.1:${upstream.port}/v1beta1`,
    proxy: { enabled: false },
    safetySettings: {
      harassment: 'BLOCK_NONE',
      hateSpeech: 'BLOCK_ONLY_HIGH',
      sexuallyExplicit: 'OFF',
      dangerousContent: 'BLOCK_NONE',
      civicIntegrity: 'DEFAULT',
    },
  });

  const expectedGeminiSafety = [
    { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
    { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_ONLY_HIGH' },
    { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'OFF' },
    { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' },
  ];
  const expectedInteractionsSafety = [
    { type: 'harassment', threshold: 'block_none' },
    { type: 'hate_speech', threshold: 'block_only_high' },
    { type: 'sexually_explicit', threshold: 'off' },
    { type: 'dangerous_content', threshold: 'block_none' },
  ];

  const gcBody = buildGenerateContentPayload(baseOpts, prep, relaxedCfg);
  assert.deepEqual(gcBody.safetySettings, expectedGeminiSafety);

  const intBody = buildInteractionsPayload(baseOpts, prep, relaxedCfg);
  assert.deepEqual(intBody.safety_settings, expectedInteractionsSafety);

  // Agent calls omit `safety_settings`
  const agentBody = buildInteractionsPayload(
    { ...baseOpts, model: 'deep-research-preview-04-2026' },
    prep,
    relaxedCfg,
    { id: 'deep-research-preview-04-2026', isAgent: true },
  );
  assert.equal(agentBody.safety_settings, undefined);

  // Image Studio / Chat Image transport also passes `safetySettings`
  const transport = new ProxyTransportManager();
  t.after(() => transport.closeAll());
  const imgRes = await generateVertexImages({
    config: relaxedCfg,
    resolveAuth: async () => ({
      method: 'api-key',
      project: 'p1',
      location: 'global',
      headers: { 'x-goog-api-key': 'k' },
      label: 'k',
    }),
    transport,
    proxyPolicy: resolveProxyPolicy(relaxedCfg.proxy),
    request: { modelId: 'gemini-nano-banana-2.1', prompt: 'dramatic battle scene' },
    onSaveGeneratedImage: async ({ mediaType }) => ({
      id: 'img_safety_1',
      createdAtMs: Date.now(),
      model: 'gemini-nano-banana-2.1',
      prompt: 'dramatic battle scene',
      mediaType,
      bytes: 68,
      fileName: 'safety.png',
      filePath: '/tmp/safety.png',
    }),
  });
  assert.equal(imgRes.ok, true);
  assert.deepEqual(capturedImageBodies[0].safetySettings, expectedGeminiSafety);
});
