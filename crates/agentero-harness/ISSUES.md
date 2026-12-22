# Agentero Harness：待解决问题与路线

这里是 harness 的问题清单，随每次迭代持续更新。优先级：**P0** 会阻塞默认体验；**P1** 是重要功能；**P2** 是进阶改进项与运维注意事项。
状态：⬜ 未开始 · 🟡 进行中 · ✅ 已完成（写明提交）

## P0 · 阻塞默认体验（已全部打通）

| # | 问题 | 落地实现 | 状态 |
|---|---|---|---|
| 1 | **Credits 网关登录打通** | SaaS 新增仅接受桌面 Bearer 会话（拒绝 Cookie）的 `POST /api/desktop/agent-key`，签发并按上限（5 把）自动轮换 `"Agentero Desktop Harness"` `sk_` Key；桌面端启动及发起回合前自动换发并按 `(apiOrigin, sha256(bearer))` 以 `0600` 权限缓存至 `<config>/agent/credits-key.json`，自动注入 `AGENTERO_MODEL_API_KEY` / `AGENTERO_MODEL_BASE_URL` | ✅ `saas@296c643` · `389403e79` |
| 2 | **网关默认模型** | SaaS 网关支持 `AGENT_DEFAULT_MODEL`，在 `GET /v1/models` 中将推荐模型置顶并返回 `default_model` 字段与 `X-Agentero-Default-Model` 响应头；引擎 `ModelConfig::list_models` 自动将推荐默认模型提升至首位 | ✅ `saas@296c643` · `34963bccd` |
| 3 | **网关输出上限只有 8192** | SaaS `MAX_MODEL_OUTPUT` 与引擎 `GATEWAY_MAX_OUTPUT` 同步提升至 `32,768`；同时引擎新增 `MaxTokens` 自动无感续写（最多 2 次，并在 ACP 历史回放中隐藏内部续写提示） | ✅ `saas@296c643` · `34963bccd` |
| 4 | **桌面端设置界面** | 新增 Tauri 命令 `agent_harness_settings_get` / `set` / `refresh_credits`（修改后自动淘汰预热池以便新配置立即生效）以及设置面板专属组件 `AgenteroAgentRow`（支持切换提供商预设、模型、API Key 掩码保存、审批模式与一键刷新 Credits 凭证，中英双语同步） | ✅ `389403e79` |

## P1 · 重要功能（已全部打通）

| # | 问题 | 落地实现 | 状态 |
|---|---|---|---|
| 5 | 桌面历史列表 | 已实现 ACP `session/list` 与 `session/delete`，按 `cwd` 过滤并缓存会话存储目录 | ✅ `1df1715aa` |
| 6 | 操作应用界面 | 已实现 `app_open` / `app_split` / `app_views` / `app_window`，当桌面端在线时自动注册，通过 workspace mailbox 通信，打开 `agentero://cite/…` 可直跳原文位置 | ✅ `1df1715aa` |
| 7 | `app present`（在对话里展示产物） | 桌面端在 `PromptRequest._meta.agentero` 中注入当前回合 `turnToken`；引擎新增 `app_present` 工具，自动将产物路径规范化为 Vault 相对路径并携带 `turnToken` 投递至桌面 workspace / Vault IPC 信箱，在对话气泡底部渲染可交互交付卡片 | ✅ `34963bccd` · `389403e79` |
| 8 | 引用强约束 | 每轮结束时提取正文（跳过代码块/行内代码）中的 `agentero://cite/…`，校验是否出自本会话工具结果或用户输入；发现捏造/篡改时自动触发自纠回合 | ✅ `66b22fbf1` |
| 9 | Shell 沙箱（跨平台） | 非 `bypass` 模式下：**macOS** 使用参数化 Seatbelt（`/usr/bin/sandbox-exec -D`）限制写入范围并写保护 `.git/hooks`；**Linux** 自动探测并使用 Bubblewrap（`bwrap --ro-bind / /`）只读挂载根文件系统、读写绑定工作区与 `/tmp`、只读重绑 `.git/hooks`；**Windows** 结合 Job Object 进程树管理、PowerShell `-NoProfile -NonInteractive` 加固与 `.git/hooks` 预检拦截；全平台支持 `AGENTERO_SANDBOX_NETWORK=0` 禁网，并自动从子进程环境变量中脱敏剥离 `AGENTERO_MODEL_API_KEY` 等凭证 | ✅ `b6cd2d1a0` · `34963bccd` |
| 10 | 用视觉模型读 PDF 页面和图表 | `agentero-core` 新增 `features::pdf::render::render_page_png`（基于内置 PDFium 渲染页面或按 `[x, y, w, h]` 归一化区域自适应提升 DPI 裁剪并纯 Rust 编码 PNG）；引擎新增 `pdf_render_page` 工具（支持论文 ID、`.pdf` 路径、`paper_regions` 的 `region` ID 或 `agentero://cite/…` 输入，并自动签发页/区域引用 URI），Anthropic（多模态 `tool_result`）与 OpenAI Chat / Responses / Gemini 全链路打通 | ✅ `4096f73f7` · `34963bccd` |
| 11 | 外部 MCP 服务器 | 新增 `agentero_agent::mcp`（MCP `2024-11-05` 客户端），支持 `stdio` 子进程与 Streamable `http`（含 SSE 响应与 `Mcp-Session-Id` 会话保持），在 ACP `session/new` / `session/load` / `session/fork` 及 `settings.json` 中自动发现并注册为 `mcp__<server>__<tool>`，同时自动跳过指向自身的重复 `agentero mcp` | ✅ `34963bccd` |
| 12 | 远程 SSH Vault | `remote_install_cli` 自动补建 `~/.local/bin/agentero-cli` 符号链接；远端 Agent 探测支持 `Agentero` 模板（兼容 `agentero-cli` 与 `agentero`），并在 SSH 启动命令中自动转发 `AGENTERO_MODEL_*` 运行时凭证与配置 | ✅ `389403e79` |
| 13 | 云端 `agent-server` 换成本引擎 | `sandbox.ts` 向 E2B 沙箱注入单任务代理令牌 `AGENTERO_MODEL_*`（`AGENTERO_MODEL_STRICT=1`）；`runner.mjs` 默认通过 stdio JSON-RPC ACP v1 驱动 `agentero-cli agent --acp --mode bypass`（记录工具事件至 `/state/events.jsonl`、超 60 步自动 `session/cancel`、持久化会话 ID 以支持追问续聊、收集 `/outputs` 与修改产物至 `/state/done.json`），保留旧运行时兜底并在 `e2b.Dockerfile` / `smoke.sh` 中完成装配与冒烟检查 | ✅ `saas@fb292e0` |
| 14 | 转向（Steering） | ACP `initialize` 声明 `_meta.steering.supported = true` 并处理 `_session/steering` 扩展请求；引擎内置无竞态 `SteeringQueue`，运行中原子注入用户追问并返回 `{"outcome": "injected"}`，空闲时原子返回 `{"outcome": "promptRequired"}` | ✅ `34963bccd` · `389403e79` |
| 15 | 子 Agent / Swarm 成员 | 引擎内置 `task` 子代理工具（基于内存态 `Session::ephemeral` 隔离上下文、继承模型与审批上限、支持并行只读调研且禁止递归套娃，自动保留并校验子代理返回的 `agentero://cite/…`）；桌面端 Swarm 编排器原生支持内置 `Agentero` 模板作为 Swarm 成员协同工作 | ✅ `34963bccd` |

## P2 · 进阶改进项与部署提示

| # | 问题 | 落地实现 / 现状 | 状态 |
|---|---|---|---|
| 16 | 会话标题用 LLM 生成 | 首轮先用首行做零延迟即时标题，随后在 `PromptResponse` 返回后后台无阻塞调用模型生成 3–8 词精简标题（`generate_session_title`），落盘并通过 ACP `SessionInfoUpdate` 实时刷新侧边栏 | ✅ `64ceabb33` |
| 17 | OpenAI Responses / Gemini 原生协议 | 新增 `llm::openai_responses`（`/v1/responses`，支持 `gpt-5-codex` / `o3-pro` 自动切换、原生推理摘要与无状态函数调用）与 `llm::gemini`（`streamGenerateContent?alt=sse` + `Google Gemini` 预设、OpenAPI Schema 清洗、`thoughtSignature` 多轮回放与多模态 `inlineData`），覆盖全部四大主流线协议 | ✅ `64ceabb33` |
| 18 | 订阅登录（Claude Pro / ChatGPT） | 需先评估各厂商 OAuth 订阅条款合规风险，暂不开启（官方方案走 Agentero Credits 或自带 API Key） | ⬜ |
| 19 | `--acp-wrap` 进程树守护与 sidecar 打包验证 | 已通过真实二进制管道验证 `agentero-cli --acp-wrap -- agentero-cli agent --acp` 的 `--probe` 与 ACP `initialize` 握手，并在 `prepare-bundled-cli.mjs` 中先 `unlink` 再复制以避免 macOS Mach-O 原地覆写导致 vnode 签名失效；Windows 实机回归可在发版前统一验收 | ✅ `64ceabb33` |
| 20 | 会话分叉 / 游标 / 关闭 | `SessionStore::fork` 支持全量分叉与按消息前游标（`before_entry_id`，自动重映射 `Compaction.first_kept_id`）分叉；ACP 适配层原生实现 `session/fork`、`session/close` 及历史回放中的 `CursorUpdate`（`CursorAnchorPosition::Before`）+ `messageId`，无缝激活桌面端对话任意节点分叉 UI；CLI 新增 `agentero agent fork <id>` | ✅ `64ceabb33` |
| 21 | 压缩时保留证据 | 摘要提示要求原样保留 `agentero://cite/…`，并在摘要后自动补齐被遗漏的已观测引用 URI | ✅ `66b22fbf1` |
| 22 | 超长单条工具输出落盘引用 | `ToolContext::cap_tool_output` 在输出超过 `30,000` 字符时将完整未截断全文写入 `<vault>/.agentero/agent/tool-outputs/`（或临时目录），自动标记已读并在截断预览末尾附带完整文件路径、总字符数与总行数，供模型用 `read(offset, limit)` 或 `grep` 精确查阅中间段 | ✅ `64ceabb33` |
| 23 | 模型单价目录与费用 / 速率遥测 | `ModelInfo` 内置主流模型家族每百万 Token 美元单价（输入 / 输出 / 缓存读 / 缓存写），实时通过 ACP `UsageUpdate.cost`（`USD`）和回合结束 `PromptResponse.usage` 上报精确 Token 与累计费用（桌面端自动计算 `tokens/s` 与累计开销），CLI `--json` 同步输出 `costUsd` | ✅ `64ceabb33` |
| 24 | 云端 E2B 镜像构建前二进制拷贝 | 运维构建提示：构建生产 E2B 模板前，需在 CI 中交叉编译 Linux `x86_64` 版 `agentero-cli` 并放入 `agentero-saas/infra/agent/e2b/runtime/bin/agentero-cli`（若未放入，`runner.mjs` 会自动回退旧运行时） | ⬜ |
| 25 | 严格离线沙箱构建开发提示 | 开发环境提示：`pnpm` 的 `verifyDepsBeforeRun` 在断网环境直接跑脚本会触发重装（可直接调用 `./node_modules/.bin/*`）；`tesseract-rs` `build.rs` 需访问 `~/Library/Application Support/tesseract-rs` 或设置 `TESSERACT_RS_CACHE_DIR` | ⬜ |
| 26 | 桌面对话回执引用来源胶囊打通 | `HostedTurn::receipt` 自动提取并校验进程内科研工具产出的 `agentero://cite/…`（剔除伪造 URI、按版本核验真实性），点亮桌面对话消息底部 `Sources` 来源回执胶囊并持久化至 `.agentero` 回执文件 | ✅ `85aceb51b` |
| 27 | ACP 原生斜杠命令菜单 | 新增 `agent::commands` 与 ACP `AvailableCommandsUpdate`（在 `session/new` / `load` / `fork` 时推送），原生支持 `/compact [focus]`、零 Token 诊断 `/status`、无损清空上下文 `/clear`、工作区规则生成 `/init` 以及 `.agentero/skills` / `.agents/skills` 动态 `/<skill>` | ✅ `97dde7e9d` |
| 28 | 多模态图片直读与科研网页提取 | `read` 支持 PNG/JPEG/GIF/WebP 图片魔数与尺寸识别并输出 `ContentPart::Image`；新增 `web_fetch` 工具（含 IPv4/IPv6/DNS/重定向全链路 SSRF 防护、Mozilla Readability 正文抽取与保留 LaTeX 公式的 HTML→Markdown 转换，非 `bypass` 模式下默认需用户确认防外泄） | ✅ `97dde7e9d` |
| 29 | `Retry-After` 限流退避与模型实时自动补全 | 四大协议统一解析 HTTP `Retry-After` / `retry-after-ms` 响应头（上限 60s）指导 429 精确退避；`ModelConfig::list_models` 新增 Anthropic `/v1/models` 支持；桌面新增 `agent_harness_list_models` 与设置面板 `<datalist>` 实时模型自动补全及一键刷新 | ✅ `97dde7e9d` · `85aceb51b` |
| 30 | 线上生产网关兼容与自适应输出上限 | 新增 `/api/account/api-keys` 兜底换发与 5 把 Key 轮换、`/api/agent/models` 探测、10 分钟磁盘 `models-cache.json` 缓存、非对话模型过滤与 `32768 → 8192` 自适应输出上限降级；桌面设置行实时响应登录/登出事件 | ✅ `e6f20ebfb` |
| 31 | KV-Cache 冻结前缀、尾部 `<system-reminder>` 与零 LLM 微压缩 | 会话系统前缀字节级冻结，`Plan` 模式 / Todo / 路径规则通过尾部 `<system-reminder>` 动态注入；分桶微压缩自动折叠老化超长工具输出并保留 `agentero://cite/…` 与落盘路径；原生声明 ACP `sessionCapabilities.systemPrompt` 并对内置 `Agentero` 移除外部 `agentero-cli` Shell 样板提示 | ✅ `eb303a7d0` |
| 32 | 前缀不变两级工具加载（`tool_search` / `tool_invoke`）与 MCP Resources/Prompts | 工具总数超过 20 时 `ModelRequest.tools` 固定为高频核心工具 + `tool_search` + `tool_invoke`（绝不中途改动数组击穿缓存），执行层透明解包保留真实权限、UI 标题与 Doom-Loop 检测；外部 MCP 客户端按 `initialize` 能力协商自动暴露 `resources` 与 `prompts` | ✅ `eb303a7d0` |
| 33 | 科研文件写后即时诊断、防死循环与命令实时流式输出 | 纯 Rust `<5ms` 写后诊断覆盖 `.tex`（`\cite` 对照 `.bib`、`\ref`/`\label`、`\begin`/`\end`）、`.bib`（重复键、花括号平衡）与 Vault `.md`（`[[wikilink]]` 与 `agentero://cite/…`）；新增 `DoomLoopDetector`、`<external_untrusted_data>` 外源提示注入隔离与 `bash` 250ms 实时流式推送 | ✅ `eb303a7d0` |
| 34 | 四层透明科研记忆体系与 `/remember` | Tier 0 `.agentero/rules/*.md` 路径级规则动态注入；Tier 1 `USER_PROFILE.md` + `MEMORY.md` 冻结前缀索引；Tier 2 带 `[Preference]`/`[Verified]`/`[Hypothesis]` 知识论溯源标签的 `memory_write` 与 `/remember`；Tier 3 中英文跨会话检索 `memory_recall`；带观测引用防幻觉护栏的后台记忆巩固 | ✅ `cf723f85d` |
| 35 | Skills 2.0 引擎、安全扫描守卫与四大内置科研 Playbook | 支持 `preload_tools`（零缓存击穿注入 Schema）、`allowed_tools`、`execution: inline\|subagent`、`model_tier` 与第三方 Skill 安全扫描；开箱内置 `/lit-review`、`/paper-audit`、`/latex-polish`、`/reproduce`（支持工作区同名覆盖） | ✅ `cf723f85d` |
| 36 | 隔离影子 Git 工作区快照（`/undo`）与 Primary/Fast/Vision 多模型路由 | 首次写/执行前将工作区树写入独立 `<vault>/.agentero/agent/snapshots.git`（绝不碰用户 `.git`），`/undo` 零 Token 还原修改/删除/新增文件并回退会话；支持同供应商 Fast 模型自动派生（承担压缩/标题/记忆/只读子代理，失败自动回退）与纯文本主模型 Vision 辅助图表解析 | ✅ `be1a98712` |
| 37 | 深度复审加固：多文件 LaTeX/JSON/Py 诊断、大库快照、`/diff`、`/memory`、`/rebuttal`、桌面信封与基准集 | 修复桌面 `<agentero_turn>` 尾注 / 论文上下文信封 / 附带图片阻断斜杠命令的缺陷；内置 `Agentero` 取消外部 `agentero-cli` 提示并保留预热池；新增 `A→B` 乒乓死循环拦截、外源标签闭合逃逸清洗、老化 PDF 图片微压缩裁剪与 60k 水位封顶；多文件 LaTeX 根目录探测 + 重复 `\label` + `\includegraphics` + `.json`/`.py` 语法检查；影子 Git 排除 PDF/权重/数据集/数据库并新增 `/diff`；新增 `/memory` 查阅、`/memory forget` 剪枝、`memory_write(delete)`、去重后台巩固与 `/rebuttal`；转发 SSH `Fast`/`Vision` 模型；落地 6 项端到端科研回归基准 `tests/harness_bench.rs` | ✅ `b95e5c285` · `be6ed68f7` |
| 38 | 桌面活跃 PDF 页码/选区 `activeContext` 透传与视口感知 | 桌面端将当前活跃论文/文件、页码、章节与行号区间结构化透传至 `PromptRequest._meta.agentero.activeContext`（自动避免与正文选区重复注入、仅对内置 `Agentero` 放行并移除明文 `turnToken` 尾注）；引擎经由尾部 `<system-reminder>`（带防标签逃逸隔离）注入并联动 Tier 0 路径级 `.agentero/rules/*.md` 规则，100% 保持 KV-Cache 冻结前缀不变 | ✅ `9e6ac5892` · `fcc37527f` |
| 39 | v2.2 全栈收官：后台非阻塞 Shell、MCP 韧性重连、科研回执 `/receipt` & `/tree`、深度科研诊断、7 大 Playbook、桌面多模型/记忆 UI 与云端 E2B 对齐 | 引擎新增 `BackgroundManager` + `bash(background: true)` / `task_output` / `task_stop`（128 KiB 环形日志、UTF-8 增量续读、进程树清理、豁免轮询死循环）；`McpConnection` 崩溃单次重连（先初始化再原子替换 + stdio 断帧保护 + 凭证脱敏与进程组清理 + `<=64` 字符名上限）；零 LLM 科研溯源回执 `session/receipt.rs` + `/receipt` / `/tree`；新增 `.bib` 学术必填项/BibLaTeX `date`/空值/未转义 `&`、`.yaml`/`.toml` 诊断与 `latexmk` 多轮日志错误摘要；新增 `/experiment-plan` 与 `/related-work`（共 7 大内置 Playbook）；桌面端新增 `Fast`/`Vision` 与透明记忆快捷 UI、修复暖连接池新会话串台与配置写竞争；云端 `agentero-saas` E2B `runner.mjs` / `sandbox.ts` 对齐 ACP `systemPrompt`、`session/load` `/outputs` 写权限、100 行限流进度事件、`done.json` 长度封顶与多模式凭证脱敏；经两轮独立并行对抗审查并全部修复，离线科研基准扩至 9 项 | ✅ `9e6ac5892` · `fcc37527f` · `saas@886b127` |

## 提交记录汇总

### `Agentero`（分支 `feat/agentero-harness`）

| 里程碑 | 提交 |
|---|---|
| 引擎 crate（模型层、工具、会话树、压缩、审批、ACP v1） | `9e5bf0e13` |
| `agentero agent` CLI（`--acp` / `-p` / `--json` / `models` / `sessions` / `config`） | `cb544eab4` |
| 桌面注册内置 `Agentero` 模板并设为默认 | `7dcdf2eef` |
| 证据引用强约束校验 + 压缩保留引用 URI | `66b22fbf1` |
| macOS Seatbelt Shell 沙箱（工作区写隔离 + `.git/hooks` 保护） | `b6cd2d1a0` |
| ACP `session/list` / `session/delete` + 桌面工作区工具（`app_open` / `app_split` / `app_views` / `app_window`） | `1df1715aa` |
| 问题跟踪清单初始化 | `95563e1b9` |
| `agentero-core` PDFium 页面与区域高 DPI PNG 渲染器 | `4096f73f7` |
| `pdf_render_page` 视觉工具、外部 MCP 客户端、`task` 子代理、`_session/steering`、`app_present`、Linux `bwrap` 与 Windows Shell 沙箱、32k 自动续写 | `34963bccd` |
| 桌面 Credits 自动换发缓存、Agentero 设置面板 UI、`_meta.agentero.turnToken` 注入与 SSH 远端转发 | `389403e79` |
| P0 & P1 问题清单收官记录 | `358f23dec` |
| OpenAI Responses 与 Google Gemini 原生协议、ACP `session/fork` + 消息游标、模型单价与费用/速率遥测、异步 LLM 标题生成、超 30k 工具输出落盘 | `64ceabb33` |
| 原生斜杠命令（`/compact` `/status` `/clear` `/init` `/<skill>`）、`read` 多模态图片直读、SSRF 防护 + 保留 LaTeX 的 `web_fetch`、`Retry-After` 退避 | `97dde7e9d` |
| 桌面对话引用来源回执胶囊打通 + 设置面板实时 `/models` 探测与自动补全 | `85aceb51b` |
| 线上网关 `/api/account/api-keys` 兜底、自适应 8k/32k 输出上限与磁盘 `/models` 缓存 | `e6f20ebfb` |
| Wave A：KV-Cache 冻结前缀、前缀不变 `tool_search`/`tool_invoke`、MCP Resources/Prompts、写后科研诊断、Doom-Loop 与流式 `bash` | `eb303a7d0` |
| Wave B：四层透明科研记忆（Tier 0–3 + 后台巩固）、Skills 2.0、安全扫描与四大内置科研 Playbook | `cf723f85d` |
| Wave C：隔离影子 Git 工作区快照与 `/undo` 双回滚、Primary / Fast / Vision 三槽位多模型路由 | `be1a98712` |
| 深度自审加固：多文件 LaTeX/JSON/Py 诊断、大库快照与 `/diff`、`/memory` 与 `/rebuttal`、乒乓循环/图片裁剪护栏与离线科研基准集 | `b95e5c285` |
| 桌面内置 `Agentero` 预热池与原生工具提示修复 + 远程 SSH `Fast`/`Vision` 模型转发 | `be6ed68f7` |
| v2.2 引擎：非阻塞后台 Shell（`task_output`/`task_stop`）、MCP 自动重连、科研回执 `/receipt` & `/tree`、深度科研诊断、7 大 Playbook、视口 `activeContext` 与多轮对抗审查加固 | `9e6ac5892` |
| v2.2 桌面：Fast/Vision 辅助模型与透明记忆设置 UI、`activeContext` 透传、暖连接池新会话隔离与并发配置锁 | `fcc37527f` |

### `agentero-saas`（分支 `feat/agentero-harness`）

| 里程碑 | 提交 |
|---|---|
| `POST /api/desktop/agent-key` 桌面凭证换发、网关默认模型置顶与 `32,768` 输出上限 | `296c643` |
| 云端 `agent-server` 与 E2B `runner.mjs` 切换为通过 ACP stdio 驱动 `agentero-cli agent --acp` | `fb292e0` |
| v2.2 云端对齐：ACP `systemPrompt`、`session/load` `/outputs` 写权限、100 行节流进度、`done.json` 长度封顶与严格凭证脱敏 | `886b127` |
