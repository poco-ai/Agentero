/** Persisted PDF highlight palette choices. The PDF layer owns their swatches. */
export const HIGHLIGHT_PALETTE_IDS = [
	"default",
	"zotero",
	"accessible",
	"extended",
] as const;

export type HighlightPaletteId = (typeof HIGHLIGHT_PALETTE_IDS)[number];

export const DEFAULT_HIGHLIGHT_PALETTE_ID: HighlightPaletteId = "default";

export function isHighlightPaletteId(
	value: unknown,
): value is HighlightPaletteId {
	return HIGHLIGHT_PALETTE_IDS.some((id) => id === value);
}
