# Group 1: Document Shell, Editorial Tokens & Responsive Grid

Always start every paper explainer from this base shell and token sheet. Every other component group (`02`–`06`) builds strictly on these shared tokens (`--paper`, `--ink`, `--body`, `--muted`, `--mid`, `--hair`, `--faint`, `--brand`, `--primary`, `--brand-color`, `--emphasis`, `--wash`) so all explainers share one calm editorial print aesthetic and automatically follow Agentero's active theme color.

## Design System Rules

- **Open paper over boxes**: Content rests directly on `--paper` separated by `1px` hairlines (`--hair` inside sections, `1px solid var(--ink)` between major sections). Avoid bordered cards, pill clutter, and drop shadows.
- **Host-synced primary color**: `--primary` defaults to Agentero's `--brand` blue and is overridden live via the `agentero:theme` postMessage bridge (`references/07-assembly-blueprint.md`) whenever the user changes Agentero's light/dark mode or UI color theme. `--emphasis` auto-clamps OKLCH lightness (`min(l, .53)` in light, `max(l, .76)` in dark) so accent text always stays readable.
- **Container-query split-pane layout**: `<main>` declares `container-type: inline-size` so multi-column components adapt cleanly to Agentero's Dockview split panes (`@container (max-width: 680px)` and `525px`), while viewports `<= 1020px` move the left sticky rail into a downward-expanding topbar dropdown list (`#directory`).

## Base HTML5 Shell

```html
<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>{{PAPER_SHORT_TITLE}} · Paper Explainer · Agentero</title>
  <style>
    /* === 1. BASE TOKENS & SHELL CSS (paste verbatim below) === */
    /* === 2. COMPONENT CSS (paste only used groups from 02–06) === */
  </style>
</head>
<body>
  <svg width="0" height="0" style="position:absolute" aria-hidden="true">
    <defs>
      <symbol id="refresh" viewBox="0 0 24 24"><path d="M4 10a8 8 0 1 1 1 7M4 4v6h6"/></symbol>
      <symbol id="next" viewBox="0 0 24 24"><path d="M4 12h16m-7-7 7 7-7 7"/></symbol>
      <symbol id="close" viewBox="0 0 24 24"><path d="M5 5l14 14M5 19 19 5"/></symbol>
      <symbol id="zoom" viewBox="0 0 24 24"><path d="M4 9V4h5m6 0h5v5m0 6v5h-5M9 20H4v-5"/></symbol>
    </defs>
  </svg>

  <header class="pe-topbar">
    <div class="mast">
      <a href="#sec-overview" class="brand">
        <svg viewBox="0 0 32 30" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true">
          <path d="M1 26 10 4M6 26 14 4M11 26 18 4M16 26 22 4 31 26M21 26l3-11 3 11"/>
        </svg>Agentero
      </a>
      <span class="product">{{PAPER_SHORT_TITLE}}</span>
      <div class="tools">
        <button class="index-btn" aria-expanded="false" aria-controls="directory" id="index-open">
          <svg class="ico" viewBox="0 0 24 24"><path d="M8 6h13M8 12h13M8 18h13M3 6h.5M3 12h.5M3 18h.5"/></svg>目录
        </button>
        <button class="icon" id="theme" title="切换深浅主题" aria-label="切换深浅主题">
          <svg class="ico moon" viewBox="0 0 24 24"><path d="M21 13A9 9 0 1 1 11 3a7 7 0 0 0 10 10Z"/></svg>
          <svg class="ico sun" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 1v3m0 16v3M1 12h3m16 0h3M4 4l2 2m12 12 2 2M4 20l2-2M18 6l2-2"/></svg>
        </button>
      </div>
      <div id="directory" class="dir-panel" role="region" aria-label="目录" hidden>
        <div id="links"></div>
      </div>
    </div>
    <div id="progress" class="pe-progress-bar"></div>
  </header>

  <div class="layout pe-layout">
    <aside class="rail pe-toc">
      <div class="railhead">目录<span>{{SECTION_COUNT}} 节</span></div>
      <nav aria-label="目录">
        <div>
          <a href="#sec-overview"><em>01</em>概览</a>
          <div class="sub">
            <a href="#ex-tldr">核心结论</a>
          </div>
        </div>
        <div><a href="#sec-motivation"><em>02</em>动机与对比</a></div>
        <div><a href="#sec-method"><em>03</em>核心方法</a></div>
        <div><a href="#sec-formulation"><em>04</em>关键公式</a></div>
        <div><a href="#sec-results"><em>05</em>实验与消融</a></div>
        <div><a href="#sec-closing"><em>06</em>评估与引用</a></div>
      </nav>
    </aside>

    <main class="pe-main">
      <!-- Insert <section id="sec-..." class="pe-section"> blocks here -->
    </main>
  </div>

  <footer class="line">
    <span>Agentero &nbsp; / &nbsp; {{PAPER_CITATION_SHORT}}</span>
    <a href="#sec-overview">回到开头 ↑</a>
  </footer>

  <!-- Optional: include <dialog id="lightbox" class="pe-lightbox"> and <div id="tooltip" role="tooltip" hidden> when using Group 6 -->

  <script>
    /* === UNIFIED RUNTIME + HOST THEME BRIDGE (paste from 07-assembly-blueprint.md) === */
  </script>
</body>
</html>
```

## Base Tokens & Editorial Layout CSS (Required)

```css
:root {
  --brand: oklch(0.623 0.214 259.815);
  --primary: var(--brand);
  --ink: #202229;
  --paper: #fcfcfb;
  --body: #43454c;
  --mid: #b1b5bd;
  --muted: #676c76;
  --hair: #dfe0e4;
  --faint: #f3f4f6;
  --teal: #267363;
  --gold: #98631b;
  --rose: #ac394d;
  --blue: #406097;
  --purple: #77569f;
  --sans: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
  --serif: "Iowan Old Style", "Palatino Linotype", "Songti SC", "STSong", "Noto Serif CJK SC", serif;
  --math: "Times New Roman", "Songti SC", serif;
  --mono: "SFMono-Regular", Menlo, Consolas, monospace;
  --ease: cubic-bezier(.19, 1, .32, 1);
  --bar: 62px;
  color-scheme: light;
}
:root[data-theme=dark] {
  --brand: oklch(0.707 0.165 254.624);
  --ink: #f3f3f6;
  --paper: #1a1b1e;
  --body: #d6d7dd;
  --mid: #747883;
  --muted: #a8adb7;
  --hair: #3c3e46;
  --faint: #23252b;
  --teal: #85cab9;
  --gold: #e7b76b;
  --rose: #f08fa0;
  --blue: #9fbbea;
  --purple: #c6a3ec;
  color-scheme: dark;
}
:root, :root[data-theme=dark] {
  --brand-color: var(--primary);
  --emphasis: color-mix(in oklch, var(--primary) 76%, var(--ink));
  --wash: color-mix(in srgb, var(--primary) 9%, var(--paper));
}
@supports (color: oklch(from red l c h)) {
  :root { --emphasis: oklch(from var(--primary) min(l, .53) c h); }
  :root[data-theme=dark] { --emphasis: oklch(from var(--primary) max(l, .76) c h); }
}

* { box-sizing: border-box; }
html { scroll-padding-top: calc(var(--bar) + 24px); scroll-behavior: smooth; }
body {
  margin: 0;
  background: var(--paper);
  color: var(--ink);
  font: 16px/1.85 var(--sans);
  -webkit-font-smoothing: antialiased;
}
a, button { color: inherit; touch-action: manipulation; }
a { text-decoration: none; }
button { appearance: none; background: none; border: none; font: inherit; cursor: pointer; padding: 0; }
button:disabled { opacity: .32; cursor: default; }
button:focus-visible, a:focus-visible, summary:focus-visible, input:focus-visible, [tabindex]:focus-visible {
  outline: 2px solid var(--brand-color);
  outline-offset: 4px;
}
button:not(:disabled):hover, a:hover, summary:hover { color: var(--emphasis); }
svg { display: block; max-width: 100%; overflow: visible; }
code, pre { font-family: var(--mono); font-size: .89em; }

.ico {
  width: 18px;
  height: 18px;
  stroke: currentColor;
  fill: none;
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.icon {
  display: inline-grid;
  place-items: center;
  flex: none;
  width: 34px;
  height: 34px;
  border-radius: 50%;
}
.icon:not(:disabled):hover { background: var(--faint); }

/* Sticky editorial topbar & reading progress */
header {
  position: sticky;
  top: 0;
  background: var(--paper);
  z-index: 10;
  border-bottom: 1px solid var(--hair);
}
#progress {
  position: absolute;
  bottom: -1px;
  width: 100%;
  height: 2px;
  background: var(--brand-color);
  transform-origin: left;
  transform: scaleX(0);
}
.mast, .brand, .tools, .index-btn, nav, .line, .switch, .controls, .pager, .head, .row, .eyebrow {
  display: flex;
  align-items: center;
}
.mast, .head, .line { justify-content: space-between; gap: 16px; }
.mast, .layout { width: min(1180px, 92%); margin: auto; padding: 0; }
.mast { position: relative; height: var(--bar); justify-content: flex-start; }
.brand { gap: 9px; font: 700 22px/1 var(--serif); letter-spacing: -.8px; }
.brand svg { width: 29px; color: var(--brand-color); }
.product {
  border-left: 1px solid var(--hair);
  padding-left: 18px;
  color: var(--body);
  font: 17px var(--serif);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tools { gap: 17px; color: var(--body); margin-left: auto; flex-shrink: 0; }
.index-btn { gap: 7px; font-size: 13px; }
.tools::before { order: 1; content: ""; width: 1px; height: 15px; background: var(--hair); }
#theme { order: 2; margin: 0 -7px; }
#index-open { display: none; }
#index-open[aria-expanded=true] { color: var(--emphasis); }
[data-theme=dark] .moon, [data-theme=light] .sun { display: none; }
.dir-panel {
  position: absolute;
  top: calc(100% + 1px);
  right: 0;
  width: min(320px, 100%);
  max-height: min(60dvh, calc(100dvh - var(--bar) - 24px));
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  background: var(--paper);
  border: 1px solid var(--hair);
  border-top: 0;
  padding: 12px 20px 16px;
  box-shadow: 0 14px 32px -12px rgba(21, 21, 17, .16);
  z-index: 20;
  animation: drop .22s var(--ease);
}
:root[data-theme=dark] .dir-panel { box-shadow: 0 18px 36px -10px rgba(0, 0, 0, .48); }

/* Two-column editorial layout + container queries */
.layout {
  display: grid;
  grid-template-columns: 206px minmax(0, 880px);
  justify-content: space-between;
  gap: 5%;
}
main { margin: 0; width: 100%; min-width: 0; container-type: inline-size; }

/* Sticky left rail TOC */
.rail {
  position: sticky;
  top: calc(var(--bar) + 36px);
  height: fit-content;
  max-height: calc(100vh - var(--bar) - 60px);
  overflow: auto;
  scrollbar-width: thin;
}
.railhead {
  display: flex;
  justify-content: space-between;
  align-items: center;
  width: 100%;
  font-size: 13px;
  color: var(--muted);
  padding-bottom: 13px;
  border-bottom: 1px solid var(--hair);
  margin-bottom: 14px;
  font-weight: 600;
}
.railhead span { font: 12px var(--mono); }
nav, #links { display: block; font-size: 15px; color: var(--body); height: auto; }
nav a, #links a { position: relative; height: auto; display: flex; align-items: center; gap: 14px; padding: 7px 0; white-space: nowrap; }
nav a[aria-current], #links a[aria-current] { color: var(--ink); font-weight: 600; }
nav a[aria-current] em, nav a[aria-current]:hover, .sub a[aria-current], #links a[aria-current] em, #links a[aria-current]:hover { color: var(--emphasis); }
em { font: 13px var(--mono); color: var(--muted); }
.sub { margin: 3px 0 12px 7px; border-left: 1px solid var(--hair); padding-left: 23px; }
nav > div:not(.current) .sub { display: none; }
.sub a { font-size: 13px; color: var(--muted); padding: 4px 0; line-height: 1.65; white-space: normal; }
.sub a[aria-current]:before {
  content: "";
  width: 2px;
  position: absolute;
  left: -24px;
  top: 5px;
  bottom: 5px;
  background: var(--brand-color);
}

/* Section rhythm & editorial typography */
section, #sec-overview { position: relative; padding: 42px 0 58px; border: 0; }
section + section { border-top: 1px solid var(--ink); }
section { scroll-margin-top: -24px; }
article + article { margin-top: 54px; }
h1, h2, h3, p, figure, pre { margin: 0; }
h1, h2 { font-family: var(--serif); text-wrap: balance; }
h2 {
  font-size: clamp(29px, 4.1vw, 38px);
  line-height: 1.4;
  letter-spacing: -.025em;
  margin: 0 0 36px;
  font-weight: 900;
}
h2 i {
  color: var(--emphasis);
  font: italic 25px/1 var(--serif);
  letter-spacing: -.04em;
  margin-right: 18px;
  display: inline-block;
}
h3 { font-size: 18px; line-height: 1.6; margin: 36px 0 12px; }
p { color: var(--body); }
section > p { max-width: 44em; font-size: 17px; line-height: 1.95; }
section > p + p { margin-top: 14px; }
.head { flex-wrap: wrap; row-gap: 10px; font-weight: 600; font-size: 15px; }
.fig { font: italic 17px/1.3 var(--serif); color: var(--emphasis); margin-right: 13px; white-space: nowrap; }
figcaption, .note, .small { font-size: 13px; color: var(--muted); line-height: 1.8; }
figcaption { margin-top: 13px; }
.label {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  color: var(--body);
  font-size: 14px;
  font-weight: 600;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--hair);
  margin-bottom: 22px;
}
.label em { color: var(--emphasis); margin-right: 14px; font-size: 12px; }
.label code { font-size: 12px; color: var(--muted); font-weight: 400; }

/* Shared underline switch (used by Groups 3 & 4) */
.switch { gap: 20px; font-size: 14px; font-weight: 400; color: var(--muted); position: relative; }
.switch button { padding: 7px 0; position: relative; white-space: nowrap; }
.switch button[aria-pressed=true] { font-weight: 600; color: var(--ink); }
.switch button:after {
  content: "";
  position: absolute;
  bottom: 0;
  left: 0;
  right: 0;
  height: 2px;
  background: var(--brand-color);
  transform: scaleX(0);
  transition: transform .32s var(--ease);
}
.switch button[aria-pressed=true]:after { transform: scaleX(1); }

@keyframes appear { from { opacity: 0; transform: translateY(5px); } to { opacity: 1; transform: none; } }
@keyframes drop { from { opacity: 0; transform: translateY(-6px); } to { opacity: 1; transform: none; } }

/* Footer & native modal dialogs (Lightbox) */
footer {
  border-top: 1px solid var(--hair);
  width: min(1180px, 92%);
  margin: auto;
  padding: 26px 0 40px;
  font-size: 13px;
  color: var(--muted);
}
dialog {
  background: var(--paper);
  color: var(--ink);
  max-height: 90dvh;
  padding: 26px 32px 32px;
  width: min(92vw, 480px);
  border: 0;
  overscroll-behavior: contain;
}
dialog[open] { animation: appear .3s var(--ease); }
dialog::backdrop { background: #15151199; }
body:has(dialog[open]) { overflow: hidden; }
dialog .head { font-size: 19px; margin-bottom: 16px; }
dialog p { margin-top: 12px; font-size: 15px; }
#links { margin: 0; }

/* Collapse left rail into downward dropdown below 1020px */
@media (max-width: 1020px) {
  .layout { display: block; width: min(92%, 860px); }
  .rail { display: none; }
  #index-open { display: flex; }
  .mast { max-width: 860px; }
}
@media (max-width: 720px) {
  :root { --bar: 54px; }
  .product, .tools:before { display: none; }
  .brand { font-size: 19px; gap: 6px; }
  .brand svg { width: 24px; }
  .mast, .tools { gap: 12px; }
  .mast, .layout, footer { width: calc(100% - 36px); }
  dialog { padding: 16px; }
}
@container (max-width: 525px) {
  section, #sec-overview { padding: 28px 0 42px; }
  article + article { margin-top: 42px; }
  .label { font-size: 13px; flex-wrap: wrap; gap: 3px; margin-bottom: 17px; }
  .label code { font-size: 11px; }
  .label em { margin-right: 8px; }
  .head { gap: 8px; font-size: 14px; }
  .fig { font-size: 15px; margin-right: 9px; }
  .switch { gap: 14px; font-size: 13px; }
  .line { flex-wrap: wrap; gap: 4px; }
}
@media (prefers-reduced-motion: reduce) {
  html { scroll-behavior: auto; }
  *, *::before, *::after { animation: none !important; transition: none !important; }
}
@media print {
  :root, :root[data-theme=dark] {
    --paper: white;
    --ink: black;
    --body: #222;
    --muted: #555;
    --faint: #eee;
    --hair: #ccc;
    --emphasis: #9c310e;
    --brand-color: #b9380c;
    --mid: #989890;
    --wash: #f6e8dc;
    color-scheme: light;
  }
  header, .rail, footer, .replay, .pager, #enlarge, #copy, dialog { display: none !important; }
  .layout { display: block; width: 100%; }
  main { max-width: none !important; }
  article, figure, table { break-inside: avoid; }
  * { animation: none !important; print-color-adjust: exact; }
  h2 { break-after: avoid; }
}
```

## Base Shell Runtime Contract

Theme syncing (both Agentero host `agentero:theme` messages and the local `#theme` toggle button), reading progress (`#progress`), scroll-spy TOC (`nav a` + `.current` sub-sections), and the downward-expanding `#directory` dropdown list are wired by the unified sandbox-safe runtime script in `references/07-assembly-blueprint.md`.
