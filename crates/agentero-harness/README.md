# agentero-harness — Agentero Harness

Agentero 自研的 Rust 原生 Agent 引擎。桌面端、CLI、SSH 远端 Vault 和云端 E2B runner 共用同一套代码，统一由 `agentero-cli agent` 入口启动。

```text
llm      模型层：统一消息格式（含多模态工具结果图片），四大原生线协议（OpenAI Chat / OpenAI Responses /
         Anthropic Messages / Google Gemini），内置主流模型目录与美元单价估算（ModelPricing），SSE 流式，
         尊重服务端 Retry-After / retry-after-ms 的指数退避重试，自适应网关输出上限与磁盘模型缓存
tools    read（含 PNG/JPEG/GIF/WebP 多模态图片直读）/ write / edit（内置科研写后诊断：多文件 LaTeX 根定位、
         \cite/\ref/重复\label/缺失\includegraphics、.bib 缺失学术必填项/空字段/未转义 &/重复键/花括号、
         Vault .md [[wikilink]] 与引用、纯 Rust .json/.yaml/.toml 与 800ms 无执行 .py AST 语法检查）/
         glob / grep / web_fetch（SSRF 防护 + Readability 正文提取 + 保留 LaTeX 转 Markdown + 防标签闭合逃逸
         的外源隔离）/ bash（macOS Seatbelt + Linux bwrap + Windows 加固沙箱 + 凭证脱敏 + 250ms 实时流式输出
         + LaTeX/bibtex/biber 编译错误摘要 + `background: true` 非阻塞后台任务）/ task_output & task_stop（128 KiB
         环形日志、UTF-8 增量读取与进程组清理）/ todo_write / task（隔离子代理，支持并行只读调研与 Fast 模型路由）/
         pdf_render_page（PDFium 高 DPI 渲染）/ tool_search & tool_invoke（>20 工具时启用前缀不变两级延迟发现）/
         进程内 48 项 core 科研 ops / 桌面界面联动（app_open / app_split / app_views / app_window / app_present）/
         超 30k 输出自动落盘
memory   四层透明科研 Markdown 记忆：Tier 0 路径级 .agentero/rules/*.md 动态注入（联动桌面视口 `activeContext`）；
         Tier 1 USER_PROFILE.md + MEMORY.md 冻结前缀索引；Tier 2 带 [Preference]/[Verified]/[Hypothesis] 知识论
         溯源标签与 delete 的 memory_write；Tier 3 中英文跨会话检索 memory_recall；/memory 查阅与 /memory forget
         剪枝；带既有记忆去重与引用防幻觉护栏的后台记忆巩固
mcp      外部 MCP 2024-11-05 客户端（stdio 与 Streamable HTTP），按能力协商发现 tools / resources / prompts，
         支持崩溃/断线自动单次重连、stdio 进程树与凭证隔离、SSE/stdio `notifications/tools/list_changed` 失效标记
prompt   字节冻结 KV-Cache 系统前缀 + 尾部 <system-reminder> 动态提醒（含防逃逸隔离的桌面视口 `activeContext`），
         分层合并 AGENTS.md / AGENTS.local.md，Skills 2.0（preload_tools / allowed_tools / subagent 执行 /
         model_tier / 48 KiB 截断与第三方安全扫描）与七大内置科研 Playbook（/lit-review、/paper-audit、
         /latex-polish、/reproduce、/rebuttal、/experiment-plan、/related-work）
session  只追加的 JSONL 会话树（全量与消息前游标分叉 fork、回退 rewind、内存态子代理会话）、保留证据引用的
         双阶段压缩（含老化 PDF 图片微压缩裁剪与摘要压缩）、隔离影子 Git 工作区快照（自动排除 PDF/权重/数据库，
         不触碰用户 .git）与零 LLM 结构化科研溯源回执导出（`session/receipt.rs` + `/receipt`、`/tree`）
agent    回合循环、Primary/Fast/Vision 三槽位多模型路由、DoomLoopDetector（连续与 A→B 乒乓死循环拦截，豁免
         `task_output` 长任务轮询）、审批策略、原生斜杠命令（/compact、/status、/clear、/init、/remember、
         /memory、/diff、/undo、/receipt、/tree 与动态 /<skill>，兼容桌面信封与附带图片）、MaxTokens 自动续写、
         引用强约束校验、实时插话（Steering）
acp      （feature `acp`）ACP v1 Agent 端适配（异步无阻塞 session/new|load|list|delete|fork|close、
         additionalDirectories、systemPrompt 能力、_meta.agentero.turnToken/activeContext、AvailableCommandsUpdate、
         CursorUpdate、ToolCallProgress 实时更新、PromptResponse.usage、UsageUpdate.cost、prompt、cancel、
         set_mode、set_config_option、_session/steering）
```

待解决问题与已完成路线见 [ISSUES.md](./ISSUES.md)。

## 运行

```sh
agentero agent --acp                         # 走 stdio 的 ACP（桌面 sidecar、SSH 远端、云端 E2B、编辑器）
agentero agent -p "总结 MAE 的掩码策略"          # 单次运行
agentero agent -p "…" --json --mode bypass   # 输出 JSON Lines 事件（含 token 用量与估算费用 costUsd）
agentero agent config | models | sessions
agentero agent fork <session-id>             # 分叉已有会话
```

## 模型与 MCP 配置

优先级从低到高：内置预设 → `<config>/agent/settings.json`（`0600` 原子写入）→ 环境变量。桌面端登录 Agentero 账号后会自动通过 `POST /api/desktop/agent-key` 换发限定范围的 Credits Key 并注入运行时环境变量，同时也可在 **设置 → Agents → Agentero** 面板中直接切换提供商、模型、API Key 与审批模式。

| 变量 | 说明 |
|---|---|
| `AGENTERO_MODEL_PROVIDER` | `agentero`（默认，Credits 网关）· `anthropic` · `openai`（含 Codex 自动切 Responses API）· `gemini` · `deepseek` · `moonshot` · `dashscope` · `zhipu` · `openrouter` · `siliconflow` · `ollama` |
| `AGENTERO_MODEL` | 模型 ID（留空时自动采用网关推荐默认模型或预设默认模型） |
| `AGENTERO_FAST_MODEL` | 轻量 Fast 模型 ID（用于压缩、标题、后台记忆提炼与只读子代理；留空时按同供应商自动派生） |
| `AGENTERO_VISION_MODEL` | 视觉辅助模型 ID（主模型不支持图片时自动代看 `pdf_render_page` 与图片；可配 `AGENTERO_VISION_BASE_URL` / `AGENTERO_VISION_API_KEY`） |
| `AGENTERO_MODEL_API_KEY` | 凭证（也会读取厂商标准变量，如 `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY`；不会泄露给子进程 `bash`） |
| `AGENTERO_MODEL_PROTOCOL` | `openai-chat` · `openai-responses` · `anthropic` · `gemini` |
| `AGENTERO_MODEL_BASE_URL` | 自定义端点 |
| `AGENTERO_MODEL_STRICT` | 设为 `1` 时强制启用网关严格 schema 模式 |
| `AGENTERO_VAULT` | 强制把会话绑定到某个 Vault（默认向上查找 `.agentero/`） |
| `AGENTERO_SANDBOX` / `AGENTERO_SANDBOX_NETWORK` | 设为 `0` 时关闭 Shell 沙箱或在沙箱内禁用网络 |

`settings.json` 示例：

```json
{
  "provider": "gemini",
  "model": "gemini-2.5-pro",
  "fastModel": "gemini-2.5-flash",
  "visionModel": "gemini-2.5-flash",
  "approvalMode": "accept-edits",
  "providers": {
    "gemini": { "apiKey": "AIza…" }
  },
  "mcpServers": {
    "zotero": { "command": "npx", "args": ["-y", "zotero-mcp"] }
  }
}
```

## 会话存储与透明记忆

- **会话**：Vault 内的会话保存在 `<vault>/.agentero/agent/sessions/<id>.jsonl`，不在 Vault 内的保存在用户数据目录。每行是一个只追加条目（`header` / `message` / `compaction` / `title` / `settings` / `leaf` / `snapshot` / `undo`），历史从不改写。
- **文件快照**：首次写入/执行前自动将工作区树写入隔离的 `<vault>/.agentero/agent/snapshots.git`（不碰用户 `.git`），执行 `/undo` 可一键回滚文件与会话上下文。
- **长期记忆**：全部落盘为人类可读可编辑的 Markdown（`<config>/agent/USER_PROFILE.md`、`<vault>/.agentero/agent/memory/MEMORY.md` 与 `memory/topics/*.md`），并支持 `<vault>/.agentero/rules/*.md` 路径级规则。
