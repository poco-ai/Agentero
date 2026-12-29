---
name: paper-reader
version: 17
description: 将所选论文精读成中文讲义并保存到 NOTES.md。用于明确要求保存或启动精读工作流。仅聊天讲解时无需加载。
---

# Paper Reader

## 范围与证据

仅在用户要求保存或启动精读工作流时写入。遵循本轮材料与工具授权，优先使用已提供的证据和读取命令。材料不足时列出缺口。无写入权限时只在聊天中给出草稿。先读现有笔记，保留作者内容和 frontmatter，覆盖前先提供草稿并取得确认。

- [关键] 遇到论文中未明确说明的细节（如具体的训练超参数、硬件型号等），若论文 `attachments/` 下存在附录或补充材料 PDF，先用 `search ... --in "<paper>/attachments/<file>.pdf"` 与 `read "<paper>/attachments/<file>.pdf" --page <N>` 核对；两者都未报告时必须回答"Not explicitly specified in text"，严禁依靠大模型幻觉编造数据。
- [关键] 强聚焦问题与创新：必须明确指出该论文解决了领域内的什么顽疾，以及它凭什么能超越 Baseline。
- 对照原文解释关键配图、表格、算法与核心公式。优先使用 `paper regions` 返回的 `image` 路径（`images/{figures,tables,algorithms,formulas}/<id>.png`，相对 `NOTES.md` 写如 `![Figure 1](images/figures/figure-1.png)`）；无切片时再看 `source/figures/` 里的现成栅格/SVG 图，或用 `paper render` 配合 `--output` 保存新图片。没有可用图片时引用已验证的图或页码。不要为插图改写源文件或 `images/`。
- [关键] 输出内容的详略必须和论文叙述的详略一致。对于作者重点呈现的创新点详细阐述，对于论文中较简略的部分不花大篇输出。
- [关键] **自适应分析**：严禁生搬硬套某一类论文的分析模板。
- [格式] 行文语言采用中文，各种术语直接保持用英文，是否简写与论文保持一致。不要中英混杂到难以阅读的程度。
- [格式] 对于文中出现的复杂数学定义，使用 Markdown 的 LaTeX 格式输出，并根据原文来解释表达式中的变量。严格区分两种公式格式：**行内公式**（inline）使用单 dollar 符号 `$...$`，嵌入在正文句子中；**行间公式**（display）使用双 dollar 符号 `$$...$$`，必须独占一行且上下各留一个空行。禁止在行内公式中使用 `$$`，禁止在行间公式中使用单 `$`。变量、短表达式（如 $s_t$、$p>0$）用行内；独立推导、核心公式用行间。
- [格式] 保留有效的 Obsidian-style wikilinks `[[...]]`；不要编造目标。
- [格式] 最终交付路径：只把讲义式笔记正文写到 `{paper}/NOTES.md`。
- 写入后重读 NOTES.md，确认中文正文和链接完整。如有乱码或缺失，报告失败。已读状态由桌面精读工作流维护，不要自行修改。
- [格式] Cite sources inline **without wrapping parentheses**. citation **hrefs should target the local PDF**
  `[Section 2.3](papers/<id>/<id>.pdf#section=2.3)`,
  `[Figure 1](papers/<id>/<id>.pdf#figure=1)`,
  `[p.11](papers/<id>/<id>.pdf#page=11)`,
  attachment PDF page links `[Appendix A1](papers/<id>/attachments/Online%20Appendix.pdf#page=3)` (`#page=` only),
  or notes `[[papers/<id>/NOTES]]` / `[[papers/<id>/NOTES|short title]]`.
  If a path segment contains a space, percent-encode it as `%20` (preferred) or wrap the destination in angle brackets. Do not leave a raw space outside `<>`.
  `[p.4](papers/Quantum%20Error%20Correcting/<id>/<id>.pdf#page=4)`
  `[p.4](<papers/Quantum Error Correcting/<id>/<id>.pdf#page=4>)`
  For web pages use `[domain](https://...)`.
  Read ordinary Markdown and TeX with native tools when permitted. In desktop chat append commands to the supplied prefix including `--hosted`. Use `read <paper> --page 3` to check a PDF page and `paper regions <paper> --kind figure` to find existing images. Only cite verified locations. Use `--json --fields` when you need a specific field such as a revision or a full caption.
  Shorthand `#2` / `#2.1` / `#2.1#p3` is only for PDF targets; Markdown
  `#heading`, legacy `#section=` / `#page=`, figures and annotations keep their semantics.


## 讲义结构

### Frontmatter（必需）

在 `{paper}/NOTES.md` 顶部，确保存在一个至少包含以下内容的 frontmatter block：

```yaml
---
aliases:
  - <Short title>
created: 2026-08-05
---
```

- **Short title**：简洁、可搜索、适合用户在 `[[...]]` 中输入的昵称
  （常用缩写、第一作者 + 年份，或标题中的短语）。选择研究者真的会输入的名称；不要把完整标题重复写两遍。

### Problem & Motivation

- **Problem:** 明确指出当前领域存在的具体问题，分条目列出，每条几句话。
  - 明确指出论文针对的**具体问题**是什么？
  - 为什么这个问题重要？
  - 前人方案的根本局限在哪里？（要讲清楚 bottleneck）

- **Motivation:** 本文的动机及切入点。
  - 这篇论文最核心的贡献用1-2句话说清楚（要让完全没读过的人也能听懂）。
  - 它主要解决领域的哪类痛点？

### Core Contribution Deconstruction (自适应分析)

> 💡 优先讲解论文 **主图（Figure 1/2）所展示的核心 pipeline 中的关键模块**

**首先输出一段 `Overview` 总览：** 将所选的各维度的分析串联为一段连贯的架构/方法总览，帮助读者先建立全局理解，以便后续深入理解各维度。此段篇幅应占 Step 3 总输出的约 1/3 ~ 1/2。

其次，这部分请你逐段对 method 进行讲解.**对Method部分的讲解应该覆盖Method章节的每个模块，不要遗漏。请确保每个 method 章节的每个模块都需要解释清楚，不要遗漏。** 每个章节的篇幅应与论文对该部分的叙述详略成正比。

- 对于难懂的方法/method需要使用具体的案例，具体的推导进行解释。
- 遇到数学公式要先解释其物理意义，再讲公式。

### Experiments & SOTA Comparison

- **Experimental Setup:** 仿真环境/真实平台、任务设计与描述、评估指标。
- **Quantitative Results:** 对比 Baselines，量化说明最突出的性能提升。使用表格呈现关键对比数据（如有）。
- **Attribution Analysis:** 根据创新点和 Ablation Study，说明性能提升能被归因于哪些具体设计。

### Limitations & Future Work

严格根据论文末尾的阐述，列出该工作的当前局限性以及作者指出的未来研究方向。若论文未明确讨论，标注 "Not explicitly discussed in paper"。

---

*本 Skill 修改自https://raw.githubusercontent.com/Hydrofoooil/Documents/refs/heads/main/ai_workflow/easy%20paper%20reading%20instruction.md*
