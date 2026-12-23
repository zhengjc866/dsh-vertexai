# dsh-vertex（Vertex AI & Agent Platform 插件）

[English](README.md) | **简体中文**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-green.svg)](https://nodejs.org/)
[![DSH Plugin](https://img.shields.io/badge/DSH-0.2.x%20%7C%200.3.x-6366f1.svg)](package.json)

**dsh-vertex** 是为 **DeepSeek Harness (`dsh`)** 编写的 **Google Cloud Vertex AI**、**Gemini Enterprise Agent Platform API** 与 **Vertex Model Garden MaaS**（`aiplatform.googleapis.com`）Provider 插件，内置插件级网络代理隔离与原生 DSH Web/Desktop 配置及用量统计界面。

---

## 核心特性

- **完整支持 Vertex AI 与 Agent Platform 三大协议**：
  - **Agent Platform Interactions API**（`/interactions`）：
    - 同时支持新版 **steps-based** 协议（`step_list` 输入：`user_input`、`thought`、`function_call`、`function_result`、`model_output`；SSE 事件：`interaction.created`、`step.start`、`step.delta`、`step.stop`、`interaction.completed` 与 `steps`）及传统 **turns-based** 协议（`turn_list` / `outputs` / `content.*`），支持 HTTP `400` 协议格式自动适配、`global` / `us` / `eu` 多区域端点路由及格式缓存。
    - 支持思考摘要（`thinkingSummaries`）、多轮对话 `thoughtSignature` 忠实回放、默认无状态 `store: false`（由 DSH 完整托管本地历史），以及托管/自建 **Vertex Agent**（`agent:<id>` 或 `isAgent: true`，自动为 Deep Research Agent 携带 `background: true` 与 `store: true`）。
  - **原生 Gemini GenerateContent**（`:streamGenerateContent?alt=sse`）：
    - 支持区域/全球项目端点及 **Vertex Express Mode**（`x-goog-api-key`）、`parametersJsonSchema` 工具定义清洗、多模态工具响应、`thoughtSignature` 保留，以及 Gemini 3/4 `thinkingConfig.thinkingLevel`（`LOW` / `MEDIUM` / `HIGH` / `XHIGH`）。
  - **低延迟传输优化**：
    - 对较大 JSON 请求体（Interactions 与 GenerateContent `>= 4 KB`）自动启用 `Content-Encoding: gzip` 压缩并在遇阻时自动回退明文，同时配合 60 秒 HTTP/SOCKS Keep-Alive 连接池与 OAuth2 Token / SA 解析缓存降低首字延迟。
  - **Vertex Model Garden MaaS OpenAI 兼容端点**（`/endpoints/openapi/chat/completions`）：
    - 原生支持 `deepseek-ai/*`、`meta/*`、`qwen/*`、`mistralai/*`、`openai/*`、`anthropic/*`、`google/*`、`zai-org/*`、`minimaxai/*` 等出版商 MaaS 模型。
- **全形态 Google Cloud 鉴权支持**：
  - **Service Account JSON**：支持界面上传 `.json` 或粘贴密钥内容（通过 DSH `ctx.credentials` 加密存储）、指定本地文件或读取 `GOOGLE_APPLICATION_CREDENTIALS`，本地完成 RS256 JWT 签名换取 OAuth2 Access Token。
  - **本地 gcloud ADC**：自动检测 `%APPDATA%\gcloud\application_default_credentials.json`（Windows）、`$XDG_CONFIG_HOME/gcloud` 及 `~/.config/gcloud/...`。
  - **Vertex Express API Key**（`x-goog-api-key`）。
  - **直接 OAuth2 Bearer Access Token**。
- **插件级隔离网络代理**：
  - 支持 `http://`、`https://`、`socks4://`、`socks4a://`、`socks5://`、`socks5h://`（推荐，由代理侧解析 DNS），支持 `user:pass@` 账密、`NO_PROXY` 绕过规则、TLS 证书校验开关与环境变量回退（`HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`）。
  - **同时覆盖** OAuth2 令牌交换（`oauth2.googleapis.com`）与模型/Agent 调用，不篡改 DSH 全局 `fetch` 或 `process.env`。
- **DSH Web / Desktop 原生界面**：
  - 在 **左侧导航栏** 注册三个工作区页面（`sidebar.panellist` + `main`）：
    - **Vertex 配置**：完整配置编辑、上传 `.json` 密钥、代理预设、从 Vertex 目录发现模型、支持单模型生图属性配置（`isImageModel`、默认画幅与清晰度）、**聊天生图默认模型与内置 Skill 配置**（`chatImage`）、一键恢复最新默认列表及连接与代理在线诊断。
    - **Vertex 用量**：持久化账本 `$DSH_HOME/storages/dsh-vertex/usage-ledger.json`，统计每日趋势、按模型/协议/鉴权/代理维度拆分、延迟与 TTFT、生图 Output Token 与参考 USD 估算费用、导出 JSON 与清空记录。
    - **Vertex 生图**：专用原生生图工坊与本地持久画廊（`$DSH_HOME/storages/dsh-vertex/images/`），支持文生图、多参考图融图改图（最多 14 张参考图）、画幅比例与 `1K`/`2K`/`4K` 分辨率选择、一键“设为参考图继续改图”、下载及路径复制。
  - **聊天生图工具与内置 Skill**：向 DSH 对话注册 `vertex_generate_image` 工具与 `vertex-image-generation` Skill（支持模型自主按需调用与 `/vertex-image-generation` 手动触发），让任意对话模型（如 Gemini 4、DeepSeek V4.1）都能按侧栏 `chatImage` 设置直接在聊天中生图或多轮改图；同时也支持在对话模型下拉框直接选中生图模型通过 `LlmAdapter` 多轮生图。
  - 同时集成 **设置 → Vertex AI**、插件管理配置页及模型提供方状态卡片，中英文界面随 DSH 语言设置实时切换。

---

## 内置预设模型与 Vertex Agent 列表

| ID | 显示名称 | 协议 | 上下文 / 最大输出 | 说明 |
| --- | --- | --- | --- | --- |
| `gemini-4-carbon` | Gemini 4 Carbon | `auto`（Interactions） | `1,048,576` / `131,072` | 旗舰推理与复杂编程模型（`off` / `low` / `medium` / `high`，默认 `medium`） |
| `gemini-4-argon` | Gemini 4 Argon | `auto`（Interactions） | `1,048,576` / `131,072` | 企业级长程深度分析模型（`off` / `low` / `medium` / `high`，默认 `medium`） |
| `gemini-4-hydrogen` | Gemini 4 Hydrogen | `auto`（Interactions） | `1,048,576` / `65,536` | 高速编码与多模态 Agent 模型（`off` / `low` / `medium` / `high` / `xhigh`，默认 `high`） |
| `gemini-4-neon` | Gemini 4 Neon | `auto`（Interactions） | `1,048,576` / `65,536` | 均衡高性能编码、推理与 Agent 模型（`off` / `low` / `medium` / `high` / `xhigh`，默认 `high`） |
| `gemini-3.8-flash` | Gemini 3.8 Flash | `auto`（Interactions） | `1,048,576` / `65,536` | 软件工程与 Agent 主力模型（`off` / `low` / `medium` / `high`，默认 `medium`） |
| `gemini-3.1-pro-preview` | Gemini 3.1 Pro Preview | `auto` | `1,048,576` / `65,536` | 1M 上下文推理预览版（`off` / `low` / `medium` / `high`，默认 `high`，需使用 `global` 端点） |
| `gemini-3.1-flash-lite` | Gemini 3.1 Flash-Lite | `auto` | `1,048,576` / `65,536` | 低延迟高性价比模型（`off` / `minimal` / `low` / `medium` / `high`，默认 `minimal`） |
| `gemini-nano-banana-2.1` | Gemini Nano Banana 2.1 (Image) | `generate-content` | `131,072` / `32,768` | Vertex AI GA 原生多模态生图与改图（`off` / `minimal` / `medium` / `high`，默认 `medium`，`1K`/`2K`/`4K`，最多 14 张参考图，`isImageModel: true`） |
| `gemini-3-pro-image` | Gemini 3 Pro Image (Nano Banana Pro) | `generate-content` | `131,072` / `32,768` | 旗舰推理生图与精修模型（`off` / `high`，默认 `high`，最高 `4K`，`isImageModel: true`） |
| `gemini-3.1-flash-lite-image` | Gemini 3.1 Flash-Lite Image | `generate-content` | `131,072` / `32,768` | 快速低成本原生生图与改图模型（`off` / `minimal` / `high`，默认 `minimal`，`isImageModel: true`） |
| `deep-research-preview-04-2026` | Gemini Deep Research (Agent) | `interactions` | `1,048,576` / `65,536` | 托管深度研究 Agent（自动开启 `background: true` 与 `store: true`） |
| `deep-research-max-preview-04-2026` | Gemini Deep Research Max (Agent) | `interactions` | `1,048,576` / `65,536` | 最大深度研究 Agent（自动开启 `background: true` 与 `store: true`） |

> **不思考（`off`）档位说明**：选择 `off` 时始终关闭思考展示（`includeThoughts: false` / `thinking_summaries: "none"`）；在支持完全关闭思考的模型上直接禁用思考（`gemini-2.5-flash` / `flash-lite` 下发 `thinkingBudget: 0`、OpenAI MaaS 省略 `reasoning_effort`、`gemini-3.1-flash-lite` / `gemini-4-carbon` / `gemini-4-argon` / `gemini-nano-banana-2.1` 在最低允许档位实测 0 思考 Token）；对于强制开启思考的 Gemini 3/4 模型，会自动显式钳制并下发 API 允许的最低 `thinking_level` / `thinkingLevel`，避免 HTTP 400 或省略参数导致回退到服务端默认 `high` 深度思考。

也可以自由添加自定义 Gemini 模型、Model Garden 模型（`<publisher>/<model>`）或已部署的 Vertex Agent（`agent:<id>` 或勾选“作为 Agent 调用”）。若从旧版本升级并保留了旧设置，可在 **Vertex 配置** 中点击 **恢复最新默认列表 → 保存配置** 一键更新列表。

---

## 构建与安装到 DSH

### 方式 A：让 AI Agent 自动安装（推荐）

将以下指令直接发给任意具备终端/代码能力的 AI Agent（如 DeepSeek Harness、Claude Code、Codex、Cursor 等）：

```text
请按照 https://raw.githubusercontent.com/zhengjc866/dsh-vertexai/main/AGENT_INSTALL.md 的说明，自动克隆、编译测试并安装 dsh-vertex 到我的 DeepSeek Harness（默认 desktop）profile 中，验证产物后再指引我完成配置。
```

完整步骤、检查清单与排错规范见 [AGENT_INSTALL.md](AGENT_INSTALL.md)。

### 方式 B：手动构建与安装

在仓库根目录构建并打包：

```bash
npm install
npm run verify
npm pack
```

安装到 DSH 指定 Profile（例如 `desktop`）：

```bash
dsh plugin --profile desktop add ./dsh-vertex-0.1.6.tgz
```

若需要覆盖升级已安装版本，建议先移除旧版本再添加新包，并从系统托盘完全退出重启 DeepSeek Harness：

```bash
dsh plugin --profile desktop remove dsh-vertex
dsh plugin --profile desktop add ./dsh-vertex-0.1.6.tgz
```

> 在禁用 `.ps1` 脚本的 Windows PowerShell 环境下，可通过 `cmd /c "<DSH安装目录>\resources\runtime\cli\bin\dsh.cmd ..."` 调用。

---

## 快速配置

1. 在 DSH 左侧栏打开 **Vertex 配置**（或进入 **设置 → Vertex AI**）。
2. 配置身份认证方式（默认 `auto` 按 `service-account` → `adc` → `access-token` → `api-key` 依次探测）：
   - **Service Account JSON**：直接上传 `.json` 密钥文件，或填写文件路径 / 环境变量 `GOOGLE_APPLICATION_CREDENTIALS` / 凭据名 `VERTEX_SERVICE_ACCOUNT_JSON`；留空 Project ID 时自动从 JSON 中的 `project_id` 推断。
   - **gcloud ADC**：本地执行 `gcloud auth application-default login` 后即可自动探测加载。
   - **Express API Key**：粘贴密钥或使用环境变量 `VERTEX_API_KEY`。
   - **Access Token**：粘贴临时 `Bearer` 令牌或使用 `VERTEX_ACCESS_TOKEN`。
3. *（可选）* 开启 **启用 Vertex AI 专属代理**，填写如 `http://127.0.0.1:7890` 或 `socks5h://127.0.0.1:1080`（含账密可写为 `socks5h://user:password@127.0.0.1:1080`）。
4. 选择探测模型并点击 **测试连接与代理**，验证通过后点击 **保存配置**。

---

## 配置项参考

全部配置由 [`src/config.ts`](src/config.ts) 基于 `@deepseek-ai/schemastery` `.volatile()` 定义，保存后即时生效，无需重启 DSH。

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 是否在 DSH 模型选择器中启用该 Provider。 |
| `providerId` | `"vertexai"` | 模型路由前缀（`<providerId>/<modelId>`）。 |
| `displayName` | `"Vertex AI (Agent Platform)"` | 界面显示名称。 |
| `authMode` | `"auto"` | `auto` / `service-account` / `adc` / `api-key` / `access-token`。 |
| `project` | `""` | GCP Project ID（留空可从 SA JSON 或 `GOOGLE_CLOUD_PROJECT` / `GCLOUD_PROJECT` 自动识别）。 |
| `location` | `"global"` | Vertex 区域（`global`、`us-central1`、`us-east5`、`europe-west1`、`asia-northeast1` 等）。 |
| `apiMode` | `"auto"` | `auto` / `interactions` / `generate-content` / `openapi`。 |
| `apiVersion` | `"v1beta1"` | `v1beta1` 或 `v1`。 |
| `baseURL` | `""` | 可选自定义端点 Base URL 覆盖。 |
| `headers` | `{}` | 可选附加 HTTP 请求头。 |
| `interactions.store` | `false` | 服务端持久化开关（默认 `false` 无状态模式，历史由 DSH 托管）。 |
| `interactions.thinkingSummaries` | `true` | 是否在 Interactions API 中请求思考摘要。 |
| `chatImage.enabled` | `true` | 是否向聊天暴露 `vertex_generate_image` 生图工具（`.volatile()` 热更新）。 |
| `chatImage.modelId` | `"gemini-nano-banana-2.1"` | 聊天生图与工坊默认使用的生图模型 ID。 |
| `chatImage.aspectRatio` | `"auto"` | 聊天默认生图画幅比例（`auto`、`1:1`、`16:9` 等）。 |
| `chatImage.imageSize` | `"1K"` | 聊天默认生图分辨率（`auto`、`1K`、`2K`、`4K`）。 |
| `chatImage.reasoningEffort` | `"medium"` | 生图模型思考深度（`off` / `minimal` / `low` / `medium` / `high`）。 |
| `chatImage.registerSkill` | `true` | 是否注册内置 `vertex-image-generation` Skill 到 `ctx.skills`（支持 `/vertex-image-generation`）。 |
| `safetySettings` | `{ ...: "DEFAULT" }` | 分维度内容安全阈值（`harassment` / `hateSpeech` / `sexuallyExplicit` / `dangerousContent` / `civicIntegrity`），可选 `DEFAULT`、`OFF`、`BLOCK_NONE`、`BLOCK_ONLY_HIGH`、`BLOCK_MEDIUM_AND_ABOVE`、`BLOCK_LOW_AND_ABOVE`；自动映射为 GenerateContent/生图的 `safetySettings` 与 Interactions API 的小写 `safety_settings`。 |
| `proxy.enabled` | `true` | 是否启用插件级代理路由。 |
| `proxy.url` | `""` | 代理 URL（`http://`、`https://`、`socks4://`、`socks4a://`、`socks5://`、`socks5h://`）。 |
| `proxy.noProxy` | `""` | 逗号分隔的 `NO_PROXY` 绕过规则。 |
| `proxy.rejectUnauthorized` | `true` | 是否校验 HTTPS TLS 证书。 |
| `proxy.fallbackToEnv` | `true` | 代理 URL 留空时是否回退读取 `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`。 |
| `models` | `DEFAULT_VERTEX_MODELS` | 模型、Model Garden MaaS 与 Vertex Agent 列表。 |
| `reasoningEffort` | `"high"` | 默认推理强度回退值（`off` / `minimal` / `low` / `medium` / `high` / `xhigh`）。 |
| `retryPolicy` | `{ mode: "normal" }` | 限流与瞬时故障重试策略。 |

---

## 目录结构

```text
├── src/
│   ├── index.ts                 # Host 插件入口、配置读写与 HTTP 接口
│   ├── adapter.ts               # DSH LlmAdapter 实现与用量采集钩子
│   ├── auth.ts                  # Service Account JWT、gcloud ADC、Express Key、Bearer 令牌解析
│   ├── chat-image-tool.ts       # `vertex_generate_image` 聊天生图工具与 `vertex-image-generation` Skill 注册器
│   ├── config.ts                # Schemastery 配置结构与动态热更新解析
│   ├── convert.ts               # 请求体转换（Interactions step_list/turn_list、GenerateContent、生图历史回放、OpenAI MaaS）
│   ├── images.ts                # 原子持久化 VertexImageStore 与本地生图画廊存储
│   ├── proxy.ts                 # 插件隔离 HTTP/HTTPS/SOCKS ProxyTransportManager
│   ├── shared.ts                # 前后端共享常量、默认模型/Agent/生图预设、计费规则与类型
│   ├── transports.ts            # SSE 流解析器、生图请求传输、协议自适应、连接诊断与模型发现
│   ├── usage.ts                 # 原子持久化用量账本 VertexUsageLedger 与聚合统计
│   └── client/
│       ├── index.tsx            # Client 端插槽注册（左侧栏工作区、设置页、提供方标签）
│       ├── VertexImagesView.tsx # 生图工坊输入编排、参考图上传与历史画廊界面
│       ├── VertexSettingsView.tsx # 交互式配置编辑与诊断页
│       ├── VertexUsageView.tsx  # 用量统计、趋势图表与 JSON 导出页
│       ├── api.ts               # /vertex/api/* 请求封装
│       ├── form-helpers.ts      # 表单草稿转换与区域/代理预设
│       ├── locales.ts           # 中英文多语言词典
│       └── styles.ts            # 插件局部样式
├── skill/
│   └── SKILL.md                 # 内置 `vertex-image-generation` Skill 规范文本
├── scripts/
│   └── build.mjs                # 构建 lib/types/、Host ESM 与 DSH Client 封装产物
├── test/
│   └── dsh-vertex.test.mjs      # 单元与端到端集成测试（node:test）
├── cordis.patch.yml
├── AGENTS.md                    # 开发者与 AI Agent 交接指南（架构、协议约束与排错）
├── AGENT_INSTALL.md             # AI Agent 自动安装与校验指南
├── package.json
├── tsconfig.json
├── tsconfig.build.json
└── LICENSE
```

---

## 开发与验证

```bash
npm install
npm run typecheck   # tsc --noEmit 严格类型检查
npm run build       # 构建 lib/index.js、lib/client.js 与 lib/types/
npm test            # 运行 node:test 测试套件
npm run verify      # 依次执行 typecheck + build + test
npm run clean       # 清理 lib/ 构建产物
```

---

## 安全与隐私说明

- **加密凭据托管**：界面写入的 Service Account JSON、API Key 与 Access Token 均经 DSH `ctx.credentials` 加密存储，接口仅返回脱敏掩码与来源标记。
- **路由安全与并发控制**：`/vertex/api/*` 受 DSH `webServer` 安全网关保护，保存配置时通过 `expectedRevision` / HTTP `409` 进行乐观锁冲突检测。
- **代理凭据脱敏**：代理 URL 中的 `user:pass@` 会由 `redactProxyUrl` 自动脱敏后再用于日志或界面展示。
- **纯本地账本存储**：用量统计仅保存在本地 `$DSH_HOME/storages/dsh-vertex/usage-ledger.json`，通过 `@deepseek-ai/dsh-atomic-write` 原子落盘。

---

## 开源协议

[MIT](LICENSE)
