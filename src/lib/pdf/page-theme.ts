/**
 * PDF page paper tones and dark-mode raster styling.
 *
 * EmbedPDF 2.x only themes viewer chrome (and we build chrome ourselves). Page
 * content has no color-scheme API yet — see embedpdf/embed-pdf-viewer#679 — and
 * pdf.js never grew `pageColors` either (mozilla/pdf.js#17826), so paper colour
 * is ours to fake at the DOM layer.
 *
 * Light tones are a multiply-blended tint over the rasters rather than a CSS
 * filter: white paper × tint lands exactly on the target colour, black text
 * stays black, and illustrations only shift slightly. A filter cannot hit an
 * arbitrary paper colour without also desaturating figures. Dark mode still
 * inverts, since no tint can brighten text that is already black.
 */

export type PdfPaperTone = "white" | "sepia" | "green" | "dark";

/** Picker order: light tones first, dark last. */
export const PDF_PAPER_TONES: PdfPaperTone[] = [
	"white",
	"sepia",
	"green",
	"dark",
];

/** Multiply tint over page rasters; null paints no overlay. */
export const PDF_PAPER_TINT: Record<PdfPaperTone, string | null> = {
	white: null,
	sepia: "#faf9de",
	green: "#e3edcd",
	dark: null,
};

/** Page shell background, so loading/zoom gaps match the finished paper. */
export const PDF_PAPER_SHELL_CLASS: Record<PdfPaperTone, string> = {
	white: "bg-white ring-black/5",
	sepia: "bg-[#faf9de] ring-black/5",
	green: "bg-[#e3edcd] ring-black/5",
	dark: "bg-zinc-800 ring-white/10",
};

/** Opaque overlays painted as paper (layout-translate cover blocks). */
export const PDF_PAPER_BLOCK_CLASS: Record<PdfPaperTone, string> = {
	white: "bg-white",
	sepia: "bg-[#faf9de]",
	green: "bg-[#e3edcd]",
	// Inverted by PDF_PAGE_RASTER_DARK_CLASS to the same dark gray as rasters.
	dark: "bg-white",
};

/** Swatch fill for the paper-tone picker. */
export const PDF_PAPER_SWATCH_CLASS: Record<PdfPaperTone, string> = {
	white: "bg-white",
	sepia: "bg-[#faf9de]",
	green: "bg-[#e3edcd]",
	dark: "bg-zinc-800",
};

export function isPdfPaperTone(value: unknown): value is PdfPaperTone {
	return (
		typeof value === "string" && PDF_PAPER_TONES.includes(value as PdfPaperTone)
	);
}

/**
 * Search-hit fills for EmbedPDF's `SearchLayer`.
 *
 * The layer paints one rect per hit with a solid colour under
 * `mix-blend-mode: multiply` (its own inline style). On inverted dark paper
 * that multiplication lands at almost the paper's own luminance, so a hit is
 * invisible. A translucent fill plus a normal blend (`.pdf-search-hits` in
 * index.css) keeps the glyphs readable and the mark visible on every paper
 * tone. The active hit is brighter and denser than the rest.
 */
export const PDF_SEARCH_HIT_FILL = "rgba(253, 224, 71, 0.35)";
export const PDF_SEARCH_ACTIVE_FILL = "rgba(251, 191, 36, 0.6)";

/**
 * Source-page hits paint above rasterized glyphs (the translated pages keep
 * their hit layer under the DOM glyphs), so the fill covers the text itself.
 * Keep it lighter there; the translated overlays keep the denser pair.
 */
export const PDF_SEARCH_SOURCE_HIT_FILL = "rgba(253, 224, 71, 0.25)";
export const PDF_SEARCH_SOURCE_ACTIVE_FILL = "rgba(251, 191, 36, 0.4)";

/**
 * Dark-mode page raster styling.
 *
 * Soft partial invert (not 100%) + slight brightness/contrast so pure white
 * paper does not become pure black and text is not pure white. Hue-rotate
 * keeps figure colors roughly correct.
 *
 * Tuned to keep the inverted paper a muted dark gray and text a soft light
 * gray, reducing the harsh contrast of the earlier values.
 *
 * Apply to raster layers and any overlay that should match inverted paper
 * (e.g. layout-translate cover blocks painted as light-mode paper colors).
 *
 * `will-change-transform` is load-bearing: without its own compositing layer,
 * WebKit re-runs the filter on every repaint, which stalls scrolling and
 * resizing. Seen on macOS (software filtering, over 200% CPU in the GPU
 * process) and on WebKitGTK (several GB of memory).
 */
export const PDF_PAGE_RASTER_DARK_CLASS =
	"will-change-transform [filter:invert(0.84)_hue-rotate(180deg)_brightness(1.0)_contrast(0.9)]";

/**
 * Dark-mode annotation overlay styling.
 *
 * Highlight annotations keep their stored bright palette colors; in dark mode
 * they sit on top of inverted dark-gray paper and can look glaring. A gentle
 * brightness + saturation reduction keeps them readable without overwhelming
 * the page.
 *
 * Apply to the AnnotationLayer wrapper in PDF dark mode.
 */
export const PDF_ANNOTATION_DARK_CLASS =
	"[filter:brightness(0.88)_saturate(0.85)]";
