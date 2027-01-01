# Design Details

Visual craft across layout, surfaces, browser chrome, media, spacing, and platform presentation.

## Agentero

Apply these rules to the affected surfaces in Build, Polish and Review. The examples in the remaining sections are optional.

| Rule | Implementation | Check in the running app |
| --- | --- | --- |
| Theme colors | Use `--primary` for interaction. Keep the default charcoal in light mode and light neutral in dark mode. Modern Minimal uses blue. Derive `--selected-tint-bg` from the active primary and mix `--selected-tint-ink` in OKLab to avoid a purple shift. Reserve `--brand` and status colors for their own roles. Use `--default-primary` for the built-in preview. | Switch Default → Modern Minimal → Default in light and dark mode. Check the preview, primary action, selected text and focus ring. |
| Workspace surfaces | Use `--hairline` for pane boundaries and `--tab-strip-bg` for the recessed tab strip. Keep the active tab on the canvas color. Show short dividers between inactive tabs and hide them next to the active or hovered tab. Use the existing elevation for floating menus. | Compare adjacent tabs and pane headers at rest and on hover. Check that the active tab and resize boundary stay visible. |
| List selection | Reuse `src/components/sidebar/tree-row-styles.ts` for tree and session rows. Hover, keyboard cursor and selection share a flat tint. Selected rows use medium weight and tinted ink. Keep focus rings and semantic diff colors. Avoid solid inverse fills, left bars, shadows and blur on these rows. | Open one row, move to another, then navigate by keyboard. Check that the open row stays identifiable and its trailing action has its own hover fill. |
| Controls and search | Use `Button` sizes and padding to enlarge the hit area while keeping glyph size and row height stable. Ghost buttons use `--button-hover` and `--button-active`. Reuse `InputGroup` for search with leading icons and optional clear actions. | Try idle, hover, press, expanded, keyboard focus and disabled states on the actual sidebar and toolbar. Verify the search icon focuses the input and clearing it preserves the host’s keyboard behavior. |
| Shortcuts, logos and status | Pair `TooltipContent` with `Kbd` and the popover foreground. Keep brand marks in menus and selects free of blanket descendant recoloring. Use semantic ink and a labeled dot for agent health. Keep provenance and default badges distinct from health. | Check shortcut text against its actual background (at least 4.5∶1), including a multi-key chord. Hover and keyboard-focus a menu item containing a multicolor logo. |
| PDF selection | Paper tone is independent of the app theme. Keep text selection separate from list tints. On mixed pages, the clicked text determines which layer paints the selection. | In translated view, double-click both a retained source sentence and a translated sentence on the same page. Compare with drag selection. Each has one visible fill while the toolbar is open. Move the pointer away, then press Esc to clear. |

### Verification

Run `pnpm design:check` for the full scan or pass specific files, e.g. `pnpm design:check src/components/ui/select.tsx`. The pre-commit hook passes staged files after Biome. CI runs the full scan.

- **Errors** block blanket recoloring of menu descendants (`no-menu-icon-recolor`) and background-colored text on tooltip surfaces (`no-tooltip-background-text`).
- **Warnings** cover control colors (`prefer-semantic-colors`), selection (`prefer-flat-selection`), row depth (`no-row-elevation`), search (`prefer-input-group`), dividers (`prefer-hairline-dividers`) and hover feedback (`preserve-ghost-hover`). Review in context. Favorite stars and category markers use color to convey meaning. A keyboard-driven listbox can own its search field, and a parent row may provide hover feedback.
- The scanner reads static JSX classes and local class expressions. Run `pnpm exec vitest run test/ui-theme-colors.test.ts` for computed theme colors. Verify actual layout, contrast and interaction in the app. Compare the same view mode, content and action on both revisions when investigating regressions.

## General design examples

**Skip when:** The surface is plain text, a throwaway internal screen, or a layout that does not benefit from visual polish. Prefer consistency with the product system over one-off styling.

## 1. Match nested border radius to padding

Concentric corners must stay parallel. Set the inner radius to the outer radius minus the gap between them, or the curves drift and the gap looks optically uneven. This won't fit every layout, but reach for it whenever one rounded box sits inside another.

```css
.outer {
	border-radius: 16px;
	padding: 4px;
}
.inner {
	border-radius: 12px;
} /* 16 - 4 */
```

## 2. Blur-test optical alignment

Mathematically centered isn't always perceptually centered — icons with visual weight on one side, triangles, and glyphs read as off-center. Blur or squint at the layout (watch a recording at 0.5x) and nudge until it sits right; misalignments that survive the blur are real.

## 3. Use an inset ring instead of a border on images

A solid `border` adds a hard line that competes with the image and shifts layout by its width. A semi-transparent inset `box-shadow` sits inside the bounds, blends with light or dark content, and gives the edge a softer, more natural boundary.

```css
img {
	box-shadow: inset 0 0 0 1px rgba(0, 0, 0, 0.1);
}
```

## 4. Reveal alignment guides only on hover, hide them on click

Use this effect only for transient table guides. Keep persistent selection, keyboard focus and text highlights visible. In Agentero, follow **List selection** and **PDF selection** above.

```css
.row-guide:hover {
	background: var(--guide-tint);
}
.table.is-clicking .row-guide:hover {
	background: transparent;
}
```

## 5. Style the video player, not just its toolbar

Owning the player means more than recoloring the default controls. Blur the poster frame until the stream loads so there's no hard pop-in, add speed control, and theme the toolbar to match the product surface.

```css
video[data-loading] {
	filter: blur(12px);
	transition: filter 200ms;
}
.player__rate {
	/* 0.5x / 1x / 1.5x / 2x toggle */
}
```

## 6. Style the scrollbar to match the surface

A default OS scrollbar reads as chrome bolted onto your UI. A thin, low-contrast scrollbar recedes until needed and keeps the design coherent.

## 7. Don't let fade edges cover the scrollbar

A fade-out mask on a scroll container must not overlap the scrollbar track. Inset the mask or apply it to the content layer only — obscuring the scrollbar removes a load-bearing navigation affordance.

## 8. Sync theme-color with the page background

The address bar shouldn't be a white strip. Match `<meta name="theme-color">` to the current background so the browser chrome merges with the app for a native-like, immersive feel. Update it dynamically on scroll, theme, or route changes — not just at load.

## 9. Ship light/dark favicon variants

Serve separate favicon SVGs gated by `prefers-color-scheme` so the icon never clashes with the OS tab bar in either mode.

```html
<link
	rel="icon"
	href="/favicon-light.svg"
	media="(prefers-color-scheme: light)"
/>
<link
	rel="icon"
	href="/favicon-dark.svg"
	media="(prefers-color-scheme: dark)"
/>
```

## 10. Adapt media to theme mode

Almost anything on the page can respond to light/dark mode — not just colors. Swap photos, illustrations, or video sources so imagery stays legible and on-brand in both modes instead of glowing or washing out against the opposite background.

```html
<picture>
	<source srcset="/hero-dark.avif" media="(prefers-color-scheme: dark)" />
	<img src="/hero-light.avif" alt="" />
</picture>
```

## 11. Use PNG or JPEG for Open Graph images

Render OG images as PNG or JPEG, never WebP — Facebook, X, LinkedIn, and iMessage have inconsistent or no WebP preview support, so it silently fails to render. Keep key content (text, logos) inside a ~1000×500px center safe zone to survive cropping across platforms.
