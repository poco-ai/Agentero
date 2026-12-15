# Group 5: Booktabs Tables, Animated Horizontal Bars, SVG Plots & Attribution

Present quantitative evidence with minimal ink and unmistakable editorial hierarchy: hairline booktabs tables, a soft `--wash` highlight on the proposed row, flat animated horizontal bars with axis ticks, direct-labeled inline SVG trend curves, and margin-note claim attribution.

## Components in This Group

1. **Publication Benchmark Table** (`.pe-table-wrap` + `.pe-table`) — Tabular numbers, right-aligned metrics, `<u>` second-best underline, `<tr class="best">` highlighted with `--wash` + `--emphasis`, and `<small>` baseline deltas.
2. **Animated Horizontal Bar Chart** (`.bars.pe-bars`) — Zero-CDN flat bars on `--faint` tracks with bottom `.ticks` scale and scroll-reveal `scaleX` animation (`.replay`).
3. **Inline SVG Scaling Curve** (`.pe-chart-card` + `svg.plot`) — Hairline horizontal grid, crisp `2.4px` polylines, `--paper`-stroked data markers, direct end-of-line labels (`.lit`), and stroke-draw `ink()` reveal.
4. **Claim-to-Evidence Attribution** (`.pe-evidence`) — Uses `.margin.pe-callout.is-teal` / `.is-amber` (from Group 2) with inline figure/table jump links.

## CSS (Append After Group 1 Base CSS)

```css
/* Publication Booktabs Table (builds on base table/td/th rules) */
table { border-collapse: collapse; width: 100%; font-size: 15px; font-variant-numeric: tabular-nums; }
td, th { text-align: left; padding: 14px 12px; border-bottom: 1px solid var(--hair); font-weight: 400; }
thead th { font-size: 13px; color: var(--muted); border-bottom: 1px solid var(--mid); line-height: 1.45; }
thead small { font: 11px var(--mono); }
.tablebox { margin-top: 6px; overflow-x: auto; }
.pe-table :is(td, th):not(:first-child) { text-align: right; }
.pe-table u { text-underline-offset: 4px; text-decoration-color: var(--muted); }
.pe-table small { display: inline-block; font-size: 12px; color: var(--muted); min-width: 35px; font-weight: 400; }
.best { background: var(--wash); }
.best > * { color: var(--emphasis); font-weight: 600; }
.best small { color: var(--teal); }

/* Horizontal Bar Chart */
.bars { display: grid; gap: 18px; margin: 28px 0; }
.bars > div { display: grid; grid-template-columns: 138px 1fr 44px; align-items: center; gap: 14px; font-size: 14px; }
.bars > div:not(.ticks) > div { height: 22px; background: var(--faint); }
.bars b { display: block; height: 100%; background: var(--mid); transform-origin: left; }
.bars > div:first-child b { background: var(--brand-color); }
.bars strong { text-align: right; font: 15px var(--mono); }
.ticks, .ticks div { color: var(--muted); font: 12px var(--mono); }
.ticks div { display: flex; justify-content: space-between; }

/* Inline SVG Scaling Curve */
.plot { width: 100%; margin: 15px 0; }
.plot text { font: 13px var(--sans); fill: var(--muted); font-variant-numeric: tabular-nums; }
.plot .lit { fill: var(--emphasis); font-weight: 600; }
.plot .series { fill: none; stroke-width: 2.4; stroke-linejoin: round; }

@container (max-width: 525px) {
  .bars > div { grid-template-columns: 105px 1fr 36px; gap: 7px; font-size: 13px; }
  .bars strong { font-size: 13px; }
  .ticks div { font-size: 10px; }
  td, th { font-size: 13px; padding: 11px 4px; }
  thead th { font-size: 11px; }
  .pe-table small { display: block; font-size: 11px; }
  .pe-table th:first-child { width: 25%; }
}
```

## Ready-to-Use HTML Snippets

### 1. Publication Benchmark Table (`.pe-table-wrap` + `.pe-table`)

```html
<div class="pe-table-wrap">
  <figure id="benchmark">
    <div class="head">
      <span><i class="fig">Table 1</i>长上下文基准对比</span>
      <span class="small">Sec. 4.1</span>
    </div>
    <div class="tablebox">
      <table class="pe-table">
        <thead>
          <tr>
            <th>方法</th>
            <th>RULER-64K ↑</th>
            <th>LongBench ↑</th>
            <th>延迟 ↓<br><small>ms / token</small></th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <th>Full Attention</th>
            <td><u>82.5</u></td>
            <td><u>49.1</u></td>
            <td>48.2</td>
          </tr>
          <tr>
            <th>H2O Eviction</th>
            <td>76.4 <small>−6.1</small></td>
            <td>45.8 <small>−3.3</small></td>
            <td><u>17.5</u></td>
          </tr>
          <tr class="best">
            <th>Proposed Method</th>
            <td>84.6 <small>+2.1</small></td>
            <td>50.4 <small>+1.3</small></td>
            <td>14.2</td>
          </tr>
        </tbody>
      </table>
    </div>
    <figcaption>粗体标出最优值，下划线标出次优值，小字为相对全量注意力的差值。</figcaption>
  </figure>
</div>
```

### 2. Horizontal Bar Chart (`.bars.pe-bars`)

```html
<figure id="ablation" data-pe-reveal>
  <div class="head">
    <span><i class="fig">Fig. 4</i>去掉哪个组件影响最大？</span>
    <button class="icon replay" aria-label="重播消融图" title="重播"><svg class="ico"><use href="#refresh"/></svg></button>
  </div>
  <div class="bars pe-bars">
    <div><span>完整模型</span><div><b style="width:84.6%"></b></div><strong>84.6</strong></div>
    <div><span>去掉可学习门控</span><div><b style="width:79.8%"></b></div><strong>79.8</strong></div>
    <div><span>去掉 Top-k 检索</span><div><b style="width:71.2%"></b></div><strong>71.2</strong></div>
    <div class="ticks"><span>RULER-64K</span><div><span>0</span><span>25</span><span>50</span><span>75</span><span>100</span></div></div>
  </div>
  <figcaption>消融对比（Table 3）：每次仅移除一个组件，观察同一任务上的分数变化。</figcaption>
</figure>
```

### 3. Inline SVG Scaling Curve (`.pe-chart-card` + `svg.plot`)

```html
<div class="pe-chart-card">
  <figure id="latency" data-pe-reveal>
    <div class="head">
      <span><i class="fig">Fig. 5</i>上下文越长，两条曲线相距越远</span>
      <button class="icon replay" aria-label="重播延迟曲线" title="重播"><svg class="ico"><use href="#refresh"/></svg></button>
    </div>
    <svg class="plot" viewBox="0 0 680 265" role="img" aria-label="全量注意力的延迟随上下文长度增长更快，提出方法增长较缓">
      <line x1="36" y1="34" x2="556" y2="34" stroke="var(--hair)" stroke-width="1" />
      <line x1="36" y1="84" x2="556" y2="84" stroke="var(--hair)" stroke-width="1" />
      <line x1="36" y1="134" x2="556" y2="134" stroke="var(--hair)" stroke-width="1" />
      <line x1="36" y1="184" x2="556" y2="184" stroke="var(--hair)" stroke-width="1" />
      <line x1="36" y1="234" x2="556" y2="234" stroke="var(--hair)" stroke-width="1" />

      <text x="36" y="18" text-anchor="start">延迟 ↑ (ms/tok)</text>
      <text x="36" y="256" text-anchor="middle">8K</text>
      <text x="209" y="256" text-anchor="middle">32K</text>
      <text x="383" y="256" text-anchor="middle">64K</text>
      <text x="556" y="256" text-anchor="middle">128K</text>

      <path class="series" stroke="var(--body)" d="M36 210 L209 177 L383 124 L556 41" data-pe-ink />
      <path class="series" stroke="var(--brand-color)" d="M36 216 L209 208 L383 196 L556 184" data-pe-ink="130" />

      <circle cx="36" cy="210" r="4" fill="var(--body)" stroke="var(--paper)" stroke-width="1.3" />
      <circle cx="209" cy="177" r="4" fill="var(--body)" stroke="var(--paper)" stroke-width="1.3" />
      <circle cx="383" cy="124" r="4" fill="var(--body)" stroke="var(--paper)" stroke-width="1.3" />
      <circle cx="556" cy="41" r="4" fill="var(--body)" stroke="var(--paper)" stroke-width="1.3" />

      <circle cx="36" cy="216" r="4" fill="var(--brand-color)" stroke="var(--paper)" stroke-width="1.3" />
      <circle cx="209" cy="208" r="4" fill="var(--brand-color)" stroke="var(--paper)" stroke-width="1.3" />
      <circle cx="383" cy="196" r="4" fill="var(--brand-color)" stroke="var(--paper)" stroke-width="1.3" />
      <circle cx="556" cy="184" r="4" fill="var(--brand-color)" stroke="var(--paper)" stroke-width="1.3" />

      <text x="568" y="45" text-anchor="start">Full Attention</text>
      <text x="568" y="188" text-anchor="start" class="lit">Proposed</text>
    </svg>
    <figcaption>解码延迟随上下文长度变化趋势（Fig. 5）。</figcaption>
  </figure>
</div>
```

### 4. Claim-to-Evidence Attribution (`.pe-evidence`, uses `.margin.pe-callout` from Group 2)

```html
<div class="pe-evidence">
  <aside class="margin pe-callout is-teal">
    <b>支持</b>
    <div>
      <strong>检索分支对分数的影响更大</strong>
      <p>移除 Top-k 检索后下降 13.4 分，移除可学习门控后下降 4.8 分。<a href="#ablation">图 4 ↗</a></p>
    </div>
  </aside>
  <aside class="margin pe-callout is-amber">
    <b>待验证</b>
    <div>
      <strong>短文本中的加速收益</strong>
      <p>曲线只覆盖 8K 及以上长度；更短的输入还需评估打分与调度开销。<a href="#latency">图 5 ↗</a></p>
    </div>
  </aside>
</div>
```

## Runtime Hooks (Bars &amp; Plot Reveal)

Keep `data-pe-reveal` on `<figure>` (with `.replay` button) and `data-pe-ink` on SVG series `<path>` elements; `.bars b` bars and `[data-pe-ink]` paths animate automatically on scroll-in and replay on button click via `references/07-assembly-blueprint.md`.
