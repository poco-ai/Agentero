# Group 3: Comparison, Method Pipeline, Stepper & Animated SVG Schematics

Use these components to turn dense method sections into visual mental models. Prefer **one** clear interactive diagram or stepper over five paragraphs of prose. All components sit directly on `--paper` with hairline structure and container-query breakpoints.

## Components in This Group

1. **Prior vs. Proposed Comparison** (`.compare.pe-compare`) — Two-column open contrast split by a vertical hairline, with optional `.sample` visual bar strips.
2. **Numbered Method Pipeline** (`.pe-pipeline`) — Three-stage italic-numbered flow connected by hairline arrows and mono tensor-shape transforms.
3. **Interactive Step-Through Walkthrough** (`.pe-stepper` / `[data-pe-stepper]`) — `.head` with `.pager` prev/next icons, underline `.switch` stage bar, `<svg class="schema">` stage diagram, and `.slides` left-bordered explanations.
4. **Interactive / Animated SVG Schematic** (`.pe-svg-card`) — Borderless `<figure>` with `.head` (optional `.switch` + `.icon.replay`), responsive `<svg class="schema">` or interactive `.controls` range slider (`input[type=range]`), and `figcaption`.

## CSS (Append After Group 1 Base CSS)

```css
/* Prior vs. Proposed Comparison */
.compare {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6%;
  margin-top: 28px;
}
.compare > div + div { position: relative; }
.compare > div + div:before {
  content: "";
  position: absolute;
  left: -6.5%;
  height: 100%;
  width: 1px;
  background: var(--hair);
}
.compare h3 { margin: 5px 0 8px; }
.compare p { font-size: 15px; }
.sample { display: flex; gap: 1%; margin: 18px 0; }
.sample i { background: var(--hair); height: 34px; flex: 1; }
.sample.is-dense i { background: var(--body); }
.sample .hit { background: var(--brand-color); }

/* Numbered Method Pipeline */
.pe-pipeline {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 4%;
  margin-top: 28px;
}
.pe-pipeline > div { position: relative; }
.pe-pipeline em {
  display: flex;
  align-items: center;
  gap: 16px;
  font: italic 24px var(--serif);
  color: var(--emphasis);
}
.pe-pipeline > div:not(:last-child) em:after {
  content: "";
  height: 1px;
  flex: 1;
  background: var(--mid);
}
.pe-pipeline > div:not(:last-child):before {
  content: "";
  width: 7px;
  height: 7px;
  position: absolute;
  right: 0;
  top: 11px;
  border-right: 1px solid var(--mid);
  border-top: 1px solid var(--mid);
  transform: rotate(45deg);
}
.pe-pipeline h3 { margin: 5px 0 8px; }
.pe-pipeline p { font-size: 15px; }
.pe-pipeline code { color: var(--muted); font-size: 13px; display: block; margin-top: 12px; }

/* Interactive Stepper & SVG Schematics */
.pager { gap: 12px; font: 13px var(--mono); }
.schema { width: 100%; margin: 15px 0; }
.schema text { font: 14px var(--sans); fill: var(--body); }
.schema .sub-text { font: 12px var(--mono); fill: var(--muted); font-variant-numeric: tabular-nums; }
.schema .lit { fill: var(--emphasis); }
.pe-stages { gap: 0; margin: 12px 0 4px; }
.pe-stages button { flex: 1; border-bottom: 1px solid var(--hair); }
.slides { min-height: 4em; }
.slides p {
  border-left: 2px solid var(--brand-color);
  padding-left: 18px;
  font-size: 15px;
  animation: appear .33s var(--ease);
}

/* Interactive Range Controls (optional for interactive hero/mechanism SVG) */
.controls { gap: 12px; font-size: 14px; }
.controls label { font: italic 20px var(--math); }
.controls output { font: 500 16px var(--mono); width: 1.4em; text-align: center; color: var(--emphasis); }
input[type=range] {
  appearance: none;
  background: transparent;
  margin: 0;
  width: 138px;
  height: 28px;
  cursor: ew-resize;
  accent-color: var(--brand-color);
}
input[type=range]::-webkit-slider-runnable-track {
  height: 3px;
  background: linear-gradient(to right, var(--brand-color) var(--pct, 50%), var(--hair) var(--pct, 50%));
}
input[type=range]::-webkit-slider-thumb {
  appearance: none;
  height: 14px;
  width: 14px;
  background: var(--brand-color);
  border-radius: 50%;
  margin-top: -5.5px;
}
input:disabled { opacity: .4; cursor: default; }
.pe-readout { font-variant-numeric: tabular-nums; color: var(--body); font-size: 14px; }
.pe-readout strong { color: var(--emphasis); font-weight: 600; }
.replay { margin-left: 4px; }

@container (max-width: 680px) {
  .pe-pipeline { gap: 20px; }
  .pe-pipeline h3, .compare h3 { font-size: 17px; }
}
@container (max-width: 525px) {
  .compare, .pe-pipeline { grid-template-columns: 1fr; gap: 24px; }
  .compare > div + div:before { display: none; }
  .pe-pipeline > div { padding-left: 42px; }
  .pe-pipeline em { position: absolute; top: 0; left: 0; }
  .pe-pipeline > div:not(:last-child):before { display: none; }
  .pe-pipeline code { margin-top: 4px; }
  .controls { gap: 6px; }
  input[type=range] { width: 24cqw; }
  .controls output { font-size: 14px; }
  .controls .icon { width: 26px; }
  .pe-readout { font-size: 12px; }
  .slides p { font-size: 14px; }
}
```

## Ready-to-Use HTML Snippets

### 1. Prior vs. Proposed Comparison (`.compare.pe-compare`)

```html
<div class="compare pe-compare">
  <div>
    <h3>全量注意力</h3>
    <div class="sample is-dense" aria-hidden="true">
      <i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i>
    </div>
    <p>每一步都读完整的键和值。上下文越长，从显存搬运的数据就越多。</p>
  </div>
  <div>
    <h3>按页检索</h3>
    <div class="sample" aria-hidden="true">
      <i></i><i class="hit"></i><i></i><i></i><i></i><i class="hit"></i><i></i><i></i><i></i><i class="hit"></i><i></i><i></i>
    </div>
    <p>先用摘要定位候选页，再取出命中的页内所有词元的键和值，逐个计算注意力。</p>
  </div>
</div>
```

### 2. Numbered Method Pipeline (`.pe-pipeline`)

```html
<div class="pe-pipeline" role="list" aria-label="方法流程">
  <div role="listitem">
    <em>01</em>
    <h3>分块压缩</h3>
    <p>将每页的键压成一个摘要向量。</p>
    <code>B × d → d</code>
  </div>
  <div role="listitem">
    <em>02</em>
    <h3>按分数选页</h3>
    <p>组内合并分数，取前 k 页。</p>
    <code>N / B → k</code>
  </div>
  <div role="listitem">
    <em>03</em>
    <h3>融合输出</h3>
    <p>门控加权三路注意力结果。</p>
    <code>3 × d → d</code>
  </div>
</div>
```

### 3. Interactive Step-Through Walkthrough (`.pe-stepper`)

```html
<div class="pe-stepper">
  <figure data-pe-stepper>
    <div class="head">
      <span><i class="fig">Fig. 2</i>跟随一次查询</span>
      <div class="pager">
        <button class="icon" data-step-prev aria-label="上一步"><svg class="ico" style="transform:rotate(180deg)"><use href="#next"/></svg></button>
        <span data-step-counter>1 / 3</span>
        <button class="icon" data-step-next aria-label="下一步"><svg class="ico"><use href="#next"/></svg></button>
      </div>
    </div>
    <div class="switch pe-stages" role="tablist" aria-label="算法步骤">
      <button type="button" role="tab" aria-pressed="true" data-step="0">分块压缩</button>
      <button type="button" role="tab" aria-pressed="false" data-step="1">Top-k 检索</button>
      <button type="button" role="tab" aria-pressed="false" data-step="2">门控融合</button>
    </div>
    <div class="slides" aria-live="polite">
      <p data-step-panel="0">把连续的 <i>B</i> 个词元划为一页。每页保留原始的键和值，另存一个摘要向量。打分时，每页只需读一个向量。</p>
      <p data-step-panel="1" hidden>查询与各页摘要做点积，同组的查询头合并分数，选出得分最高的前 <i>k</i> 页。</p>
      <p data-step-panel="2" hidden>三路注意力并行计算。每个头用独立的门控系数缩放各路输出，再把它们相加。</p>
    </div>
  </figure>
</div>
```

### 4. Theme-Aware Inline SVG Architecture Schematic (`.pe-svg-card`)

```html
<div class="pe-svg-card">
  <figure data-pe-reveal>
    <div class="head">
      <span><i class="fig">Fig. 3</i>三分支注意力</span>
      <button class="icon replay" title="重播" aria-label="重播架构动画"><svg class="ico"><use href="#refresh"/></svg></button>
    </div>
    <svg class="schema" viewBox="0 0 720 220" role="img" aria-label="当前查询同时经过压缩、检索和局部窗口分支，由门控汇合为输出">
      <path d="M64 110 C150 110 185 40 270 40" stroke="var(--mid)" stroke-width="1.4" fill="none" data-pe-ink />
      <path d="M64 110 H270" stroke="var(--brand-color)" stroke-width="2.2" fill="none" data-pe-ink />
      <path d="M64 110 C150 110 185 180 270 180" stroke="var(--mid)" stroke-width="1.4" fill="none" data-pe-ink />

      <path d="M405 40 C485 40 510 110 585 110" stroke="var(--mid)" stroke-width="1.4" fill="none" data-pe-ink="360" />
      <path d="M405 110 H585" stroke="var(--brand-color)" stroke-width="2.2" fill="none" data-pe-ink="360" />
      <path d="M405 180 C485 180 510 110 585 110" stroke="var(--mid)" stroke-width="1.4" fill="none" data-pe-ink="360" />

      <path d="M585 110 H696" stroke="var(--body)" stroke-width="1.5" fill="none" data-pe-ink="700" />
      <path d="M689 105 l7 5 -7 5" stroke="var(--body)" stroke-width="1.5" fill="none" />

      <circle cx="64" cy="110" r="6" fill="var(--body)" />
      <text x="64" y="88" text-anchor="middle">查询</text>
      <text x="64" y="142" text-anchor="middle" class="sub-text">qₜ</text>

      <circle cx="270" cy="40" r="2.5" fill="var(--mid)" />
      <circle cx="405" cy="40" r="2.5" fill="var(--mid)" />
      <text x="338" y="45" text-anchor="middle">压缩摘要</text>

      <circle cx="270" cy="110" r="2.5" fill="var(--brand-color)" />
      <circle cx="405" cy="110" r="2.5" fill="var(--brand-color)" />
      <text x="338" y="115" text-anchor="middle" class="lit">Top-k 页</text>

      <circle cx="270" cy="180" r="2.5" fill="var(--mid)" />
      <circle cx="405" cy="180" r="2.5" fill="var(--mid)" />
      <text x="338" y="185" text-anchor="middle">滑动窗口</text>

      <circle cx="585" cy="110" r="15" fill="var(--faint)" />
      <text x="585" y="115" text-anchor="middle" class="lit">Σ</text>
      <text x="585" y="78" text-anchor="middle">门控</text>
      <text x="696" y="140" text-anchor="end" class="sub-text">oₜ</text>
    </svg>
    <figcaption>三路并行读取不同粒度的上下文，每个注意力头独立决定各分支的权重。</figcaption>
  </figure>
</div>
```

## Runtime Hooks (Stepper & Stroke Ink Reveal)

Keep `[data-pe-stepper]` (`[data-step]`, `[data-step-panel]`, `[data-step-prev]`, `[data-step-next]`, `[data-step-counter]`) and `[data-pe-reveal]` + `[data-pe-ink]` + `.replay` attributes intact; all are wired automatically by `references/07-assembly-blueprint.md`.
