# Group 7: End-to-End Assembly Blueprint & Unified Runtime

Use this blueprint to assemble a single, valid, offline-ready `{paper}/explainer.html` from Groups 1–6, complete with Agentero host theme synchronization.

## Assembly Order

1. Start from the **Group 1 HTML5 shell** (including the inline SVG `<symbol>` sprite and topbar dropdown `#directory`) and paste **Group 1 Base CSS** verbatim inside `<style>`.
2. Append **only** the CSS sections from Groups `02`–`06` whose components you actually use in `<main>` (deduplicating the shared base `table` / `td, th` rule if both Group 4 and Group 5 are included).
3. Compose `<main class="pe-main">` with 4–7 concise `<section id="sec-..." class="pe-section">` blocks and sync `<nav>` links to match every section (and optional `<article>` sub-anchor) `id`.
4. Include the **Unified Runtime Script** below once before `</body>` (it safely no-ops for any unused widget types and automatically syncs theme mode &amp; primary color from Agentero's `LocalHtmlViewer`).

## Unified Runtime Script (Paste Once Before `</body>`)

```html
<script>
(function () {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const root = document.documentElement;
  const mediaDark = matchMedia("(prefers-color-scheme: dark)");
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");

  // 1. Theme init + local toggle + Agentero host theme bridge (in-memory only)
  function syncActiveEqColor() {
    $$("[data-pe-eq]").forEach((box) => {
      const active = $(".equation button[aria-pressed='true']", box);
      const title = $(".pe-eq-drawer > div:not([hidden]) b", box);
      if (active && title) title.style.color = getComputedStyle(active).color;
    });
  }

  let hostSynced = false;
  root.dataset.theme = mediaDark.matches ? "dark" : "light";
  mediaDark.addEventListener("change", (e) => {
    if (!hostSynced) {
      root.dataset.theme = e.matches ? "dark" : "light";
      syncActiveEqColor();
    }
  });

  const themeBtn = $("#theme");
  if (themeBtn) {
    themeBtn.addEventListener("click", () => {
      root.dataset.theme = root.dataset.theme === "light" ? "dark" : "light";
      syncActiveEqColor();
    });
  }

  window.addEventListener("message", (e) => {
    if (e.source !== window.parent || !e.data || e.data.type !== "agentero:theme") return;
    hostSynced = true;
    if (e.data.theme === "dark" || e.data.theme === "light") {
      root.dataset.theme = e.data.theme;
    }
    const vars = e.data.vars;
    if (vars && typeof vars === "object") {
      if (typeof vars["--brand"] === "string" && vars["--brand"]) {
        root.style.setProperty("--brand", vars["--brand"]);
      }
      if (typeof vars["--primary"] === "string" && vars["--primary"]) {
        root.style.setProperty("--primary", vars["--primary"]);
      }
    }
    syncActiveEqColor();
  });
  if (window.parent !== window) {
    window.parent.postMessage({ type: "agentero:theme-request" }, "*");
  }

  // 2. Downward directory dropdown & native <dialog> wiring (Lightbox)
  const nav = $("nav");
  const linksHost = $("#links");
  const dirPanel = $("#directory");
  const indexOpen = $("#index-open");
  function scrollActiveDirLink() {
    if (!dirPanel || dirPanel.hidden || !linksHost) return;
    const activeInDir = $(".sub a[aria-current]", linksHost) || $("a[aria-current]", linksHost);
    if (!activeInDir) return;
    const pr = dirPanel.getBoundingClientRect();
    const ar = activeInDir.getBoundingClientRect();
    if (ar.top < pr.top + 8) {
      dirPanel.scrollTop -= pr.top + 12 - ar.top;
    } else if (ar.bottom > pr.bottom - 8) {
      dirPanel.scrollTop += ar.bottom - pr.bottom + 12;
    }
  }
  function closeDir(restoreFocus) {
    if (!dirPanel || dirPanel.hidden) return;
    dirPanel.hidden = true;
    if (indexOpen) {
      indexOpen.setAttribute("aria-expanded", "false");
      if (restoreFocus) indexOpen.focus();
    }
  }
  if (nav && linksHost) {
    linksHost.innerHTML = nav.innerHTML;
    $$("a", linksHost).forEach((a) => {
      a.addEventListener("click", () => closeDir(false));
    });
  }
  function openDir() {
    if (!dirPanel) return;
    dirPanel.hidden = false;
    if (indexOpen) indexOpen.setAttribute("aria-expanded", "true");
    scrollActiveDirLink();
  }
  if (indexOpen && dirPanel) {
    indexOpen.addEventListener("click", (e) => {
      e.stopPropagation();
      if (dirPanel.hidden) openDir();
      else closeDir(false);
    });
    document.addEventListener("click", (e) => {
      if (!dirPanel.hidden && !dirPanel.contains(e.target) && !indexOpen.contains(e.target)) {
        closeDir(false);
      }
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !dirPanel.hidden) closeDir(true);
    });
    addEventListener("resize", () => {
      if (innerWidth > 1020) closeDir(false);
    });
  }
  $$("dialog").forEach((d) => {
    const closeBtn = $(".dismiss", d);
    if (closeBtn) closeBtn.addEventListener("click", () => d.close());
    d.addEventListener("click", (e) => {
      const r = d.getBoundingClientRect();
      if (
        e.target === d &&
        (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)
      ) {
        d.close();
      }
    });
  });

  // 3. Reading progress bar & scroll-spy TOC
  const progress = $("#progress");
  const sections = $$("main > section[id]");
  const articles = $$("main article[id]");
  let activeSec = null;
  let activeArt = null;
  function track() {
    if (progress) {
      const maxScroll = Math.max(1, root.scrollHeight - innerHeight);
      progress.style.transform = "scaleX(" + Math.min(1, Math.max(0, scrollY / maxScroll)) + ")";
    }
    if (!sections.length) return;
    const marker = Math.min(190, innerHeight * 0.3);
    const atEnd = scrollY + innerHeight >= root.scrollHeight - 3;
    const s = sections.filter((el) => el.getBoundingClientRect().top < marker).pop() || sections[0];
    const secArts = $$("article[id]", s);
    const a = atEnd
      ? articles[articles.length - 1] || null
      : secArts.filter((el) => el.getBoundingClientRect().top < marker).pop() || secArts[0] || null;
    if (activeSec === s && activeArt === a) return;
    activeSec = s;
    activeArt = a;
    $$("nav a, #links a").forEach((link) => {
      const hash = link.hash.slice(1);
      const on = hash === s.id || (a && hash === a.id);
      if (on) link.setAttribute("aria-current", "location");
      else link.removeAttribute("aria-current");
      if (nav && link.parentElement && link.parentElement.parentElement === nav) {
        link.parentElement.classList.toggle("current", on);
      }
    });
    scrollActiveDirLink();
  }
  addEventListener("scroll", track, { passive: true });
  addEventListener("resize", track);
  track();

  // 4. Scroll-reveal & stroke-ink animation helpers (Groups 3 & 5)
  const ease = "cubic-bezier(.18, .86, .22, 1)";
  function motion(el, frames, duration, delay) {
    if (reduced.matches || !el.animate) return;
    el.getAnimations().forEach((a) => a.cancel());
    el.animate(frames, { duration: duration || 700, delay: delay || 0, easing: ease, fill: "backwards" });
  }
  function playReveal(container) {
    $$("[data-pe-ink]", container).forEach((path, idx) => {
      const delay = Number(path.getAttribute("data-pe-ink")) || idx * 80;
      path.setAttribute("pathLength", "1");
      motion(
        path,
        [
          { strokeDasharray: "1", strokeDashoffset: 1 },
          { strokeDasharray: "1", strokeDashoffset: 0 },
        ],
        850,
        delay,
      );
    });
    $$(".bars b", container).forEach((bar, idx) => {
      motion(bar, [{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }], 800, idx * 105);
    });
  }
  $$("[data-pe-reveal]").forEach((el) => {
    const replay = $(".replay", el);
    if (replay) replay.addEventListener("click", () => playReveal(el));
    if ("IntersectionObserver" in window) {
      const ob = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            playReveal(el);
            ob.disconnect();
          }
        },
        { threshold: 0.18 },
      );
      ob.observe(el);
    }
  });

  // 5. Steppers (Group 3)
  $$("[data-pe-stepper]").forEach((stepper) => {
    const tabs = $$("[data-step]", stepper);
    const panels = $$("[data-step-panel]", stepper);
    const prev = $("[data-step-prev]", stepper);
    const next = $("[data-step-next]", stepper);
    const counter = $("[data-step-counter]", stepper);
    if (!panels.length) return;
    let idx = 0;
    function show(n) {
      idx = Math.max(0, Math.min(panels.length - 1, n));
      tabs.forEach((b, i) => b.setAttribute("aria-pressed", String(i === idx)));
      panels.forEach((p, i) => { p.hidden = i !== idx; });
      if (prev) prev.disabled = idx === 0;
      if (next) next.disabled = idx === panels.length - 1;
      if (counter) counter.textContent = idx + 1 + " / " + panels.length;
    }
    tabs.forEach((b) => b.addEventListener("click", () => show(Number(b.getAttribute("data-step")))));
    if (prev) prev.addEventListener("click", () => show(idx - 1));
    if (next) next.addEventListener("click", () => show(idx + 1));
    show(0);
  });

  // 6. Equation Inspectors (Group 4)
  $$("[data-pe-eq]").forEach((card) => {
    const terms = $$("[data-eq-term]", card);
    const details = $$("[data-eq-detail]", card);
    function select(btn) {
      const key = btn.getAttribute("data-eq-term");
      terms.forEach((t) => t.setAttribute("aria-pressed", String(t === btn)));
      details.forEach((d) => {
        const on = d.getAttribute("data-eq-detail") === key;
        d.hidden = !on;
        if (on) {
          const title = $("b", d);
          if (title) title.style.color = getComputedStyle(btn).color;
        }
      });
    }
    terms.forEach((btn) => btn.addEventListener("click", () => select(btn)));
    const initial = terms.find((t) => t.getAttribute("aria-pressed") === "true") || terms[0];
    if (initial) select(initial);
  });

  // 7. Tab Switchers (Group 4)
  $$("[data-pe-tabs]").forEach((group) => {
    const btns = $$("[data-tab]", group);
    const panels = $$("[data-tab-panel]", group);
    btns.forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.getAttribute("data-tab");
        btns.forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
        panels.forEach((p) => { p.hidden = p.getAttribute("data-tab-panel") !== key; });
      });
    });
  });

  // 8. Figure Lightbox (<dialog>, supports both <img> and inline <svg>, Group 6)
  const lightbox = $("#lightbox");
  if (lightbox) {
    const lbTitle = $("#lightbox-title", lightbox);
    const lbArea = $(".zoom-area", lightbox);
    const lbNotes = $(".notes", lightbox);
    function openFigure(trigger) {
      const fig = trigger.closest("[data-pe-figure]") || trigger.closest("figure");
      const media = $("img, svg", trigger);
      if (!media || !lbArea) return;
      lbArea.replaceChildren();
      const clone = media.cloneNode(true);
      clone.removeAttribute("id");
      lbArea.append(clone);
      if (lbTitle) {
        lbTitle.textContent = trigger.getAttribute("data-caption") || media.getAttribute("alt") || media.getAttribute("aria-label") || "";
      }
      if (lbNotes) {
        const srcNotes = fig ? $(".notes", fig) : null;
        lbNotes.innerHTML = srcNotes ? srcNotes.innerHTML : "";
        lbNotes.hidden = !srcNotes;
      }
      lightbox.showModal();
    }
    $$("[data-pe-zoom]").forEach((trigger) => {
      trigger.addEventListener("click", () => openFigure(trigger));
      const fig = trigger.closest("[data-pe-figure]") || trigger.closest("figure");
      const btn = fig ? $("[data-pe-zoom-btn]", fig) : null;
      if (btn) btn.addEventListener("click", () => openFigure(trigger));
    });
  }

  // 9. Floating Glossary Tooltip (Group 6)
  const tip = $("#tooltip");
  if (tip) {
    const terms = $$(".pe-term[data-tip]");
    function hideTip() {
      tip.hidden = true;
      terms.forEach((b) => b.setAttribute("aria-expanded", "false"));
    }
    terms.forEach((b) => {
      function show() {
        hideTip();
        b.setAttribute("aria-expanded", "true");
        tip.hidden = false;
        tip.textContent = b.getAttribute("data-tip") || "";
        const r = b.getBoundingClientRect();
        tip.style.left = Math.max(8, Math.min(innerWidth - tip.offsetWidth - 8, r.left + r.width / 2 - tip.offsetWidth / 2)) + "px";
        tip.style.top = (r.top > tip.offsetHeight + 14 ? r.top - tip.offsetHeight - 8 : r.bottom + 8) + "px";
      }
      b.addEventListener("mouseenter", show);
      b.addEventListener("focus", show);
      b.addEventListener("click", show);
      b.addEventListener("mouseleave", hideTip);
      b.addEventListener("blur", hideTip);
      b.setAttribute("aria-describedby", "tooltip");
    });
    addEventListener("scroll", () => { if (!tip.hidden) hideTip(); }, { passive: true });
    addEventListener("keydown", (e) => { if (e.key === "Escape") hideTip(); });
  }

  // 10. Sandbox-safe Copy (Group 6)
  $$("[data-pe-copy]").forEach((btn) => {
    let timer;
    const orig = btn.textContent;
    btn.addEventListener("click", async () => {
      const sel = btn.getAttribute("data-pe-copy");
      const target = sel ? $(sel) : $("#bib");
      if (!target) return;
      let copied = false;
      try {
        await navigator.clipboard.writeText(target.textContent || "");
        copied = true;
      } catch (_) {
        const range = document.createRange();
        const selObj = getSelection();
        if (selObj) {
          range.selectNodeContents(target);
          selObj.removeAllRanges();
          selObj.addRange(range);
          try { copied = document.execCommand("copy"); } catch (_) {}
          if (copied) selObj.removeAllRanges();
        }
      }
      btn.textContent = copied ? "已复制" : "已选中，请手动复制";
      clearTimeout(timer);
      timer = setTimeout(() => { btn.textContent = orig; }, 2100);
    });
  });
})();
</script>
```

## Minimal Complete Section Map

```html
<main class="pe-main">
  <section id="sec-overview" class="pe-section">
    <!-- Group 2: .pe-hero + optional interactive .pe-svg-card + .pe-tldr + .pe-triad + .pe-kpi-grid -->
  </section>

  <section id="sec-motivation" class="pe-section">
    <h2><i>02</i>动机与对比</h2>
    <!-- Group 2: .margin.pe-callout + Group 3: .compare.pe-compare -->
  </section>

  <section id="sec-method" class="pe-section">
    <h2><i>03</i>核心方法</h2>
    <!-- Group 3: .pe-pipeline + .pe-stepper + .pe-svg-card -->
  </section>

  <section id="sec-formulation" class="pe-section">
    <h2><i>04</i>关键公式</h2>
    <!-- Group 4: .pe-eq-card + .pe-math-pair + .pe-tabs + .pe-symbol-table -->
  </section>

  <section id="sec-results" class="pe-section">
    <h2><i>05</i>实验与消融</h2>
    <!-- Group 5: .pe-table-wrap + .bars.pe-bars + .pe-chart-card + .pe-evidence -->
  </section>

  <section id="sec-closing" class="pe-section">
    <h2><i>06</i>原图、评估与引用</h2>
    <!-- Group 6: .pe-figure-card + .pe-term + .pe-details + .pe-critique-grid + .pe-bib-card -->
  </section>
</main>
```

## Pre-Delivery Checklist

- [ ] File saved inside `{paper}/explainer.html` (never outside the paper folder when referencing paper figures).
- [ ] Zero `<script src=`, zero remote `<img src="http`, zero `fetch(`, zero `localStorage`, zero `../` asset paths.
- [ ] Includes the `agentero:theme` / `agentero:theme-request` bridge so light/dark mode and `--primary` follow Agentero's active UI theme automatically.
- [ ] Every `<nav>` link matches a real `id` on `<section>` or `<article>`, and `<main>` keeps `container-type: inline-size`.
- [ ] Every referenced local image exists under `{paper}/` (PDF figures converted to `.jpg` via `pdftoppm`).
- [ ] Every number, table cell, and equation verified against the paper source; unstated details marked explicitly.
