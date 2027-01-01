# Agentero 开发约定

## 项目与开工

- 本地优先科研桌面应用：React `src/`，Tauri `src-tauri/`，核心域 crate `crates/agentero-{core,agent,remote,mcp}/`，CLI `cli/`，文档站 `docs/`（独立依赖）。`pnpm install`，`pnpm tauri dev`。用户可见的入口、数据或兼容变化才补文档。
- Vault 的 Markdown/源文件以文件为准，论文元数据以 `.agentero/catalog.sqlite` 为准；路径统一 `joinVaultPath` 并归一分隔符。
- 开工前 `git fetch`，落后就 `git pull --rebase`；有未提交改动先 stash 或提交，拉取后恢复，冲突逐文件解决，不丢弃用户改动；无法安全合并就停下说明。每个任务只同步一次，不 force push。

## 架构规范

- **Rust 边界**：`src-tauri` 只做薄壳（命令胶水、窗口/WebView/菜单、`app/services.rs` + `ShutdownRegistry`）；纯业务放 `agentero-core`、`agentero-agent`（`AgentHost` / `ExternalAgentProvider`）、`agentero-remote`、`agentero-mcp`（`McpHost`），禁止引入 `tauri`/`wry`/`tao`；`src-tauri/src/core` 禁引 `crate::features`，`features` 禁引 `crate::app`。
- **IPC 与事件**：所有可失败 `#[tauri::command]` 统一返回 `Result<T, CommandError>`，前端统一用 `callCommand`；所有桌面后端事件必须通过 `events_contract` 的 `emit_global` / `emit_window` / `emit_windows` 发出编译期 `tauri_specta::Event`（禁止裸 `.emit("...")`）；Tauri v2 定向事件前端必须用 `listenWindowEventSafe` / `useTauriEvent(..., { scope: "window" })`，前端跨窗事件统一注册 `src/lib/shell/window-events.ts`；Vault 路径比较一律用 `matchesVault()`。
- **Job 调度**：有界后台任务统一经 `JobCenter` + `JobSpec` + `jobs::cancel` 管理，`JobSnapshot` 用单调 `seq` 保序，禁止在 `Job.params` 广播大对象，退出统一由 `ShutdownRegistry` 取消。
- **前端分层与状态**：遵守 `.dependency-cruiser.cjs` 4 层单向 DAG（`src/lib/core` 真叶子 + `src/generated/bindings.ts` → `platform`/`jobs`/`lifecycle` → 业务域 → `src/app/bootstrap` + `workspace`/`shell`）；`src/lib/**` 禁引 `react`/`react-dom`、禁导入期永久订阅、统一 `zustand/vanilla`；重逻辑抽无头 Controller 放 `src/lib/`，视图句柄统一注册 `ViewHandleRegistry`；5 类窗口启动走 `WindowRuntime` + `<WindowChromeSync />`，弹窗用 `attachWindowToVault`；Web Storage 键归口 `src/lib/platform/storage-registry.ts`。

## 实现

- 优先复用上游公开接口；`src/components/ui/` 存放 shadcn 基础组件，项目自定义通用组件放 `src/components/shared/`，业务逻辑放业务目录；升级先看上游能否替代补丁。
- UI 少加无关 i18n，能用 icon 就不加文字；能复用的窗口/组件不新创；失败用 `notifyError`，文案用 `t()` 并同步 `en`、`zh-CN`。
- 窗口命令用 async；macOS 原生 Overlay，新窗统一用 `with_platform_chrome`。Windows 无边框，由 `WindowHeader` 渲染 `WindowControls`。Linux 保留 GTK 原生边框和缩放手柄。
- Windows 本地 ACP 经 `agentero-cli --acp-wrap --`，同版本且 `--probe` 通过，否则原样启动。
- `PdfEngineHost`、`EditorDndProvider` 放 StrictMode 外。

## 界面设计与验收

- 改工作区 UI、主题或共享组件前，先读 [Agentero 界面约定](.agents/skills/interface-details/details/design.md#agentero)。项目约定优先于通用设计示例。沿用 `src/index.css` 和共享组件的语义色与交互状态。
- 默认主题用低彩度黑灰，Modern Minimal 用蓝色。固定面板用细分隔线，列表选中用平面浅底和加重文字。按钮悬停要在实际底色上可见，保留键盘焦点、快捷键可读性和品牌图标原色。
- 改共享样式时运行 `pnpm design:check` 和 `pnpm exec vitest run test/ui-theme-colors.test.ts`。前者也在提交前检查暂存文件，CI 检查全量。修复 error，按界面语境判断 warning。按上述约定在实际界面检查受影响的状态。报告验证过的主题、模式和操作。涉及 PDF 选区时检查同页译文和保留原文。

## 工作区

- Dockview 固定 7.0.4，挂载后决定面板、布局和焦点，store 只存快照；命令先定策略再调它，挂载前只记意图，同步后补发活动/可见面板；激活事件不按 `origin` 过滤，`onWillMutateLayout` 不 `preventDefault`。
- 区分资源、视图（`createViewId()`）、窗口（label）和会话（label 加 Vault）；路径放 `params.path`，角色放 `params.pane`，重命名保留 id；blob URL 按引用计数。
- 仅非 fresh 主窗按 Vault 持久化本机布局 JSON。旧键 `agentero-open-tabs::{label}::{vault}` 仅用于迁移，新布局写入成功后才能清理旧键；侧栏用 `react-resizable-panels`，TeX 和 PDF 同属一个项目面板；`ResizablePanel` 压 `overflow: hidden`。
- 关闭走 `closeTab`；移窗先开目标等接受，超时保留源视图，接受后用 `tabsAfterMovedView`、`removePanel` 提交；Library、Trash、Zen 不能移窗。

## 数据与提交

- 主窗只在 `vault:opened` 持有 Vault，弹出窗打开后持有、离开释放；Agent 订阅按窗口建立，`pagehide` 退订；移窗先监听、发 ready、交接快照，收到 ack 后重绑。
- 同步写入保留并发修改和冲突副本。改 IPC 定义或 Rust 文档注释时，用 `AGENTERO_UPDATE_BINDINGS=1 cargo test -p agentero export_typescript_bindings` 更新 `src/generated/bindings.ts`；新事件加入 `desktop_events!` 清单，由宏派生 `registered_event_names()`。
- 按范围检查：依赖变化跑 `pnpm typecheck`、`pnpm deps:check`；IPC 跑 `export_typescript_bindings`、`app::events_contract`；界面 `pnpm tauri dev`；文档站 `pnpm --dir docs build`。
- 行为改动写针对性测试，新测试验证后移除。纯文案和局部样式不加测试。可静态判断的跨组件规则放在 `scripts/check-design.mjs`，主题颜色计算放在 `test/ui-theme-colors.test.ts`。避免绑定具体类名的组件快照。
- 改 `templates/` 下 Skill/AGENTS 时同步版本；按目的分开提交，用无 emoji 的 Conventional Commits，关联 Issue 时引用（`Fix #123`）；无关改动用 `git commit --only -m "msg" -- <path...>`。
