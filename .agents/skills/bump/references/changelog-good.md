# Changelog example: approved

The v0.19.3 entry in `src/lib/update/changelog.json`, reviewed and accepted.
At most four bullets per group, one sentence each, written as what the user can
do; implementation detail stays in the GitHub Release body.

Rules: see "Changelog entry" in `.agents/skills/bump/SKILL.md`.

## zh-CN

```md
### 新功能

- **论文译文对照**: 论文 PDF 可以在原文、译文和对照之间切换，对照会并排显示并同步滚动，栏宽不足时自动上下排列。
- **右栏自由分屏**: 右栏标签可以拖出来拆分面板，重新打开资料库时会恢复分屏和标签顺序；标签菜单支持复制路径、关闭、标签组、导出标注 PDF 和移动到主区。
- **Agent 对话导航**: Agent 窗口列出对话目录，支持悬停预览和点击跳转。
- **创建入口**: 侧栏菜单和空文件夹会按当前区域提供新建入口，空的论文库可以直接添加论文。

### 改进

- **账户与云同步**: 云同步用量和托管额度并排显示，刷新时一起更新；设置里去掉了云 PDF OCR 入口。
- **新建资料库**: 不再预置示例论文，写作区从空白开始。
- **命令行安装**: macOS 打包的命令行工具与其他平台统一命名，已安装的旧版本可以继续升级。
- **界面细节**: 输入框聚焦时使用主题主色，侧栏操作文案不再带内部文件夹名。

### 修复

- **PDF 选中与标注**: 句子交界处拖选不再多选一个字；已保存的标注会显示淡色边框，跳转高亮自动淡出。
- **Agent 会话与检索**: 侧栏会话列表与 Agent 窗口保持一致，重命名和删除即时生效；输入论文名时优先匹配当前打开的文档。
- **Agent 沙箱与命令行**: 在把文件访问限制在资料库内的 Agent 里，命令行功能保持可用，并能查询视觉标注及其原文。
- **快捷键与菜单**: ⌘W / Ctrl+W 只关闭当前聚焦的面板，侧栏浏览器不再挡住标签菜单。
```

## en

```md
### Features

- **Translation comparison**: switch a paper PDF between original, translation, and side-by-side comparison; the panes scroll in sync and stack when the column is too narrow.
- **Free rail splits**: drag right-rail tabs out to split panes, and the layout and tab order return when the vault reopens; the tab menu copies paths, closes tabs, manages groups, exports annotated PDFs, and moves tabs to the main area.
- **Agent turn navigation**: the Agent window lists the conversation's turns with hover previews and click-to-jump.
- **Create actions**: the sidebar menu and empty folders offer new items for the current area, and an empty paper library can add a paper directly.

### Improvements

- **Account and cloud sync**: cloud sync usage and hosted credit sit side by side and refresh together; the cloud PDF OCR entry is gone from settings.
- **New vaults**: new vaults start without a sample paper, so writing begins blank.
- **Command-line install**: macOS names the bundled CLI like every other platform, and existing installs still upgrade.
- **Interface details**: focused inputs use the theme's primary color, and sidebar actions no longer show internal folder names.

### Fixes

- **PDF selection and marks**: dragging across a sentence boundary no longer grabs an extra letter; saved marks show a subtle frame, and the jump highlight fades on its own.
- **Agent sessions and search**: the sidebar session list matches the Agent window, renames and deletions apply immediately, and paper names in search prefer the open document.
- **Agent sandboxes and CLI**: the CLI keeps working inside agents that limit file access to the vault, and can list visual marks with their quoted text.
- **Shortcuts and menus**: ⌘W / Ctrl+W closes only the focused pane, and the sidebar browser no longer covers tab menus.
```
