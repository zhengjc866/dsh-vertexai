# dsh-vertex

**English** | [简体中文](README.zh.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-green.svg)](https://nodejs.org/)
[![DSH Plugin](https://img.shields.io/badge/DSH-0.2.x%20%7C%200.3.x-6366f1.svg)](package.json)

**dsh-vertex** is a provider plugin for **DeepSeek Harness (`dsh`)** that connects DSH to **Google Cloud Vertex AI**, the **Gemini Enterprise Agent Platform API**, and **Vertex Model Garden MaaS** (`aiplatform.googleapis.com`), with isolated per-plugin proxy routing and dedicated DSH Web/Desktop configuration and usage analytics pages.

---

## Features

- **Three Vertex AI & Agent Platform Protocols**:
  - **Agent Platform Interactions API** (`/interactions`):
    - Supports both the modern **steps-based** schema (`step_list` input with `user_input`, `thought`, `function_call`, `function_result`, `model_output`; SSE `interaction.created` / `step.start` / `step.delta` / `step.stop` / `interaction.completed`) and the legacy **turns-based** schema (`turn_list` / `outputs` / `content.*`), with automatic HTTP `400` input-format adaptation, `global` / `us` / `eu` multi-region routing, and per-model/endpoint caching.
    - Supports `thinkingSummaries`, `thoughtSignature` multi-turn replay, stateless `store: false` by default (keeping DSH local history canonical), and managed/deployed **Vertex Agents** (`agent:<id>` / `isAgent: true`, including Deep Research agents with `background: true` and `store: true`).
  - **Native Gemini GenerateContent** (`:streamGenerateContent?alt=sse`):
    - Supports project/regional endpoints and **Vertex Express Mode** (`x-goog-api-key`), JSON Schema sanitization via `parametersJsonSchema`, multimodal tool responses, `thoughtSignature` preservation, and Gemini 3/4 `thinkingConfig.thinkingLevel` (`LOW` / `MEDIUM` / `HIGH` / `XHIGH`).
  - **Low-Latency Transport Optimization**:
    - Automatically applies `Content-Encoding: gzip` request compression for large JSON payloads (`>= 4 KB` on Interactions & GenerateContent with automatic uncompressed fallback) and uses 60s HTTP/SOCKS keep-alive connection pooling alongside token/SA caching.
  - **Vertex Model Garden MaaS (OpenAI-Compatible API)** (`/endpoints/openapi/chat/completions`):
    - Supports publisher MaaS models (`deepseek-ai/*`, `meta/*`, `qwen/*`, `mistralai/*`, `openai/*`, `anthropic/*`, `google/*`, `zai-org/*`, `minimaxai/*`).
- **Complete Google Cloud Authentication Support**:
  - **Service Account JSON**: Upload `.json` keys or paste JSON in the UI (stored encrypted via DSH `ctx.credentials`), specify a local key file path, or use `GOOGLE_APPLICATION_CREDENTIALS` with local RS256 JWT OAuth2 token exchange.
  - **Local gcloud ADC**: Auto-detects `application_default_credentials.json` across `%APPDATA%\gcloud` (Windows), `$XDG_CONFIG_HOME/gcloud`, and `~/.config/gcloud`.
  - **Vertex Express Mode API Key** (`x-goog-api-key`).
  - **Direct OAuth2 Bearer Access Token**.
- **Isolated Plugin-Level Network Proxy**:
  - Supports `http://`, `https://`, `socks4://`, `socks4a://`, `socks5://`, and `socks5h://` (remote DNS resolution via proxy) with optional `user:pass@` authentication, `NO_PROXY` rules, TLS `rejectUnauthorized`, and optional fallback to `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`.
  - Covers **both** OAuth2 token exchange (`oauth2.googleapis.com`) and Vertex / Agent Platform traffic without mutating global `globalThis.fetch` or `process.env`.
- **DSH Web & Desktop Workspace UI**:
  - Registers three left-sidebar workspace pages (`sidebar.panellist` + `main`):
    - **Vertex Config**: settings editor, `.json` key upload, proxy presets, publisher model discovery, per-model image defaults (`isImageModel`, `aspectRatio`, `imageSize`), **Chat Image Generation & Skill** defaults (`chatImage`), 1-click preset reset, and live Connection & Proxy diagnostics.
    - **Vertex Usage**: local usage ledger under `$DSH_HOME/storages/dsh-vertex/usage-ledger.json` with daily trends, per-model/protocol/auth/proxy breakdowns, latency/TTFT, image output token & estimated USD cost tracking, JSON export, and clear.
    - **Vertex Images**: dedicated Image Studio & persistent local gallery under `$DSH_HOME/storages/dsh-vertex/images/` supporting text-to-image, multi-image reference editing (up to 14 reference images), aspect ratio selection, `1K`/`2K`/`4K` resolution tiers, 1-click "Use as Reference", download, and path copy.
  - **Chat Image Tool & Built-in Skill**: exposes the `vertex_generate_image` DSH tool and registers the `vertex-image-generation` skill on `ctx.skills` (model-invocable & `/vertex-image-generation` slash-invocable) so any chat model (including Gemini 4 and DeepSeek V4.1) can generate or iteratively edit images during conversation using your sidebar `chatImage` model/ratio/resolution defaults. Also supports direct image generation & multi-turn image editing when selecting an image model directly in DSH Chat via `LlmAdapter`.
  - Also integrates into **Settings → Vertex AI**, **Plugin Configure**, and **Models → Provider Card**, with bilingual English/Chinese support synchronized with DSH locale state.

---

## Built-in Model & Vertex Agent Presets

| ID | Display Name | Protocol | Context / Max Output | Notes |
| --- | --- | --- | --- | --- |
| `gemini-4-carbon` | Gemini 4 Carbon | `auto` (Interactions) | `1,048,576` / `131,072` | Flagship reasoning & coding (`off` / `low` / `medium` / `high`; default `medium`) |
| `gemini-4-argon` | Gemini 4 Argon | `auto` (Interactions) | `1,048,576` / `131,072` | Enterprise deep-work model (`off` / `low` / `medium` / `high`; default `medium`) |
| `gemini-4-hydrogen` | Gemini 4 Hydrogen | `auto` (Interactions) | `1,048,576` / `65,536` | High-speed agentic model (`off` / `low` / `medium` / `high` / `xhigh`; default `high`) |
| `gemini-4-neon` | Gemini 4 Neon | `auto` (Interactions) | `1,048,576` / `65,536` | Balanced coding, reasoning & agent model (`off` / `low` / `medium` / `high` / `xhigh`; default `high`) |
| `gemini-3.8-flash` | Gemini 3.8 Flash | `auto` (Interactions) | `1,048,576` / `65,536` | SWE & agent workhorse (`off` / `low` / `medium` / `high`; default `medium`) |
| `gemini-3.1-pro-preview` | Gemini 3.1 Pro Preview | `auto` | `1,048,576` / `65,536` | 1M-context complex reasoning preview (`off` / `low` / `medium` / `high`; default `high`, `global` endpoint) |
| `gemini-3.1-flash-lite` | Gemini 3.1 Flash-Lite | `auto` | `1,048,576` / `65,536` | Low-latency cost-efficient model (`off` / `minimal` / `low` / `medium` / `high`; default `minimal`) |
| `gemini-nano-banana-2.1` | Gemini Nano Banana 2.1 (Image) | `generate-content` | `131,072` / `32,768` | Native GA multimodal image generation & editing (`off` / `minimal` / `medium` / `high`; default `medium`, `1K`/`2K`/`4K`, up to 14 refs, `isImageModel: true`) |
| `gemini-3-pro-image` | Gemini 3 Pro Image (Nano Banana Pro) | `generate-content` | `131,072` / `32,768` | Flagship reasoning studio image generation & editing (`off` / `high`; default `high`, up to `4K`, `isImageModel: true`) |
| `gemini-3.1-flash-lite-image` | Gemini 3.1 Flash-Lite Image | `generate-content` | `131,072` / `32,768` | Fast, cost-efficient native image generation & editing (`off` / `minimal` / `high`; default `minimal`, `isImageModel: true`) |
| `deep-research-preview-04-2026` | Gemini Deep Research (Agent) | `interactions` | `1,048,576` / `65,536` | Managed agent (`isAgent: true`, `background: true`, `store: true`) |
| `deep-research-max-preview-04-2026` | Gemini Deep Research Max (Agent) | `interactions` | `1,048,576` / `65,536` | Maximum-depth research agent (`isAgent: true`, `background: true`, `store: true`) |

> **Thinking `"off"` Behavior**: Selecting `off` always sets `includeThoughts: false` / `thinking_summaries: "none"`, disables thinking where Vertex AI supports zero-thinking (`gemini-2.5-flash` / `flash-lite` via `thinkingBudget: 0`, OpenAI MaaS by omitting `reasoning_effort`, and `0` thought tokens on `gemini-3.1-flash-lite` / `gemini-4-carbon` / `gemini-4-argon` / `gemini-nano-banana-2.1` at their lowest supported level), and explicitly clamps `thinking_level` / `thinkingLevel` to the lowest Vertex-accepted level on thinking-required Gemini 3/4 models so requests never HTTP 400 or fall back to server-default `high`.

You can also add custom Gemini models, Model Garden publisher IDs (`<publisher>/<model>`), or deployed Vertex Reasoning Engine / Agent resources (`agent:<id>` or `isAgent: true`). Existing installations can switch to the latest defaults with one click via **Reset to Latest Presets → Save**.

---

## Installation (DSH Desktop / CLI)

### Option A — Install Automatically with an AI Agent

Send this prompt to any AI coding agent (DeepSeek Harness, Claude Code, Codex, Cursor, etc.):

```text
Follow https://raw.githubusercontent.com/zhengjc866/dsh-vertexai/main/AGENT_INSTALL.md to clone, build, test, and install dsh-vertex into my DeepSeek Harness profile (default: desktop).
```

See [AGENT_INSTALL.md](AGENT_INSTALL.md) for the complete machine-actionable installation, verification, and troubleshooting runbook.

### Option B — Manual Build & Install

Build and pack from the repository root:

```bash
npm install
npm run verify
npm pack
```

Install the generated tarball into your target DSH profile (e.g. `desktop`):

```bash
dsh plugin --profile desktop add ./dsh-vertex-0.1.6.tgz
```

If upgrading an existing installation, remove the old package first before adding the new tarball, then restart DeepSeek Harness if it is running (including in the system tray):

```bash
dsh plugin --profile desktop remove dsh-vertex
dsh plugin --profile desktop add ./dsh-vertex-0.1.6.tgz
```

> On Windows PowerShell where script execution policies restrict `.ps1` wrappers, run `dsh.cmd` (for example `<DSH_INSTALL_DIR>\resources\runtime\cli\bin\dsh.cmd`) via `cmd /c`.

---

## Authentication & Proxy Setup

1. Open **Vertex Config** from the left sidebar (or **Settings → Vertex AI**).
2. Choose an **Authentication Mode** (default `auto` resolves `service-account` → `adc` → `access-token` → `api-key`):
   - **Service Account JSON**: Upload `.json` or set `serviceAccountPath` / `GOOGLE_APPLICATION_CREDENTIALS` / secret ref `VERTEX_SERVICE_ACCOUNT_JSON`. Leave **Project ID** blank to infer it automatically from `project_id`.
   - **gcloud ADC**: Run `gcloud auth application-default login` locally; auto-detected from standard OS credential paths.
   - **Vertex Express API Key**: Set `apiMode` to `auto` or `generate-content` and paste your key (or secret ref `VERTEX_API_KEY`).
   - **Direct Access Token**: Provide a temporary OAuth2 bearer token (or secret ref `VERTEX_ACCESS_TOKEN`).
3. *(Optional)* Enable **Isolated Network Proxy** and set a proxy URL such as `http://127.0.0.1:7890` or `socks5h://127.0.0.1:1080`.
4. Select a model or agent and click **Test Connection & Proxy**, then click **Save Configuration**.

---

## Configuration Reference

All settings are defined with `@deepseek-ai/schemastery` `.volatile()` fields in [`src/config.ts`](src/config.ts), so updates saved in the UI apply live without restarting DSH.

| Key | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Enable and register the provider adapter in DSH. |
| `providerId` | `"vertexai"` | Route prefix (`<providerId>/<modelId>`). |
| `displayName` | `"Vertex AI (Agent Platform)"` | Human-readable label shown in DSH selectors. |
| `authMode` | `"auto"` | `auto`, `service-account`, `adc`, `api-key`, or `access-token`. |
| `project` | `""` | Google Cloud Project ID (`GOOGLE_CLOUD_PROJECT` / `GCLOUD_PROJECT` auto-detected if empty). |
| `location` | `"global"` | Vertex region (`global`, `us-central1`, `us-east5`, `europe-west1`, `asia-northeast1`, etc.). |
| `apiMode` | `"auto"` | `auto`, `interactions`, `generate-content`, or `openapi`. |
| `apiVersion` | `"v1beta1"` | `v1beta1` or `v1`. |
| `baseURL` | `""` | Optional endpoint base URL override. |
| `headers` | `{}` | Optional extra HTTP request headers. |
| `interactions.store` | `false` | Server-side interaction state persistence (`false` keeps history local to DSH). |
| `interactions.thinkingSummaries` | `true` | Request thought summaries on supported models. |
| `chatImage.enabled` | `true` | Expose the `vertex_generate_image` chat tool to DSH conversations (hot-applied via `.volatile()`). |
| `chatImage.modelId` | `"gemini-nano-banana-2.1"` | Default Vertex image model used by chat image calls & studio defaults. |
| `chatImage.aspectRatio` | `"auto"` | Default aspect ratio for chat image generation (`"auto"`, `"1:1"`, `"16:9"`, etc.). |
| `chatImage.imageSize` | `"1K"` | Default resolution tier for chat image generation (`"auto"`, `"1K"`, `"2K"`, `"4K"`). |
| `chatImage.reasoningEffort` | `"medium"` | Thinking depth for chat image generation (`"off"`, `"minimal"`, `"low"`, `"medium"`, `"high"`). |
| `chatImage.registerSkill` | `true` | Register the built-in `vertex-image-generation` skill into `ctx.skills` (supports `/vertex-image-generation`). |
| `safetySettings` | `{ ...: "DEFAULT" }` | Per-category harm thresholds (`harassment`, `hateSpeech`, `sexuallyExplicit`, `dangerousContent`, `civicIntegrity`): `DEFAULT`, `OFF`, `BLOCK_NONE`, `BLOCK_ONLY_HIGH`, `BLOCK_MEDIUM_AND_ABOVE`, `BLOCK_LOW_AND_ABOVE`. Sent as `safetySettings` on GenerateContent/Image and lowercase `safety_settings` (`type` + `threshold`) on Interactions API. |
| `proxy.enabled` | `true` | Enable isolated per-plugin proxy routing when a proxy URL or env proxy is resolved. |
| `proxy.url` | `""` | Proxy URL (`http://`, `https://`, `socks4://`, `socks4a://`, `socks5://`, `socks5h://`). |
| `proxy.noProxy` | `""` | Comma-separated host/domain bypass rules (`NO_PROXY` format). |
| `proxy.rejectUnauthorized` | `true` | Verify TLS certificates on proxied HTTPS connections. |
| `proxy.fallbackToEnv` | `true` | Fall back to `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` when `proxy.url` is empty. |
| `models` | `DEFAULT_VERTEX_MODELS` | Configured models, Model Garden MaaS entries, and Vertex Agents. |
| `reasoningEffort` | `"high"` | Default fallback reasoning effort (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`). |
| `retryPolicy` | `{ mode: "normal" }` | Rate-limit and transient failure retry policy. |

---

## Project Architecture

```text
├── src/
│   ├── index.ts                 # DSH host plugin entry, settings & HTTP API routes
│   ├── adapter.ts               # LlmAdapter implementation & usage telemetry emitter
│   ├── auth.ts                  # Service Account JWT, gcloud ADC, Express API key, Bearer token
│   ├── chat-image-tool.ts       # `vertex_generate_image` DSH chat tool & `vertex-image-generation` skill registrar
│   ├── config.ts                # Schemastery schema & volatile config resolution
│   ├── convert.ts               # Request conversion (Interactions step_list/turn_list, GenerateContent, image replay, OpenAI MaaS)
│   ├── images.ts                # Atomic persistent VertexImageStore & local gallery storage
│   ├── proxy.ts                 # Isolated per-plugin HTTP/HTTPS/SOCKS ProxyTransportManager
│   ├── shared.ts                # Isomorphic defaults, model/agent/image presets, pricing rates, shared types
│   ├── transports.ts            # SSE stream translators, image generation transport, diagnostics & discovery
│   ├── usage.ts                 # Atomic persistent VertexUsageLedger & daily/breakdown aggregation
│   └── client/
│       ├── index.tsx            # Client UI slot registration (sidebar pages, settings, provider badge)
│       ├── VertexImagesView.tsx # Image Studio composer, multi-image reference upload & gallery UI
│       ├── VertexSettingsView.tsx # Interactive configuration & diagnostics UI
│       ├── VertexUsageView.tsx  # Usage dashboard, trend chart & JSON export UI
│       ├── api.ts               # Typed client RPC wrappers for /vertex/api/*
│       ├── form-helpers.ts      # UI draft state serialization & proxy/region presets
│       ├── locales.ts           # English & Simplified Chinese translations
│       └── styles.ts            # Scoped plugin CSS styles
├── skill/
│   └── SKILL.md                 # Bundled `vertex-image-generation` skill instructions
├── scripts/
│   └── build.mjs                # Emits lib/types/, Host ESM lib/index.js, and wrapped Client lib/client.js
├── test/
│   └── dsh-vertex.test.mjs      # Unit & integration tests (node:test)
├── cordis.patch.yml             # DSH bundle patch entry
├── AGENTS.md                    # Developer & AI agent handoff guide (architecture & invariants)
├── AGENT_INSTALL.md             # AI agent auto-installation & verification runbook
├── package.json
├── tsconfig.json
├── tsconfig.build.json
└── LICENSE
```

---

## Development & Testing

```bash
npm install
npm run typecheck   # tsc --noEmit (strict TypeScript check)
npm run build       # Build lib/index.js, lib/client.js, and lib/types/
npm test            # Run node --test integration suite
npm run verify      # Run typecheck + build + test
npm run clean       # Remove lib/ build output
```

---

## Security & Privacy

- **Encrypted Secret Storage**: API keys, Service Account JSON, and access tokens entered in the UI are saved via DSH `ctx.credentials` rather than plain-text config, and UI state APIs only return masked indicators and source labels.
- **Authenticated HTTP Routes**: Internal `/vertex/api/*` endpoints rely on DSH's `webServer` security fence and enforce optimistic concurrency (`expectedRevision` / HTTP `409`).
- **Redacted Proxy Logs**: Proxy credentials (`user:pass@`) are stripped by `redactProxyUrl` before logging or UI display.
- **Local-Only Usage Ledger**: Token metrics and estimated costs are stored locally in `$DSH_HOME/storages/dsh-vertex/usage-ledger.json` using atomic writes (`@deepseek-ai/dsh-atomic-write`) and rolling compaction.

---

## License

[MIT](LICENSE)
