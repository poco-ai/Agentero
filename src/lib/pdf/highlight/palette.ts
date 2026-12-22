/** PDF annotation color palette (highlight fill + underline bar). */

/**
 * A highlight color is its actual lowercase hex value. Storing the hex keeps
 * saved highlights stable when the user switches palette groups or edits a
 * color. Legacy preset keys ("yellow" … "purple") map to the default group.
 */
export type HighlightColor = string;

export type HighlightPaletteId =
	| "default"
	| "zotero"
	| "accessible"
	| "extended";

export const HIGHLIGHT_PALETTE_IDS: readonly HighlightPaletteId[] = [
	"default",
	"zotero",
	"accessible",
	"extended",
] as const;

export function isHighlightPaletteId(
	value: unknown,
): value is HighlightPaletteId {
	return (
		typeof value === "string" &&
		(HIGHLIGHT_PALETTE_IDS as readonly string[]).includes(value)
	);
}

export type HighlightColorName =
	| "yellow"
	| "orange"
	| "red"
	| "coral"
	| "pink"
	| "rose"
	| "magenta"
	| "purple"
	| "indigo"
	| "blue"
	| "sky"
	| "teal"
	| "green"
	| "gray"
	| "slate"
	| "vermillion";

export type HighlightSwatch = {
	hex: string;
	/** i18n key under `viewer:selection.color.*`. */
	name: HighlightColorName;
};

export type HighlightPalette = {
	id: HighlightPaletteId;
	colors: readonly HighlightSwatch[];
};

const DEFAULT_PALETTE_HEX = {
	yellow: "#fcd34d",
	green: "#86efac",
	blue: "#7dd3fc",
	pink: "#f9a8d4",
	purple: "#d8b4fe",
} as const;

/** Built-in palette groups. Order inside a group is the toolbar order. */
export const HIGHLIGHT_PALETTES: readonly HighlightPalette[] = [
	{
		id: "default",
		colors: [
			{ hex: DEFAULT_PALETTE_HEX.yellow, name: "yellow" },
			{ hex: DEFAULT_PALETTE_HEX.green, name: "green" },
			{ hex: DEFAULT_PALETTE_HEX.blue, name: "blue" },
			{ hex: DEFAULT_PALETTE_HEX.pink, name: "pink" },
			{ hex: DEFAULT_PALETTE_HEX.purple, name: "purple" },
		],
	},
	{
		id: "zotero",
		colors: [
			{ hex: "#ffd400", name: "yellow" },
			{ hex: "#f19837", name: "orange" },
			{ hex: "#ff6666", name: "red" },
			{ hex: "#e56eee", name: "magenta" },
			{ hex: "#a28ae5", name: "purple" },
			{ hex: "#2ea8e5", name: "blue" },
			{ hex: "#5fb236", name: "green" },
			{ hex: "#aaaaaa", name: "gray" },
		],
	},
	{
		id: "accessible",
		colors: [
			{ hex: "#f0e442", name: "yellow" },
			{ hex: "#e69f00", name: "orange" },
			{ hex: "#d55e00", name: "vermillion" },
			{ hex: "#cc79a7", name: "rose" },
			{ hex: "#56b4e9", name: "sky" },
			{ hex: "#009e73", name: "teal" },
		],
	},
	{
		id: "extended",
		colors: [
			{ hex: "#fcd34d", name: "yellow" },
			{ hex: "#fdba74", name: "orange" },
			{ hex: "#fca5a5", name: "coral" },
			{ hex: "#f9a8d4", name: "pink" },
			{ hex: "#d8b4fe", name: "purple" },
			{ hex: "#a5b4fc", name: "indigo" },
			{ hex: "#7dd3fc", name: "sky" },
			{ hex: "#5eead4", name: "teal" },
			{ hex: "#86efac", name: "green" },
			{ hex: "#cbd5e1", name: "slate" },
		],
	},
];

export const DEFAULT_HIGHLIGHT_PALETTE_ID: HighlightPaletteId = "default";

export function getHighlightPalette(id: string | undefined): HighlightPalette {
	const found = HIGHLIGHT_PALETTES.find((palette) => palette.id === id);
	return found ?? HIGHLIGHT_PALETTES[0];
}

export const DEFAULT_HIGHLIGHT_COLOR: HighlightColor =
	DEFAULT_PALETTE_HEX.yellow;

/** Default palette hexes, in toolbar order. */
export const HIGHLIGHT_COLORS: HighlightColor[] =
	HIGHLIGHT_PALETTES[0].colors.map((c) => c.hex);

const BASE_OPACITY = 0.4;
/** Saturated palettes render slightly lighter on dark paper. */
const PALETTE_OPACITY: Partial<Record<HighlightPaletteId, number>> = {
	zotero: 0.35,
};

/** Default fill opacity for highlight annotations. */
export const HIGHLIGHT_OPACITY = BASE_OPACITY;
export const SENTENCE_HINT_OPACITY = 0.14;

/** Fill opacity for highlights created from the given palette group. */
export function highlightOpacityForPalette(id: string | undefined): number {
	return PALETTE_OPACITY[getHighlightPalette(id).id] ?? BASE_OPACITY;
}

/** Fill opacity for a palette swatch (saturated groups use their own). */
export function highlightOpacityForColor(color: HighlightColor): number {
	const hex = normalizeHighlightColor(color);
	for (const palette of HIGHLIGHT_PALETTES) {
		const opacity = PALETTE_OPACITY[palette.id];
		if (
			opacity !== undefined &&
			palette.colors.some((swatch) => swatch.hex === hex)
		) {
			return opacity;
		}
	}
	return BASE_OPACITY;
}

const LEGACY_COLOR_KEYS: Record<string, string> = {
	...DEFAULT_PALETTE_HEX,
};

/** Parse a hex color or legacy preset key into a normalized hex value. */
export function highlightHexOf(
	value: string | null | undefined,
): HighlightColor | null {
	if (!value) return null;
	const raw = value.trim().toLowerCase();
	const legacy = LEGACY_COLOR_KEYS[raw];
	if (legacy) return legacy;
	if (/^#[0-9a-f]{6}$/.test(raw)) return raw;
	if (/^#[0-9a-f]{3}$/.test(raw)) {
		const [r, g, b] = raw.slice(1).split("");
		return `#${r}${r}${g}${g}${b}${b}`;
	}
	return null;
}

/** Coerce an arbitrary stored color string to a hex value. */
export function normalizeHighlightColor(
	color: string | undefined,
): HighlightColor {
	return highlightHexOf(color) ?? DEFAULT_HIGHLIGHT_COLOR;
}

/** Map a stored hex color back to a normalized palette color. */
export function highlightColorFromHex(hex: string | undefined): HighlightColor {
	return normalizeHighlightColor(hex);
}

function hexToRgb(hex: string): [number, number, number] {
	const value = Number.parseInt(hex.slice(1), 16);
	return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

/** Same fill the annotation layer paints, as an rgba string. */
export function highlightFill(
	color: HighlightColor,
	opacity: number = BASE_OPACITY,
): string {
	const [red, green, blue] = hexToRgb(normalizeHighlightColor(color));
	return `rgba(${red}, ${green}, ${blue}, ${opacity})`;
}

/** All preset hex values, for the annotation plugin's color presets. */
export const HIGHLIGHT_HEX_LIST: string[] = [
	...new Set(
		HIGHLIGHT_PALETTES.flatMap((palette) =>
			palette.colors.map((color) => color.hex),
		),
	),
];

/** Hover/edit emphasis overlay color. */
export function highlightHoverOverlayColor(color: HighlightColor): string {
	return `${normalizeHighlightColor(color)}80`;
}
