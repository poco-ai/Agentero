---
name: paper-html-explainer
version: 3
description: >-
  Create a concise, vivid, style-consistent standalone HTML explainer for a
  research paper in Agentero. Use when turning a paper into an interactive
  visual walkthrough (.html) with unified editorial typography, host-synced
  theme colors, diagrams, equation breakdowns, figures, and result charts that
  render offline in Agentero's sandboxed HTML preview.
---

# Paper HTML Explainer

Build a **single-file, offline-ready, style-consistent HTML explainer** in a crisp editorial print / Distill-inspired visual language so a researcher grasps a paper's core problem, mechanism, math, and empirical proof in minutes—without boxed-card clutter, walls of prose, or inconsistent ad-hoc styling.

## Agentero Runtime & Delivery Contract

Agentero previews vault `.html` files inside a sandboxed `agentero-html://` frame (`sandbox="allow-scripts"`, opaque origin, strict CSP). Every generated file **must** obey these rules:

1. **Output location**: Write to `{paper}/explainer.html` (or `{paper}/<slug>-explainer.html` if requested). Placing the file at the paper folder root ensures:
   - It shows as a child row of that paper in Agentero's file tree.
   - Relative paths to figures inside the paper folder (`images/figures/...`, `images/tables/...`, `source/figures/...`, `assets/...`) stay inside the preview directory jail.
   - Never use `../` asset links—Agentero's HTML preview rejects parent-directory traversal (`400 Bad Request`).
2. **100% Offline & CSP-safe**:
   - **No external `<script src="...">`** (CDNs like MathJax, KaTeX, Chart.js, Mermaid, Tailwind are blocked by `script-src 'unsafe-inline'`). All JS must be small, self-contained inline `<script>`.
   - **No remote `<img src="https://...">`** (`img-src` allows only local relative paths, `data:`, and `blob:`).
   - **No `fetch()` / `XMLHttpRequest`** (`connect-src 'none'`).
   - **No unguarded `localStorage` / `sessionStorage`** (throws `SecurityError` in an opaque-origin sandbox). Keep interactive state in memory or DOM attributes.
   - **No `<base>`, `<iframe>`, `<object>`, or external font dependencies required for layout**; use the system + CJK editorial font stack (`--sans`, `--serif`, `--math`, `--mono`) in `references/01-shell-and-tokens.md`.
3. **Host theme sync (`agentero:theme`)**:
   - Agentero's `LocalHtmlViewer` posts `{ type: 'agentero:theme', theme: 'light' | 'dark', uiTheme, vars }` to the sandboxed iframe on load, on software theme/preset switches, and in response to `{ type: 'agentero:theme-request' }`.
   - Always include the theme bridge from `references/07-assembly-blueprint.md` so `data-theme`, `--brand`, and `--primary` (and derived `--brand-color`, `--emphasis`, `--wash`) automatically follow Agentero's appearance settings while degrading cleanly to `prefers-color-scheme` when opened standalone.
4. **Paper reading order** (follow `AGENTS.md`):
   1. `{paper}/source/**/*.{tex,ltx}` (preferred for structure, equations, figure paths, tables)
   2. `{paper}/PAPER.md`
   3. Parse with `agentero` CLI if neither exists
   4. Local PDF under `{paper}/` as last resort
   - If appendix or supplement PDFs exist under `{paper}/attachments/`, inspect them via `agentero search "<query>" --in "<paper>/attachments/<file>.pdf"` and `agentero read "<paper>/attachments/<file>.pdf" --page <n>` before concluding a detail is absent.
   - Read `{paper}/NOTES.md` if present for user focus/context, but never overwrite `NOTES.md` and never treat it as a substitute for the source paper.
5. **Original paper figures**:
   - Prefer PNG crops returned by `paper regions` (`images/figures/...`, `images/tables/...`, `images/algorithms/...`, `images/formulas/...`), relative to `{paper}/`. Never prefix `papers/<id>/`.
   - When layout slices are unavailable, fall back to raster/SVG files in `source/figures/` or `assets/`, or render via `agentero paper render <paper> --page <n> [--box x,y,w,h] --output <paper>/assets/<name>.png`.
6. **Factual fidelity**:
   - Never fabricate metrics, ablations, hyperparameters, author names, or citations.
   - If a detail is absent from the paper, state `"Not specified in paper"` (or `"原文未明确说明"`).
   - Cite exact sections, figures, tables, or equations confirmed in the paper (e.g., `Section 3.2`, `Figure 2`, `Table 1`, `Eq. (4)`).

## Editorial & Visual Design Standard

Follow the unified editorial aesthetic defined in `references/01`–`07`:

- **Open paper, hairline hierarchy**: Set content directly on `--paper` separated by `1px` hairlines (`--hair` inside sections, `1px solid var(--ink)` between top-level sections). Do **not** wrap every block in bordered drop-shadow cards or rounded pill badges.
- **Typographic contrast**: Pair heavy editorial serif display headings (`--serif`, `h1`/`h2` with italic serif section indices `h2 i`) with clean sans-serif body prose (`--sans`), book-style math (`--math`), and tabular mono metadata (`--mono`).
- **Host-driven accent + restrained semantics**: Derive all primary highlights (`--brand-color`, contrast-clamped `--emphasis`, and `--wash`) from `--primary` (synced from Agentero). Reserve `--teal`, `--gold`, `--rose`, `--blue`, `--purple` for callouts, equation terms, and deltas. Never use neon gradients or emoji clutter in headings.
- **Container-query responsiveness**: Keep `container-type: inline-size` on `<main>` so every component adapts seamlessly inside Agentero split panes (`@container (max-width: 680px)` / `525px`), and collapse the left rail into a downward-expanding topbar dropdown list below `1020px`.
- **High-level before details**: Open with Hero (`.pe-hero`) + optional interactive visual hook + TL;DR (`.pe-tldr`) + 3-column *Problem / Idea / Result* (`.pe-triad`) + typographic KPI strip (`.pe-kpi-grid`). Keep paragraphs to 2–3 sentences; spend visual space on the paper's genuine contribution and tuck heavy details into `<details class="pe-details">`.
- **Adaptive structure & language**: Include only sections that fit the paper. Match the user's language (Chinese or English), keeping standard technical terms, model names, and acronyms in original English form.

## Workflow

1. **Extract ground truth**: Read the paper using the `AGENTS.md` reading order. Gather metadata, bottleneck, mechanism steps, 1–3 pivotal equations, 1–3 key figures, main benchmark & ablation numbers, and explicit limitations.
2. **Plan the narrative beats** (typically 5–7 concise `<section>` blocks):
   1. *Overview* — `.pe-hero`, optional interactive schematic, `.pe-tldr`, `.pe-triad`, `.pe-kpi-grid`.
   2. *Motivation & Contrast* — `.margin.pe-callout` notes and `.compare.pe-compare` prior-vs-proposed split.
   3. *Method & Diagrams* — `.pe-pipeline`, interactive `.pe-stepper` walkthrough, and `.pe-svg-card` architecture diagram.
   4. *Key Formulation* — interactive `.pe-eq-card` term breakdown, `.pe-math-pair`, `.pe-tabs` switcher, and `.pe-symbol-table`.
   5. *Experiments* — booktabs `.pe-table`, `.bars.pe-bars` ablation chart, `svg.plot` scaling curve, and `.pe-evidence` attribution.
   6. *Figures & Deep Dive* — `.pe-figure-card` + `<dialog class="pe-lightbox">`, `.term.pe-term` glossary tooltips, and `.pe-details` drawers.
   7. *Critique & Closing* — `.pe-critique-grid`, `.pe-bib-card` BibTeX copy, and FAQ `.pe-details`.
3. **Load only the component references you need** from the catalog below. Reuse their exact tokens, classes, and JS hooks without inventing conflicting styles.
4. **Assemble `{paper}/explainer.html`**: Follow `references/07-assembly-blueprint.md` to combine the base shell, selected component CSS/HTML, SVG icon sprite, and unified inline script (with host theme sync).
5. **Verify before finishing**:
   - Confirm zero `<script src>`, remote `<img src="http">`, `fetch(`, `../` asset paths, or unguarded `localStorage`.
   - Confirm every referenced local image exists under `{paper}/` and every `<nav>` anchor matches a real `id`.
   - Confirm every number, table cell, and equation matches the paper source, and re-read opening/closing tags (`<!doctype html>` … `</html>`).
   - Report the saved vault-relative path (`{paper}/explainer.html`) and a brief outline of sections included.

## Component Reference Catalog

| File | Component Group | Ready-to-Use Components |
| --- | --- | --- |
| `references/01-shell-and-tokens.md` | **Shell & Design System** (Required) | Editorial Light/Dark + OKLCH `--primary` tokens, SVG symbol sprite, sticky `.pe-topbar` + `#progress` bar, sticky `.rail.pe-toc` + downward dropdown `#directory` list, `container-type: inline-size` grid, print & reduced-motion rules |
| `references/02-hero-and-overview.md` | **Hero & High-Level Framing** | `.pe-hero` (eyebrow/serif H1/lead/meta + jumps), `.pe-tldr` left-rule summary, `.pe-triad` 3-column Problem/Idea/Result with `.mini` slot, `.pe-kpi-grid` serif stat bar, `.margin.pe-callout` semantic notes |
| `references/03-method-and-diagrams.md` | **Method & Visual Diagrams** | `.compare.pe-compare` hairline comparison (+ `.sample` strip), `.pe-pipeline` arrowed stage row, `.pe-stepper` interactive walkthrough (`.pager` + underline `.switch` + `svg.schema` + `.slides`), `.pe-svg-card` interactive/animated SVG figure (+ `.controls` range slider) |
| `references/04-equations-and-code.md` | **Equations & Algorithms** | `.pe-eq-card` interactive color-coded equation inspector (`.equation`, `.sigma`, `.frac.pe-frac`, `.paren`, `#definition`), `.pe-math-pair` intuition↔formula split, `.pe-tabs` Intuition/Math/Pseudocode switcher, `.pe-symbol-table` notation table |
| `references/05-results-and-charts.md` | **Experiments & Data Visuals** | Booktabs `.pe-table` (`.best` wash row, `<u>` second-best, `<small>` deltas), `.bars.pe-bars` animated horizontal bars + `.ticks`, `.pe-chart-card` + `svg.plot` scaling curve, `.pe-evidence` claim-to-evidence attribution |
| `references/06-figures-and-deep-dive.md` | **Figures, Deep Dive & Closing** | `.pe-figure-card` + native `<dialog class="pe-lightbox">` zoom modal + numbered `.notes`, `.term.pe-term` floating `#tooltip`, `.pe-details` hairline accordion, `.pe-critique-grid` split, `.pe-bib-card` sandbox-safe BibTeX copy |
| `references/07-assembly-blueprint.md` | **End-to-End Assembly** | Complete slot map, Agentero `agentero:theme` host bridge + unified inline runtime script (`reveal`/`ink`/widgets), and pre-delivery checklist |
