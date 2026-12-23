# AGENTS.md — Developer & Agent Handoff Guide (`dsh-vertex`)

This file gives incoming AI coding agents and maintainers the architecture, verified Vertex AI / DSH invariants, build/test workflow, and safety rules needed to work on `dsh-vertex` safely from turn 1.

---

## 1. Project Summary

- **Package**: `dsh-vertex` (DeepSeek Harness plugin, ESM host bundle + `__ModuleLoader__`-wrapped React client bundle)
- **Purpose**: Connects **DeepSeek Harness (`dsh`)** to **Google Cloud Vertex AI**, **Gemini Enterprise Agent Platform API** (`/interactions`), native Gemini (`:streamGenerateContent` / `:generateContent`), native image generation (Nano Banana / Gemini Image), and **Vertex Model Garden MaaS** (`/endpoints/openapi/chat/completions`), with isolated per-plugin HTTP/HTTPS/SOCKS proxy routing and dedicated DSH Web/Desktop UI panels.
- **DSH Runtime Compatibility**: `engines.dsh: ">=0.2.0-rc.1 <0.4.0-0"` (verified on both DSH `0.2.x` and `0.3.0-rc.4`; `node >= 20`).
- **Automated end-user installation runbook**: See [`AGENT_INSTALL.md`](AGENT_INSTALL.md).

---

## 2. Architecture Map

```text
src/
├── index.ts                 # Host entry (`apply`), volatile config reads, adapter/tool/skill lifecycle, fenced `/vertex/api/*` HTTP routes
├── adapter.ts               # `VertexLlmAdapter extends LlmAdapter`, effort metadata (`EFFORT_LABELS`), model resolution & stream dispatch
├── auth.ts                  # Service Account RS256 JWT, gcloud ADC (Win/POSIX), Express API Key, Bearer token, SA/token caching
├── chat-image-tool.ts       # `vertex_generate_image` DSH chat tool & `vertex-image-generation` skill registrar (`ctx.skills`)
├── config.ts                # Schemastery `Config` schema (`.volatile()` fields), `unwrapVolatile`, `readPlainPluginConfig`, `resolvePluginConfig`
├── convert.ts               # Request conversion: Interactions (`step_list`/`turn_list`), GenerateContent, OpenAI MaaS, thinking clamping, dual-wire `safetySettings`
├── images.ts                # Atomic local image gallery (`VertexImageStore`, `$DSH_HOME/storages/dsh-vertex/images/`)
├── proxy.ts                 # Isolated per-plugin HTTP/HTTPS/SOCKS4/4a/5/5h `ProxyTransportManager` with 60s keep-alive pooling
├── shared.ts                # Isomorphic types, `DEFAULT_VERTEX_MODELS`, `getDefaultModelThinkingProfile`, pricing table (`estimateVertexCostUsd`), helpers (ZERO `node:*` imports!)
├── transports.ts            # SSE stream translators, gzip upload (`>= 4 KB` + 415 fallback), 400 `turn_list`→`step_list` adaptation, image generation transport, diagnostics & model discovery
├── usage.ts                 # Atomic persistent `VertexUsageLedger` (`$DSH_HOME/storages/dsh-vertex/usage-ledger.json`) with mtime cache & `$0` historical re-estimation
└── client/
    ├── index.tsx            # Client entry (`apply`): registers 6 DSH UI slots + scoped CSS + bilingual locales
    ├── VertexSettingsView.tsx # Vertex Config UI (routing, auth, proxy, models/thinking checkboxes, chatImage, safetySettings, diagnostics)
    ├── VertexUsageView.tsx  # Usage dashboard, daily charts, breakdowns, JSON export
    ├── VertexImagesView.tsx # Image Studio composer, up to 14 reference images, gallery
    ├── api.ts               # Typed `/vertex/api/*` fetch helpers
    ├── form-helpers.ts      # UI draft <-> `VertexPluginConfig` serialization
    ├── locales.ts           # English (`EN_DICT`) & Simplified Chinese (`ZH_DICT`) copy
    └── styles.ts            # Scoped `.dvx-*` CSS stylesheet
scripts/build.mjs            # Emits `lib/types/`, Host ESM `lib/index.js`, and wrapped Client `lib/client.js`
skill/SKILL.md               # Bundled `vertex-image-generation` skill instructions
test/dsh-vertex.test.mjs     # Comprehensive `node:test` unit + live mock proxy/SSE/lifecycle integration suite
cordis.patch.yml             # DSH bundle patch entry
```

---

## 3. Critical Invariants (Do Not Break)

### A. DSH Host & Client Runtime Compatibility (`0.2.x` & `0.3.x`)
1. **DSH plugin compatibility gate (`dsh-app-boot`)**:
   - DSH checks `engines.dsh` first via `semver.satisfies(runtimeVersion, range, { includePrerelease: true })` (if `engines.dsh` is present, it decides alone; otherwise DSH checks all `@deepseek-ai/dsh*` `peerDependencies`).
   - Keep both `engines.dsh`, `dshhub.compatibility.dsh`, and `@deepseek-ai/dsh-*` `peerDependencies` aligned whenever supporting a new DSH minor line (e.g. `<0.4.0-0` for `0.2.x`–`0.3.x`).
2. **Avoid removed `0.2.x`-only exports**:
   - `@deepseek-ai/dsh-llm@0.3.0-rc.4` removed `assertUsableApiKey`. `src/auth.ts` intentionally uses a local `assertUsableApiKey()` helper instead of importing it from `@deepseek-ai/dsh-llm`.
   - When bumping DSH versions, always smoke-test loading `lib/index.js` against the target DSH runtime's bundled `@deepseek-ai/*` packages before shipping.
3. **Schemastery `.volatile()` config rule (`src/config.ts`)**:
   - Import `z` strictly from `@deepseek-ai/schemastery` and keep every top-level field `.volatile()` so settings saved in the UI apply live without restarting DSH.
   - Always read config values through `unwrapVolatile` / `readPlainPluginConfig`.
4. **Isomorphic `src/shared.ts` & Client Bundle (`scripts/build.mjs`)**:
   - `src/shared.ts` is bundled into browser code (`lib/client.js`) — **never** import `node:*` modules there.
   - Client bundle `lib/client.js` must remain wrapped for `window.__ModuleLoader__` (handled by `scripts/build.mjs`).
   - Client registers 6 DSH slots (`settings.section`, `settings.section.icon`, `plugins.bundle.config`, `settings.models.provider-card`, `sidebar.panellist`, `main`) — verify slot contracts if DSH changes UI slots.
5. **Strict Proxy Isolation (`src/proxy.ts`)**:
   - Never mutate `globalThis.fetch` or `process.env`.
   - Every network call (both `oauth2.googleapis.com` token exchange and Vertex API calls) must go through `ProxyTransportManager`.

### B. Live-Verified Vertex AI Wire Contracts
Never guess Vertex API schemas; these behaviors were verified live against `aiplatform.googleapis.com/v1beta1`:

1. **Interactions API (`/interactions`)**:
   - **Thinking levels**: `generation_config.thinking_level` strictly accepts `'minimal' | 'low' | 'medium' | 'high' | 'xhigh'`. It rejects `'none'`/`'off'` and rejects `thinking_budget` (HTTP 400).
   - **Critical `'off'` rule**: Omitting `thinking_level` makes Vertex fall back to server-default `high`/`medium` thinking. Therefore, when `effort === 'off'` on Gemini 3/4/Nano Banana models, `resolveInteractionsThinkingLevel` **must** emit the model's lowest supported level (`'low'` on Gemini 4 / 3.8 Flash / 3.1 Pro / 3 Pro; `'minimal'` on 3.1 Flash-Lite / Nano Banana) **and** set `thinking_summaries: 'none'`.
   - **`safety_settings` schema**: Uses lowercase `{ type, threshold }` (e.g. `type: 'harassment'`, `threshold: 'block_none' | 'off'`), **not** GenerateContent's uppercase `{ category, threshold }`. Agent calls (`isAgent: true`) omit `safety_settings` and `generation_config`.
   - **Input format (`step_list` vs `turn_list`)**: Gemini 4 and 3.8 models require `step_list`; legacy models use `turn_list`. `src/transports.ts` automatically adapts on HTTP 400 and caches per model/endpoint.
   - **Thought-token billing**: Interactions SSE reports `total_thought_tokens` separately from `total_output_tokens` on many models; `src/transports.ts` adds it into `outputTokens` when not already folded.
   - **Regions**: `/interactions` supports `global`, `us`, `eu`.
2. **Native GenerateContent (`:streamGenerateContent` / `:generateContent`)**:
   - **Thinking levels**: Gemini 4 rejects `thinkingBudget: 0` and `thinkingLevel: 'MINIMAL'` (HTTP 400); lowest valid is `{ includeThoughts: false, thinkingLevel: 'LOW' }`. Gemini 3.1 Flash-Lite / Nano Banana 2.1 / 3.1 Flash-Lite Image accept `{ includeThoughts: false, thinkingLevel: 'MINIMAL' }`. Gemini 2.5 uses `thinkingBudget` (`0` for Flash/Lite, `128` minimum for Pro).
   - **`safetySettings` schema**: Uppercase `{ category: 'HARM_CATEGORY_*', threshold: 'OFF' | 'BLOCK_NONE' | ... }` (`DEFAULT` entries are omitted).
   - **Thought-draft images**: Inline image parts with `part.thought === true` must be skipped so intermediate reasoning sketches are not saved to the gallery or returned as final images.
   - **Gzip upload**: Requests `>= 4 KB` on Interactions and GenerateContent use `Content-Encoding: gzip` with automatic uncompressed fallback + endpoint caching on HTTP `415`.
3. **Default Presets (`DEFAULT_VERTEX_MODELS` in `src/shared.ts`)**:
   - Keep built-in defaults Google/Vertex models & managed Deep Research agents only (MaaS `openapi` protocol remains supported for user-added models, not in default presets).

---

## 4. Development, Verification & Local DSH Sync Commands

### Standard Verification (Always run before committing or packing)

**macOS / Linux:**
```bash
npm install
npx tsc --noEmit --noUnusedLocals --noUnusedParameters
npm run verify
npm pack
```

**Windows PowerShell 5.1** (`.ps1` wrappers are often blocked and `&&` is unsupported in PS 5.1):
```powershell
npm.cmd install
npx.cmd tsc --noEmit --noUnusedLocals --noUnusedParameters; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
npm.cmd run verify; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
npm.cmd pack
```

`npm run verify` runs:
1. `tsc --noEmit`
2. `node scripts/build.mjs` (outputs `lib/index.js`, `lib/client.js`, `lib/types/`)
3. `node --test test/*.test.mjs` (currently 13 test suites covering config, proxy HTTP/SOCKS5h, auth, payload conversion, SSE streams, lifecycle/routes, usage ledger, image models, chat image tool/skill, gzip/billing, and safetySettings)

### Syncing Local Changes to a User's DSH Profile
When reinstalling under the **same package version** (e.g. `0.1.6`), pnpm may reuse cached tarball contents unless you remove first:

```bash
dsh plugin --profile desktop remove dsh-vertex
dsh plugin --profile desktop add ./dsh-vertex-<version>.tgz
dsh plugin --profile desktop list
```

On Windows PowerShell, invoke `dsh.cmd` via `cmd /c "<path-to-dsh.cmd> ..."`. After installing:
1. Verify `dsh plugin --profile desktop list` shows **zero** incompatibility warnings for `dsh-vertex`.
2. Verify SHA-256 hash parity of `lib/index.js` and `lib/client.js` between workspace `lib/` and `$DSH_HOME/profiles/desktop/node_modules/dsh-vertex/lib/`.
3. Remind the user to **fully quit DeepSeek Harness (including the system tray) and relaunch**.

---

## 5. Privacy, Security & Git Hygiene Rules

1. **Zero PII / Secrets in the repository**: Never commit usernames, local machine paths, GCP Project IDs, personal proxy ports, Service Account JSON, private keys, API keys, or OAuth tokens.
2. **Never overwrite user runtime config**: Do not modify `$DSH_HOME/profiles/<profile>/cordis.patch.yml` or `$DSH_HOME/.credentials.yaml` unless explicitly instructed.
3. **Never commit build artifacts**: `lib/`, `node_modules/`, and `*.tgz` are gitignored — verify with `git status --short` before committing.
4. **Update both READMEs**: Keep [`README.md`](README.md) and [`README.zh.md`](README.zh.md) in sync when adding features, presets, or config keys.
