# Changelog example: rejected

The same release expanded at Release-note granularity; the user sent it back.
Problems:

- Seven to eight bullets per group, so readers must assemble the conclusion
  themselves.
- Bullets cram two or three changes each and read like a task list.
- Internal names leak in: Dockview, mailbox, annotation list, AGENTS.md,
  thesis/main.tex.
- One change is split across both 新功能 and 修复, spending two slots on it.

The Release body may keep this granularity; `changelog.json` must not.

## zh-CN (rejected)

```md
### 新功能

- **论文译文对照**: 主区和右栏的论文正文 PDF 可在原文、译文和对照之间切换；对照会在同一栏拆出同步滚动的译文面板，宽度不足时改为上下排列，并复用已生成的译文；右栏搜索和新标签的文件入口不再列出自动生成的译文 PDF。重新打开资料库时恢复对照布局。
- **右栏自由分屏**: 右栏标签可以拖到栏内任意分组或边缘拆成新面板，新标签落在当前分组；分屏方向、尺寸、标签顺序和标签组随资料库保存并恢复。
- **右栏标签菜单**: 右栏标签的右键菜单与主区一致，可复制路径、关闭其他或全部、管理标签组、打开 NOTES、导出标注 PDF、移动到主区，不适用的操作自动隐藏。
- **Agent 对话导航**: Agent 窗口显示对话目录，悬停预览该轮的问题与回复，点击跳到对应轮次，普通列表和长对话的虚拟列表都支持。
- **区域化创建入口**: 侧栏右键菜单、标题栏加号和空文件夹按当前区域给出可创建的内容；空的论文库和空文件夹里可以直接新建论文、写作项目、表格或笔记。
- **视觉标注边框**: 已保存的视觉标注在 PDF 页面上以淡色边框常驻显示，悬停或选中时加强，便于回看标注范围。
- **System Duo 决策服务**: 实验设置新增 System Duo（vLLM-SR）提供方，可用作论文判断与高亮决策的后端。

### 改进

- **账户与云同步**: 云同步用量与托管额度并排显示，点击刷新会同时更新两者；设置中移除已下线的云 PDF OCR 入口。
- **新建资料库**: 新资料库不再预置 thesis/main.tex，写作区从空白开始，AGENTS.md 说明保留。
- **输入框聚焦**: 输入框、下拉框和批注编辑器聚焦时使用主题主色边框。
- **macOS 打包 CLI**: 打包的 CLI 在所有平台统一命名为 agentero-cli，既有旧路径的安装仍可升级。

### 修复

- **PDF 句间选中**: 同一行相邻两句交界处的拖选不再多选下一句的首字母，悬停、双击、复制和翻译使用同一组字符端点。
- **元素跳转高亮**: 跳到图表后的高亮约 1.8 秒后淡出，点击、滚动或按 Esc 可提前清除。
- **Agent 会话列表**: 独立侧栏标签按需加载历史会话，Zen、侧栏和历史导入共用同一份列表，重命名和删除即时生效，导入保留完整记录。
- **@ 搜索**: 输入论文或 PDF 名称时优先匹配当前聚焦的文档，引用路径在主区、右栏和 Agent 中解析一致。
- **关闭快捷键**: Cmd/Ctrl+W 只关闭当前聚焦的面板，焦点回到主区 PDF 后不再误关右栏标签。
- **侧栏浏览器**: 浏览器视图不再盖住 Dockview 的标签右键菜单。
- **CLI 标注查询**: annotation list 支持视觉标注，annotation get 返回标注对应的原文引文。
- **Agent 沙箱**: 在把 shell 限制在 Vault 内的 Agent 环境里，turn CLI 通过 Vault 内的 mailbox 继续可用。
```

## Approved counterpart

See `changelog-good.md` for the same release: four bullets per group, one
sentence each, no internal names.
