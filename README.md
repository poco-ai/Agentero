<p align="center">
  <img src=".github/readme/hero.webp" alt="Agentero · 为研究者与 AI Agent 打造的一站式科研工作台" width="100%" />
</p>

<p align="center">
  为研究者与 AI Agent 打造的一站式科研工作台。论文、笔记、实验记录和稿件都保存在本地。
</p>

<p align="center">
  <a href="https://github.com/poco-ai/agentero/releases"><b>下载桌面版</b></a> ·
  <a href="https://agentero.app/">官网</a> ·
  <a href="https://docs.agentero.app/">使用文档</a> ·
  <a href="README.en.md">English</a>
</p>

<p align="center">
  <a href="https://github.com/poco-ai/agentero/releases"><img alt="Release" src="https://img.shields.io/github/v/release/poco-ai/agentero?include_prereleases&color=3867ce"></a>
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/github/license/poco-ai/agentero"></a>
  <a href="https://github.com/poco-ai/agentero/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/poco-ai/agentero?style=flat&color=e3b341"></a>
</p>

## 从一个问题到一篇论文

比如，**同一张图切成 196 个图块，为什么 MAE 预训练时可以只把 49 个送进编码器？**

### 找到相关论文，和 Agent 对照阅读

从 arXiv 每日推荐、RSS 或引用图谱发现论文，也可以导入 Zotero 文献库。用 `@` 把 [ViT](https://arxiv.org/abs/2010.11929) 和 [MAE](https://arxiv.org/abs/2111.06377) 放进同一条消息，请 Agent 对照两篇论文的图 1，找出掩码标记在哪一步加入。

![左侧是文献库，中间是 MAE 原文，右侧是引用 ViT 和 MAE 的 Agent 提问草稿](.github/readme/workspace.webp)

![在论文库中查看论文关联图谱](.github/readme/connectionmap.webp)

### 划词翻译，给原文做批注

选中一段看译文，高亮关键句，把判断写在页边。这里，MAE 遮住了 75% 的图块，编码器只处理剩下的 49 个。

![MAE 第 2 页，左侧是选区译文，右侧是黄色高亮和页边批注](.github/readme/reading.webp)

<details>
<summary>查看 PDF 与 Markdown 笔记分屏</summary>

把图表和批注嵌进笔记，点击批注就能回到原文核对。

![论文原图与研究笔记并排显示](.github/readme/notes.webp)

</details>

### 比较不同设置下的实验结果

在本机或通过 SSH 提交实验，查看日志和指标，在结果表里比较每次运行。

下图记录了 9 组 CPU 测量。图块从 196 个减少到 49 个时，计算注意力分数的矩阵乘法耗时从 6.12 降到 1.40 微秒。

![不同序列长度下的本机 CPU 实测记录](.github/readme/experiment.webp)

### 把结果写进论文

从会议模板开始写 LaTeX，直接从文献库插入引用，边改源码边看编译后的 PDF。把审阅意见发给 Agent 讨论，连接 GitHub 后还可以比较和恢复稿件版本。

![LaTeX 源码与编译后的论文预览](.github/readme/writing.webp)

## 接入你的工具

- **Agent 与自动化**　通过 [ACP](https://docs.agentero.app/usage/agents/) 接入 Claude Code、Codex 或 OpenCode。用 Skills 复用研究方法，用 [MCP](https://docs.agentero.app/usage/advanced/mcp/) 连接外部客户端，用 [CLI](https://docs.agentero.app/usage/advanced/cli/) 批量处理文献。
- **本地文件与同步**　PDF、Markdown、LaTeX 文件可直接打开，文献元数据存放在 `.agentero/catalog.sqlite`。支持 BibTeX / BibLaTeX 导出，用当前账号、对象存储、WebDAV 或 Git 同步并单向发布镜像备份，也可以通过 SSH 打开远程知识库。

使用外部 Agent 或在线服务时，所选资料会交给相应服务处理，具体取决于你的配置。

## 快速开始

[下载 macOS、Windows 或 Linux 桌面版](https://github.com/poco-ai/agentero/releases) · [安装指南](https://docs.agentero.app/usage/getting-started/install/) · [导入第一篇论文](https://docs.agentero.app/usage/getting-started/first-paper/) · [参与贡献](CONTRIBUTING.md)

<details>
<summary>Homebrew 安装与其他集成</summary>

```bash
brew tap poco-ai/agentero
brew install --cask agentero  # macOS
brew install agentero         # 可选的命令行工具
```

- **DeepSeek Harness (dsh) 插件**：在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 中也能直接使用 Agentero 的文献库、笔记与 PDF 阅读器。执行 `dsh plugin --profile web add @poco-ai/agentero-dsh` 安装，详见 [agentero-dsh-plugin](https://github.com/poco-ai/agentero-dsh-plugin)。

</details>

<details>
<summary>Linux 白屏或界面卡顿</summary>

如果你的界面一片空白，或者滚动、输入明显卡顿，可能是 WebKitGTK 的渲染降级。请先检查环境里有没有下面这两个变量：

```bash
grep -rn "WEBKIT_\|GDK_BACKEND" ~/.zshrc ~/.bashrc ~/.profile /etc/environment 2>/dev/null
grep -rn "WEBKIT_" ~/.local/share/applications/ 2>/dev/null
```

如果有，把 `WEBKIT_DISABLE_DMABUF_RENDERER=1` 换成下面的设置即可（它保留硬件加速，只绕开出问题的缓冲区通道）：

```bash
export WEBKIT_DMABUF_RENDERER_FORCE_SHM=1
```

从桌面图标启动时，`.zshrc` 不会生效，需要同步修改启动器：

```ini
Exec=env WEBKIT_DMABUF_RENDERER_FORCE_SHM=1 /usr/bin/agentero %U
```

> 这两个变量在 WebKitGTK 2.52+ 上会让硬件合成和线程化滚动一起失效，导致整个窗口退回 CPU 重绘，CPU 占用会持续偏高。

</details>

## 致谢与社区

* 感谢 [LinuxDo](https://linux.do/) 与 [ModelScope 魔搭社区](https://modelscope.cn/) 成员在项目早期测试阶段提供的建议与反馈。
* 感谢 [AtomGit](https://gitcode.com/poco-ai/Agentero) 提供的国内镜像支持。

<details>
<summary>加入微信用户群</summary>

<p align="center">
  <img src="docs/public/assets/community-qr.png" alt="Agentero 用户群二维码" width="240" />
  <br/>
  <sub>扫码加入微信群：使用心得、问题反馈与版本预告。二维码 7 天内有效，过期请在 <a href="https://github.com/poco-ai/Agentero/issues">Issue</a> 留言。</sub>
</p>
</details>

如果 Agentero 对你的日常学术研究有所帮助，欢迎在 GitHub 上为本项目点亮一个 **⭐ Star**。

感谢所有贡献者！

![contributors img Made with contrib.rocks](https://contrib.rocks/image?repo=poco-ai/Agentero)

<details>
<summary>Star History</summary>

[![Star History Chart](https://api.star-history.com/chart?repos=poco-ai/agentero&type=date&legend=top-left&sealed_token=dKsoXrNYkG3u-nEL3OLp0_aTrlN-GjDpvVEVJvC3xjH13q3viEwwkkB5m6LYT3iKu6LZXtZpQAXalvBwaFQdYgVTjTA1Dzp6NGe_BUQXA1cMt57wNdrYvA)](https://www.star-history.com/?type=date&repos=poco-ai%2Fagentero)

</details>

## 开源许可证

本项目基于 [MIT License](LICENSE) 协议开源。
