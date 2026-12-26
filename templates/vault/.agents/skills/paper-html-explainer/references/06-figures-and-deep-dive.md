# Group 6: Figures, Native Lightbox, Floating Term Tooltip, Deep Dive & Closing

Use these components to ground the explanation in the paper's actual figures, define jargon inline without breaking reading flow, tuck heavy proofs or hyperparameters behind hairline `<details>`, and close with a balanced critique and sandbox-safe BibTeX copy.

## Components in This Group

1. **Paper Figure Showcase + Native `<dialog class="pe-lightbox">` Zoom** (`.pe-figure-card`) — Displays original local paper figures (`<img src="source/figures/...">`) or inline SVGs on crisp white backing with zoom button (`#zoom`), numbered italic `.notes`, and a native modal `<dialog>` lightbox.
2. **Inline Glossary Term + Floating Tooltip** (`.term.pe-term` + `#tooltip`) — Dotted emphasis underline `<button>` with viewport-clamped floating tooltip (hover, focus, tap/click, scroll/Esc dismiss).
3. **Collapsible Deep Dive &amp; FAQ** (`.pe-details`) — Hairline `<details>` accordion with serif `+` / `−` toggle in `--emphasis`.
4. **Strengths &amp; Limitations Grid** (`.pe-critique-grid` + `.compare`) — Open two-column editorial assessment separated by a vertical hairline.
5. **BibTeX Citation Copy Block** (`.pe-bib-card` + `[data-pe-copy]`) — Pre-formatted citation block with sandbox-safe Clipboard API + Range/execCommand fallback.

## Figure Path Rules (Agentero Preview Jail)

- Always use paths relative to `{paper}/` (prefer `images/figures/...` / `images/tables/...` from `paper regions`; fall back to `source/figures/...` or `assets/...`). Never prefix `papers/<id>/` and never use `../`.
- When layout slices are unavailable, render with `agentero paper render <paper> --page <n> [--box x,y,w,h] --output <paper>/assets/<name>.png` (or convert standalone PDF figures with `pdftoppm`).

## CSS (Append After Group 1 Base CSS)

```css
/* Figure Showcase & Native Dialog Lightbox */
.pe-zoom-trigger {
  display: block;
  width: 100%;
  cursor: zoom-in;
  background: #fff;
  margin-top: 16px;
}
.pe-zoom-trigger img, .pe-zoom-trigger svg { display: block; width: 100%; height: auto; }
.notes {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6%;
  margin-top: 18px;
}
.notes p { display: flex; gap: 12px; font-size: 15px; }
.notes i { color: var(--emphasis); font: italic 24px var(--serif); flex: none; }
#lightbox { width: min(94vw, 1450px); }
.zoom-area { overflow: auto; background: #fff; }
.zoom-area img, .zoom-area svg { display: block; width: 100%; height: auto; }

/* Hairline Collapsible Deep Dive & FAQ */
details { border-bottom: 1px solid var(--hair); }
summary {
  cursor: pointer;
  padding: 16px 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-weight: 500;
  gap: 12px;
  list-style: none;
}
summary::-webkit-details-marker { display: none; }
summary:after { content: "+"; color: var(--emphasis); font: 24px/1 var(--serif); }
details[open] summary:after { content: "−"; }
details[open] > :not(summary) { animation: appear .33s var(--ease); }
details p { padding-bottom: 20px; font-size: 15px; }

/* Inline Glossary Term & Floating Tooltip */
.term { border-bottom: 1px dotted var(--emphasis); color: var(--emphasis); line-height: 1.4; }
#tooltip {
  position: fixed;
  z-index: 12;
  width: min(260px, 90vw);
  background: var(--ink);
  color: var(--paper);
  padding: 12px 16px;
  font-size: 14px;
  line-height: 1.65;
  pointer-events: none;
}

/* BibTeX Copy Block */
#bib {
  margin: 14px 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  background: var(--faint);
  padding: 20px 24px;
  font: 13px/1.85 var(--mono);
}
[data-pe-copy] { color: var(--emphasis); font-size: 13px; }
[data-pe-copy]:hover { text-decoration: underline; }

@media (max-width: 720px) {
  .zoom-area svg { min-width: 720px; }
}
@container (max-width: 525px) {
  .notes { grid-template-columns: 1fr; gap: 20px; }
  #bib { font-size: 12px; padding: 14px; }
}
```

## Ready-to-Use HTML Snippets

### 1. Original Paper Figure Showcase + Shared `<dialog>` Lightbox

```html
<div class="pe-figure-card">
  <figure data-pe-figure>
    <div class="head">
      <span><i class="fig">Fig. 1</i>整体框架与硬件对齐块布局</span>
      <button type="button" class="icon" data-pe-zoom-btn title="放大" aria-label="放大图版">
        <svg class="ico"><use href="#zoom"/></svg>
      </button>
    </div>
    <button type="button" class="pe-zoom-trigger" data-pe-zoom data-caption="Fig. 1 · 整体框架与硬件对齐块布局" aria-label="放大查看 Fig. 1">
      <img src="source/figures/fig1.png" alt="Figure 1: Overall architecture">
    </button>
    <figcaption>点击图版或右上角图标可全屏放大检视细节。</figcaption>
    <div class="notes">
      <p><i>1</i>将每 B 个连续键向量池化为轻量页摘要，与完整 KV Cache 并排存放。</p>
      <p><i>2</i>组内共享 Top-k 索引表，让同一 GQA 头组读取完全一致的内存块。</p>
    </div>
  </figure>
</div>

<!-- Place once near the end of <body> -->
<dialog id="lightbox" class="pe-lightbox" aria-label="图版放大预览">
  <div class="head">
    <span id="lightbox-title">图版放大预览</span>
    <button type="button" class="icon dismiss" aria-label="关闭"><svg class="ico"><use href="#close"/></svg></button>
  </div>
  <div class="zoom-area"></div>
  <div class="notes"></div>
</dialog>
```

### 2. Inline Glossary Terms + Floating Tooltip Container

```html
<p>
  在 <button type="button" class="term pe-term" aria-expanded="false" data-tip="Grouped-Query Attention，分组查询注意力：多个查询头共享同一组键和值。">GQA</button> 中，多个查询头共享一份
  <button type="button" class="term pe-term" aria-expanded="false" data-tip="缓存历史词元的键和值，供后续解码步骤复用。">KV Cache</button>，先合并分数再取 Top-k 可避免重复搬运。
</p>

<!-- Place once near the end of <body> -->
<div id="tooltip" role="tooltip" hidden></div>
```

### 3. Collapsible Deep Dive &amp; Q&amp;A Accordion (`.pe-details`)

```html
<details class="pe-details">
  <summary>附录超参与训练配置（Appendix B）</summary>
  <p>块大小 B = 64，Top-k = 16，局部窗口 W = 512。具体 GPU 集群规模：原文未明确说明。</p>
</details>
```

### 4. Strengths &amp; Limitations Grid (`.pe-critique-grid` wrapping `.compare` from Group 3)

```html
<div class="pe-critique-grid">
  <div class="compare">
    <div>
      <h3>优势 · 定位具体片段</h3>
      <p>端到端训练的块级路由避免了推理期丢弃缓存带来的精度断崖，且硬件对齐布局把 FLOP 节省转化为真实加速。</p>
    </div>
    <div>
      <h3>局限 · 汇总分散线索</h3>
      <p>需要预训练或继续预训练而非零样本即插即用（Sec. 6）；在低于 4K 的短上下文上路由开销抵消了加速收益。</p>
    </div>
  </div>
</div>
```

### 5. BibTeX Citation Copy Block (`.pe-bib-card`)

```html
<div class="pe-bib-card">
  <div class="specimen">
    <div class="head">
      <span>引用原文</span>
      <button type="button" id="copy" aria-live="polite" data-pe-copy="#bib">复制 BibTeX</button>
    </div>
    <pre id="bib">@inproceedings{author2025paper,
  title     = {Exact Paper Title},
  author    = {First Author and Second Author},
  booktitle = {NeurIPS},
  year      = {2025}
}</pre>
  </div>
</div>
```

## Runtime Hooks (Lightbox, Tooltip &amp; Copy)

Keep `[data-pe-figure]` / `[data-pe-zoom]` / `[data-pe-zoom-btn]` (+ `<dialog id="lightbox">`), `.pe-term[data-tip]` (+ `#tooltip`), and `[data-pe-copy="<selector>"]` intact; all are wired automatically by `references/07-assembly-blueprint.md`.
