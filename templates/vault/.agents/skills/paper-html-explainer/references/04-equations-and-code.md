# Group 4: Equations, Interactive Term Inspector, Code Tabs & Symbol Table

Because Agentero's HTML preview blocks external CDN scripts (`script-src 'unsafe-inline'`), **never rely on MathJax or KaTeX CDN scripts**. Render equations with book-style serif math (`--math`), Unicode operators, `.frac.pe-frac` fractions, `.paren` tall parentheses, and clickable dashed-underline terms that inspect definitions and tensor shapes inside a clean shaded drawer.

## Components in This Group

1. **Interactive Equation Inspector** (`.pe-eq-card` / `[data-pe-eq]`) — Click any dashed-underline term in `.equation` (plus optional `.equation.loss` row) to inspect its definition and tensor shape in `.pe-eq-drawer`. Active title color automatically matches the selected term's semantic tone (`--blue`, `--purple`, `--emphasis`, `--teal`, `--gold`, `--rose`).
2. **Intuition ↔ Formal Math Pair** (`.pe-math-pair`) — Side-by-side plain-language explanation and hairline-separated formal expression.
3. **Intuition / Math / Pseudocode Tab Switcher** (`.pe-tabs` / `[data-pe-tabs]`) — Underline `.switch` tabs toggling `.views` panels (`[hidden]`) including inline `.pair` equations and `<pre><code>` blocks.
4. **Symbol & Notation Table** (`.pe-symbol-table`) — Booktabs hairline legend with italic `--math` symbols, shapes, and meanings.

## Math Formatting Rules (Offline-Safe)

- Use proper Unicode math symbols (`∑`, `∏`, `∈`, `ℝ`, `≈`, `≤`, `≥`, `×`, `·`, `⊤`, `α`, `β`, `θ`, `λ`, `σ`, `τ`, `ℓ`, `∇`, `𝔼`, `ℒ`, `‖`) with `<sub>` / `<sup>`, `.frac.pe-frac` for fractions, `.paren` for tall parentheses, and `.sigma` for oversized summation operators with `<small>` limits.
- Always lead with physical or geometric intuition before the formal expression.

## CSS (Append After Group 1 Base CSS)

```css
/* Offline Book-Style Math & Interactive Equation Inspector */
.math, .equation { font: 26px/1.6 var(--math); text-align: center; margin: 22px 0; }
.equation, .pair, .views { display: flex; align-items: center; justify-content: center; gap: 12px; flex-wrap: wrap; }
.equation { gap: 7px; margin: 24px 0; }
.equation button {
  --tone: var(--emphasis);
  padding: 2px 8px;
  line-height: 1.6;
  color: var(--tone);
  border-bottom: 1px dashed currentColor;
  transition: background-color .18s;
}
.equation button:not([aria-pressed=true]):not(:hover) { color: var(--body); border-color: var(--tone); }
.equation button[aria-pressed=true], .equation button:hover {
  background: color-mix(in srgb, var(--tone) 9%, transparent);
  border-bottom: 2px solid var(--tone);
  color: var(--tone);
}
.equation button.t-blue { --tone: var(--blue); }
.equation button.t-purple { --tone: var(--purple); }
.equation button.t-teal { --tone: var(--teal); }
.equation button.t-gold { --tone: var(--gold); }
.equation button.t-rose { --tone: var(--rose); }
.equation button.sigma { --tone: var(--purple); position: relative; margin: 0 24px; font-size: 36px; line-height: 1.1; }
.sigma small { font-size: 12px; white-space: nowrap; position: absolute; top: 100%; left: 50%; transform: translate(-50%, 4px); }
.loss button { --tone: var(--gold); }
.loss button:last-child { --tone: var(--rose); }
sup, sub { font-size: .65em; line-height: 0; }
sub + sup { margin-left: -.28em; }
.frac {
  display: inline-flex;
  vertical-align: middle;
  flex-direction: column;
  align-items: stretch;
  line-height: 1.25;
  font-size: .87em;
}
.frac > :first-child { border-bottom: 1px solid; padding: 0 5px 3px; }
.paren { font-size: 52px; vertical-align: middle; font-weight: 300; }

.pe-eq-drawer {
  background: var(--faint);
  padding: 18px 24px;
  min-height: 112px;
  font-size: 15px;
}
.pe-eq-drawer > div { animation: appear .33s var(--ease); }
.pe-eq-drawer b { transition: color .2s; }
.pe-eq-drawer p { margin-top: 6px; }
.pe-eq-drawer code { font-size: 13px; color: var(--muted); }

/* Intuition <-> Formal Math Pair */
.pe-math-pair {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6%;
  align-items: center;
  margin-top: 24px;
}
.pe-math-pair .math { border-left: 1px solid var(--hair); padding-left: 16px; }

/* Tab Switcher (Intuition / Math / Pseudocode) */
.views { min-height: 190px; justify-content: flex-start; margin-top: 16px; }
.views > * { width: 100%; }
.views > :not([hidden]) { animation: appear .33s var(--ease); }
.pair { margin-top: 12px; color: var(--muted); font-size: 14px; }
.pair .math { margin: 0 8px; color: var(--ink); }
pre {
  overflow-x: auto;
  background: var(--faint);
  padding: 20px 24px;
  font: 13px/1.85 var(--mono);
  tab-size: 2;
}

/* Symbol & Notation Table */
table { border-collapse: collapse; width: 100%; font-size: 15px; font-variant-numeric: tabular-nums; }
td, th { text-align: left; padding: 14px 12px; border-bottom: 1px solid var(--hair); font-weight: 400; }
thead th { font-size: 13px; color: var(--muted); border-bottom: 1px solid var(--mid); line-height: 1.45; }
.pe-symbol-table th:first-child { font: italic 19px var(--math); }
.pe-symbol-table thead th:first-child { font: 13px var(--sans); }
.pe-symbol-table td:nth-child(2) { white-space: nowrap; font-family: var(--math); font-size: 17px; }

@container (max-width: 680px) {
  .equation, .math { font-size: 22px; }
}
@container (max-width: 525px) {
  .pe-math-pair { grid-template-columns: 1fr; gap: 24px; }
  .pe-math-pair .math { border: 0; padding: 0; margin: 0; }
  .equation { font-size: 5.1cqw; gap: 1px; }
  .equation button { padding: 2px 4px; }
  .equation button.sigma { font-size: 7cqw; margin: 0 4cqw; }
  .sigma small { font-size: 9px; }
  .pe-eq-drawer { padding: 14px; }
  .pe-eq-drawer p, .views p { font-size: 14px; }
  pre { font-size: 12px; padding: 14px; }
  td, th { font-size: 13px; padding: 11px 4px; }
  thead th { font-size: 11px; }
  .pe-symbol-table td:nth-child(2) { font-size: 15px; }
}
```

## Ready-to-Use HTML Snippets

### 1. Interactive Equation Inspector (`.pe-eq-card`)

```html
<div class="pe-eq-card">
  <div class="specimen" data-pe-eq>
    <div class="head">
      <span>门控融合与训练损失</span>
      <span class="small">选择公式项查看定义</span>
    </div>
    <div class="equation">
      <button type="button" class="t-blue" aria-pressed="false" data-eq-term="out"><i>o</i><sub>t</sub></button>
      <span>=</span>
      <button type="button" class="sigma t-purple" aria-pressed="false" data-eq-term="sum">∑<small>c ∈ {cmp, sel, win}</small></button>
      <button type="button" aria-pressed="true" data-eq-term="gate"><i>g</i><sub>t</sub><sup>c</sup></button>
      <span>·</span>
      <button type="button" class="t-teal" aria-pressed="false" data-eq-term="attn">Attn(<i>q</i><sub>t</sub>, <i>K</i><sub>t</sub><sup>c</sup>, <i>V</i><sub>t</sub><sup>c</sup>)</button>
    </div>
    <div class="equation loss">
      <span>ℒ = ℒ<sub>task</sub> +</span>
      <button type="button" aria-pressed="false" data-eq-term="lambda"><i>λ</i></button>
      <button type="button" aria-pressed="false" data-eq-term="reg"><span class="frac pe-frac"><span>‖<i>g</i><sub>t</sub>‖₁</span><span>√<i>d</i><sub>k</sub></span></span></button>
    </div>
    <div class="pe-eq-drawer" aria-live="polite">
      <div data-eq-detail="out" hidden>
        <div class="line"><b>融合输出</b><code>[H, dᵥ]</code></div>
        <p>每个头都得到一个输出向量，包含三个分支加权后的结果。</p>
      </div>
      <div data-eq-detail="sum" hidden>
        <div class="line"><b>分支求和</b><code>c ∈ {cmp, sel, win}</code></div>
        <p>分别计算压缩、检索和窗口分支的贡献，再沿分支维相加。</p>
      </div>
      <div data-eq-detail="gate">
        <div class="line"><b>门控权重</b><code>[H, 3]</code></div>
        <p>每个注意力头对三路输出分别赋权，单个权重位于 0 到 1 之间。</p>
      </div>
      <div data-eq-detail="attn" hidden>
        <div class="line"><b>分支注意力</b><code>[H, dᵥ]</code></div>
        <p>同一个查询在不同的键值集合上计算注意力，检索分支使用选中页的完整键值。</p>
      </div>
      <div data-eq-detail="lambda" hidden>
        <div class="line"><b>正则化系数</b><code>λ ≥ 0</code></div>
        <p>标量系数越大，训练时对门控幅度的惩罚越强。</p>
      </div>
      <div data-eq-detail="reg" hidden>
        <div class="line"><b>稀疏惩罚</b><code>scalar</code></div>
        <p>对门控权重取 L₁ 范数并按键向量维度的平方根归一化。</p>
      </div>
    </div>
  </div>
</div>
```

### 2. Intuition ↔ Formal Math Pair (`.pe-math-pair`)

```html
<div class="pe-math-pair">
  <p>先计算每个查询头对各页的注意力，再把组内各头分给第 <i>j</i> 页的权重相加，得到这页的总分。</p>
  <div class="math"><i>s</i><sub>j</sub> = ∑<sub>h ∈ G</sub> <i>p</i><sub>h,j</sub></div>
</div>
```

### 3. Intuition / Formal Math / Pseudocode Tab Switcher (`.pe-tabs`)

```html
<div class="pe-tabs">
  <div class="specimen" data-pe-tabs>
    <div class="head">
      <span>一组查询头如何选页？</span>
      <div class="switch" role="tablist">
        <button type="button" role="tab" aria-pressed="true" data-tab="0">直觉</button>
        <button type="button" role="tab" aria-pressed="false" data-tab="1">公式</button>
        <button type="button" role="tab" aria-pressed="false" data-tab="2">伪代码</button>
      </div>
    </div>
    <div class="views">
      <div data-tab-panel="0">
        <p>同一组查询头共享键和值。每个头先给所有页分配注意力，再把同一页在各头上的分数加起来，组内所有头按总分选出相同的 <i>k</i> 页。</p>
        <div class="pair"><span>第 <i>j</i> 页的总分</span><span class="math"><i>s</i><sub>j</sub> = ∑<sub>h ∈ G</sub> <i>p</i><sub>h,j</sub></span></div>
      </div>
      <div data-tab-panel="1" hidden>
        <div class="math"><i>p</i><sub>h</sub> = softmax<span class="paren">(</span><span class="frac pe-frac"><span><i>q</i><sub>h</sub> K̃<sup>⊤</sup></span><span>√<i>d</i><sub>k</sub></span></span><span class="paren">)</span></div>
        <div class="math"><i>I</i><sub>t</sub> = TopK(∑<sub>h ∈ G</sub> <i>p</i><sub>h</sub>, <i>k</i>)</div>
      </div>
      <pre data-tab-panel="2" hidden><code>scores = softmax((q @ k_summary.T) / sqrt(d_k), dim=-1)
group_scores = scores.sum(dim=head_group)
topk_pages = group_scores.topk(k).indices
out = flash_attn_sparse(q, K[topk_pages], V[topk_pages])</code></pre>
    </div>
  </div>
</div>
```

### 4. Symbol &amp; Notation Table (`.pe-symbol-table`)

```html
<table class="pe-symbol-table">
  <thead><tr><th>符号</th><th>形状或类型</th><th>含义</th></tr></thead>
  <tbody>
    <tr><th>B, k</th><td>整数</td><td>每页的词元数、选取的页数</td></tr>
    <tr><th>k̃<sub>j</sub></th><td>[H<sub>kv</sub>, d<sub>k</sub>]</td><td>第 j 页在各 KV 头上的摘要</td></tr>
    <tr><th>g<sub>t</sub></th><td>[H, 3]</td><td>每个查询头的三个门控权重</td></tr>
    <tr><th>G</th><td>头索引集合</td><td>共享同一组键和值的查询头</td></tr>
  </tbody>
</table>
```

## Runtime Hooks (Equation Inspector &amp; Tabs)

Keep `[data-pe-eq]` (`[data-eq-term]` / `[data-eq-detail]`, `.pe-eq-drawer`) and `[data-pe-tabs]` (`[data-tab]` / `[data-tab-panel]`) intact; the unified runtime script in `references/07-assembly-blueprint.md` wires both automatically and re-syncs the active equation title color whenever Agentero changes theme colors.
