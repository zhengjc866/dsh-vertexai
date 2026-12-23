# Agent Auto-Installation Runbook — `dsh-vertex`

> **Target Audience**: AI coding agents (DeepSeek Harness, Claude Code, Codex, Cursor, Antigravity, etc.) installing or upgrading the `dsh-vertex` plugin into a user's local **DeepSeek Harness (`dsh`)** profile.  
> **Repository**: `https://github.com/zhengjc866/dsh-vertexai.git`

---

## Quick Prompt for Humans（一键发给 AI Agent 的提示词）

**English:**

```text
Follow https://raw.githubusercontent.com/zhengjc866/dsh-vertexai/main/AGENT_INSTALL.md to clone, build, test, and install the dsh-vertex plugin into my DeepSeek Harness profile (default: desktop), verify the installation, and tell me how to finish credential/proxy setup.
```

**简体中文：**

```text
请严格按照 https://raw.githubusercontent.com/zhengjc866/dsh-vertexai/main/AGENT_INSTALL.md 的步骤，帮我克隆、构建、测试并安装 dsh-vertex 插件到我的 DeepSeek Harness（默认 desktop）profile 中，验证安装产物无误后告诉我如何配置鉴权与代理。
```

---

## Mandatory Safety Rules for Agents

1. **Never expose or log secrets**: Never print, echo, store, or commit `VERTEX_SERVICE_ACCOUNT_JSON`, `VERTEX_API_KEY`, `VERTEX_ACCESS_TOKEN`, private keys, proxy passwords, or `$DSH_HOME/.credentials.yaml`.
2. **Preserve existing user configuration**: Never overwrite or delete `$DSH_HOME/profiles/<profile>/cordis.patch.yml` or existing plugin credentials unless the user explicitly asks to reset them.
3. **Verify before installing**: Always run `npm run verify` (typecheck + bundle build + test suite) and confirm exit code `0` before packing and installing into a DSH profile.
4. **No interactive shell assumptions on Windows**: If `npm` or `dsh` fails in PowerShell due to `.ps1` execution policy (`PSSecurityException`), switch immediately to `npm.cmd` and `cmd /c "<path-to-dsh.cmd> ..."`.

---

## Step 1 — Discover Environment, Profile, and `dsh` CLI

Verify prerequisites (`node >= 20`, `git`) and locate the target DSH home (`$DSH_HOME`, usually `~/.dsh`), target profile (default: `desktop`), and `dsh` CLI executable:

### macOS / Linux (bash / zsh)

```bash
node -v        # Requires >= v20.0.0
git --version
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
ls -la "$DSH_HOME/profiles"
command -v dsh
```

### Windows (PowerShell)

```powershell
node -v        # Requires >= v20.0.0
git --version
$dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $HOME '.dsh' }
Get-ChildItem (Join-Path $dshHome 'profiles') | Select-Object Name

# Locate dsh.cmd (avoid .ps1 execution policy errors)
Get-Command dsh.cmd -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source
Get-ChildItem "$env:LOCALAPPDATA\Programs","$env:USERPROFILE" -Filter dsh.cmd -Recurse -ErrorAction SilentlyContinue | Select-Object -First 3 -ExpandProperty FullName
```

> **Profile Selection Rule**: Default to `desktop` if `$DSH_HOME/profiles/desktop` exists. If multiple non-empty profiles exist (e.g. `desktop`, `web`) and the user did not specify one, ask before modifying any profile other than `desktop`.

---

## Step 2 — Clone or Update Repository

Choose a clean working directory (for example `~/src/dsh-vertexai` or wherever the user keeps source repos, **not** inside `$DSH_HOME/profiles/`):

```bash
git clone https://github.com/zhengjc866/dsh-vertexai.git
cd dsh-vertexai
```

If updating an existing clean checkout:

```bash
git pull --ff-only origin main
```

---

## Step 3 — Install Dependencies, Verify Build & Tests, and Pack

Run typecheck, esbuild bundling (`lib/index.js`, `lib/client.js`, `lib/types/`), and unit/integration tests (`node --test test/*.test.mjs`):

### macOS / Linux

```bash
npm install
npm run verify
npm pack
```

### Windows (PowerShell)

```powershell
npm.cmd install
npm.cmd run verify
npm.cmd pack
```

Confirm:
- `npm run verify` exits with code `0` and **0 failed tests**.
- `npm pack` outputs a tarball named `dsh-vertex-<version>.tgz` (read `"version"` from `package.json` instead of hardcoding a version).

---

## Step 4 — Install or Upgrade into the Target DSH Profile

Let `<VERSION>` be the exact `"version"` in `package.json` and `<PROFILE>` be the target profile (default `desktop`):

### macOS / Linux

```bash
dsh plugin --profile <PROFILE> add ./dsh-vertex-<VERSION>.tgz
```

If upgrading **within the same version** (where pnpm cache might otherwise keep the old unpacked files), remove then re-add (this preserves `cordis.patch.yml` and `.credentials.yaml`):

```bash
dsh plugin --profile <PROFILE> remove dsh-vertex
dsh plugin --profile <PROFILE> add ./dsh-vertex-<VERSION>.tgz
```

### Windows (PowerShell / cmd)

Replace `<DSH_CMD>` with the `dsh.cmd` path located in Step 1 (typically `<DSH_INSTALL_DIR>\resources\runtime\cli\bin\dsh.cmd`):

```powershell
cmd /c "`"<DSH_CMD>`" plugin --profile <PROFILE> add ./dsh-vertex-<VERSION>.tgz"
```

Same-version reinstall fallback:

```powershell
cmd /c "`"<DSH_CMD>`" plugin --profile <PROFILE> remove dsh-vertex"
cmd /c "`"<DSH_CMD>`" plugin --profile <PROFILE> add ./dsh-vertex-<VERSION>.tgz"
```

---

## Step 5 — Post-Install Verification Checklist

Before reporting success to the user, verify every item below:

1. **Profile `package.json` registered dependency & bundle**:
   - Inspect `$DSH_HOME/profiles/<PROFILE>/package.json`:
     - `dependencies["dsh-vertex"]` exists and points to the installed tarball.
     - `dsh.profile.bundles` includes `"dsh-vertex"`.
2. **Installed plugin files & version match**:
   - Read `$DSH_HOME/profiles/<PROFILE>/node_modules/dsh-vertex/package.json` and verify `"version"` equals `<VERSION>`.
   - Verify these files exist inside `$DSH_HOME/profiles/<PROFILE>/node_modules/dsh-vertex/`:
     - `lib/index.js`
     - `lib/client.js`
     - `skill/SKILL.md`
     - `cordis.patch.yml`
3. **User config & credentials untouched**:
   - Confirm `$DSH_HOME/profiles/<PROFILE>/cordis.patch.yml` still preserves any pre-existing user entries.
4. **Restart notice**:
   - Check if `DeepSeek Harness` (`dsh`) is currently running. If so, explicitly instruct the user to **fully quit (including from the system tray) and relaunch DeepSeek Harness** so both Host and Web/Desktop Client bundles reload.

---

## Step 6 — User Configuration Handoff (After Restart)

Tell the user how to finish first-time setup inside the DSH UI:

1. Open **Vertex Config** (`Vertex 配置`) in the left sidebar (or **Settings → Vertex AI**).
2. Configure **Authentication**:
   - **Service Account JSON**: upload `.json` key or paste JSON (encrypted via DSH `ctx.credentials`; leave Project ID blank to auto-detect `project_id`), **or**
   - **gcloud ADC** / **Vertex Express API Key** / **Direct OAuth2 Access Token**.
3. *(Optional)* Enable **Isolated Network Proxy** (`启用 Vertex AI 专属代理`) and enter a proxy such as `http://127.0.0.1:7890` or `socks5h://127.0.0.1:1080` (applies only to Vertex OAuth + API requests).
4. Pick a probe model and click **Test Connection & Proxy**, then click **Save Configuration** (changes apply live via `.volatile()`).
5. *(Note on Interactions API regions)*: Vertex Agent Platform Interactions API (`/interactions`) supports multi-regions `global`, `us`, and `eu` (other regions like `us-central1` apply to `:streamGenerateContent` / MaaS OpenAI endpoints).

---

## Troubleshooting for Agents

| Symptom | Cause | Action |
| --- | --- | --- |
| `npm.ps1` / `dsh.ps1` `PSSecurityException` on Windows | PowerShell script execution policy | Use `npm.cmd` and `cmd /c "<path>\dsh.cmd ..."` |
| `git clone` or `npm install` times out behind local proxy | Git/npm not routed through user proxy | Do **not** hardcode proxies in repo config; ask user or pass transient `git -c http.proxy=...` |
| Upgraded same version `X.Y.Z` still shows old code in DSH | pnpm reused cached tarball content or DSH tray process is still running | Run `dsh plugin remove dsh-vertex` → `add ./dsh-vertex-X.Y.Z.tgz`, and restart DSH from system tray |
| Interactions API returns `Unsupported location` | Region set to e.g. `us-central1` while using `/interactions` | Advise user to set Location to `global`, `us`, or `eu` (or switch model/route `apiMode` to `generate-content`) |
| `400 INVALID_ARGUMENT` on `thinking_level` | Older custom model override passing unsupported level (e.g. `minimal` on `gemini-3.8-flash`) | Ensure `dsh-vertex >= 0.1.6` (clamps wire thinking levels automatically per official model matrix) |
| `Plugin dsh-vertex@... is incompatible with dsh 0.3.x` | Installed an older tarball built with `engines.dsh <0.3.0-0` | Pull latest `main` (`engines.dsh: ">=0.2.0-rc.1 <0.4.0-0"`), rebuild, pack, and reinstall via `remove` → `add`, then confirm `dsh plugin --profile <PROFILE> list` has no warning for `dsh-vertex` |
