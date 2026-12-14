# Group 2: Hero Header, TL;DR, Triad, KPI Strip & Margin Callouts

Use these components at the top of the explainer so a busy researcher gets the paper's identity, core thesis, and headline numbers within the first screenful—set directly on open paper with hairline dividers rather than boxed cards.

## Components in This Group

1. **Paper Hero Header** (`.pe-hero`) — Editorial `.eyebrow` with hairline rule, bold serif `<h1>`, `.lead` thesis, dot-separated `.meta`, and right-aligned `.jumps` shortcuts.
2. **TL;DR Summary** (`.pe-tldr`) — Left `3px` brand-color rule anchoring a crisp serif 2-sentence takeaway.
3. **3-Column Problem / Idea / Result** (`.pe-triad`) — Open 3-column grid with optional `.mini` SVG sparkline slot above each column.
4. **KPI Metric Strip** (`.pe-kpi-grid`) — 4-column typographic stat bar with hairline vertical dividers, large serif numerals, and baseline deltas.
5. **Semantic Margin Callout** (`.margin.pe-callout`) — Left hairline note with label column; tones: default (`--emphasis`), `.is-teal` (`--teal`), `.is-amber` (`--gold`), `.is-rose` (`--rose`).

## CSS (Append After Group 1 Base CSS)

```css
/* Paper Hero */
.pe-hero { padding: 7px 0 0; }
.eyebrow { gap: 15px; color: var(--muted); font-size: 13px; letter-spacing: .04em; }
.eyebrow i { font: italic 21px/1.4 var(--serif); letter-spacing: 0; color: var(--emphasis); }
.eyebrow::before { content: ""; width: 32px; height: 1px; background: var(--mid); order: 1; }
.eyebrow span { order: 2; }
h1 {
  font-weight: 900;
  font-size: clamp(30px, 6.1cqw, 54px);
  line-height: 1.3;
  letter-spacing: -.035em;
  margin: 10px 0 12px -0.035em;
}
.lead { font-size: 17px; line-height: 1.85; color: var(--body); text-wrap: pretty; }
.meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 18px;
  color: var(--muted);
  font-size: 13px;
  margin-top: 16px;
}
.meta span + span:before { content: "·"; margin-right: 18px; }
.meta a, .margin a { color: var(--emphasis); font-size: 13px; }
.jumps { display: flex; gap: 18px; margin-left: auto; }
.meta .jumps:before { display: none; }

/* TL;DR Summary */
.pe-tldr {
  border-left: 3px solid var(--brand-color);
  padding: 2px 0 2px 24px;
  margin-top: 34px;
}
.pe-tldr b { font: 600 13px var(--mono); color: var(--emphasis); }
.pe-tldr p { font: 600 22px/1.75 var(--serif); color: var(--ink); margin-top: 6px; }

/* 3-Column Problem / Idea / Result */
.pe-triad {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 4%;
  margin-top: 34px;
}
.pe-triad b { font: 500 13px var(--sans); color: var(--emphasis); }
.pe-triad h3 { margin: 5px 0 8px; }
.pe-triad p { font-size: 15px; }
.mini { margin: 6px 0 18px; }

/* KPI Metric Strip */
.pe-kpi-grid {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 0;
  margin-top: 34px;
}
.pe-kpi-grid > div {
  display: grid;
  gap: 9px;
  padding-left: 12%;
  border-left: 1px solid var(--hair);
  font-size: 14px;
  color: var(--muted);
}
.pe-kpi-grid > div:first-child { padding: 0; border: 0; }
.pe-kpi-grid strong {
  font: 500 46px/1 var(--serif);
  letter-spacing: -.04em;
  color: var(--ink);
  font-variant-numeric: lining-nums tabular-nums;
}
.pe-kpi-grid i { font-size: 25px; }
.pe-kpi-grid small { color: var(--teal); font-size: 13px; }
.pe-kpi-grid > div:last-child small { color: var(--muted); }

/* Semantic Margin Callouts */
.margin {
  --tone: var(--emphasis);
  display: grid;
  grid-template-columns: 90px 1fr;
  gap: 16px;
  align-items: baseline;
  padding: 6px 0 6px 17px;
  border-left: 2px solid var(--tone);
}
.margin + .margin { margin-top: 20px; }
.margin b { color: var(--tone); font-size: 14px; }
.margin p { font-size: 15px; }
.is-teal { --tone: var(--teal); }
.is-amber { --tone: var(--gold); }
.is-rose { --tone: var(--rose); }

@container (max-width: 680px) {
  .lead { font-size: 16px; }
  .pe-triad { gap: 20px; }
  .pe-triad h3 { font-size: 17px; }
  .pe-tldr p { font-size: 19px; }
  .pe-kpi-grid strong { font-size: 36px; }
  .pe-kpi-grid > div { padding-left: 8%; }
  .pe-kpi-grid small { font-size: 12px; }
  .meta { gap: 4px 12px; }
  .meta span + span:before { margin-right: 12px; }
}
@container (max-width: 525px) {
  h1 { font-size: clamp(25px, 7.8cqw, 36px); text-wrap: initial; }
  .eyebrow { font-size: 12px; gap: 9px; }
  .eyebrow i { font-size: 18px; }
  .eyebrow:before { width: 20px; }
  .meta { font-size: 12px; }
  .jumps { margin: 2px 0 0; flex-basis: 100%; }
  .pe-tldr { padding-left: 14px; }
  .pe-triad { grid-template-columns: 1fr; gap: 24px; }
  .pe-triad > div { display: grid; grid-template-columns: 26% 1fr; column-gap: 18px; align-items: center; }
  .mini { grid-row: 1 / 4; align-self: center; margin: 0; }
  .mini svg { height: auto; }
  .pe-kpi-grid { grid-template-columns: repeat(2, 1fr); row-gap: 25px; }
  .pe-kpi-grid > div:nth-child(odd) { border: 0; padding: 0; }
  .margin { display: block; padding: 0 0 0 14px; }
  .margin b { display: block; margin-bottom: 3px; }
}
```

## Ready-to-Use HTML Snippets

### 1. Paper Hero Header

```html
<div class="pe-hero">
  <div class="eyebrow"><i>NeurIPS 2025</i><span>arXiv:2501.00000 &nbsp;/&nbsp; 效率与注意力</span></div>
  <h1>论文核心问题或标题一句话点题</h1>
  <p class="lead">用一到两句平实的话概括论文如何绕开关键瓶颈以及换来的核心收益。</p>
  <div class="meta">
    <span>First Author, Second Author, et al.</span>
    <span>Institution</span>
    <span>2025</span>
    <span class="jumps"><a href="#sec-formulation">公式 ↓</a><a href="#sec-results">实验 ↓</a></span>
  </div>
</div>
```

### 2. TL;DR Summary

```html
<div class="pe-tldr" id="ex-tldr">
  <b>TL;DR</b>
  <p>先粗读，再精读。检索分支只取相关页的原文，压缩分支和局部窗口分别补足全局信息和近期细节。</p>
</div>
```

### 3. 3-Column Problem / Idea / Result (`.pe-triad`)

```html
<div class="pe-triad">
  <div>
    <!-- Optional: <div class="mini">...small inline SVG sparkline...</div> -->
    <b>问题</b>
    <h3>每一步都重读全文</h3>
    <p>上下文越长，每步解码从显存搬运历史键值的时间就越长。</p>
  </div>
  <div>
    <b>思路</b>
    <h3>按页筛选历史</h3>
    <p>用查询给页摘要打分，选出前 k 页，再对命中的页逐词计算。</p>
  </div>
  <div>
    <b>结果</b>
    <h3>3.4× 解码加速</h3>
    <p>在 128K 上下文下匹配全量注意力精度，同时减少 74% 键值读取。</p>
  </div>
</div>
```

### 4. KPI Metric Strip (`.pe-kpi-grid`)

```html
<div class="pe-kpi-grid" aria-label="核心实验指标">
  <div><span>RULER-64K</span><strong>84.6</strong><small>+2.1 分</small></div>
  <div><span>LongBench</span><strong>50.4</strong><small>+1.3 分</small></div>
  <div><span>解码延迟</span><strong>14.2 <i>ms</i></strong><small>−34.0 ms / token</small></div>
  <div><span>解码加速比</span><strong>3.4<i>×</i></strong><small>相对全量注意力</small></div>
</div>
```

### 5. Semantic Margin Callouts (`.margin.pe-callout`)

```html
<aside class="margin pe-callout">
  <b>核心方法</b>
  <p>先用轻量摘要为每一页打分，只对排名靠前的页计算精确注意力。</p>
</aside>
<aside class="margin pe-callout is-teal">
  <b>直觉</b>
  <p>摘要像书的索引，能指明答案可能在哪几页；要读到原句，还得翻到对应页码。</p>
</aside>
<aside class="margin pe-callout is-amber">
  <b>权衡</b>
  <p>增大 k 可以覆盖更多线索，同时会增加每一步需要搬运的数据量。</p>
</aside>
<aside class="margin pe-callout is-rose">
  <b>局限</b>
  <p>如果摘要漏掉了关键线索，检索分支可能跳过包含答案的整页。</p>
</aside>
```
