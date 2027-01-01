import type { LibraryColumnPref } from "@/lib/settings";

export const MIN_COLUMN_WIDTH_REM = 5;
export const MAX_COLUMN_WIDTH_REM = 120;
/** Compact rows show just the status icon, but the header still needs its label and sort arrow. */
const PROGRESS_ICON_COL_REM = 4;
export const clampColumnWidth = (width: number) =>
	Math.min(MAX_COLUMN_WIDTH_REM, Math.max(MIN_COLUMN_WIDTH_REM, width));

function fixedWidth(column: LibraryColumnPref) {
	if (column.key === "progress") {
		return column.showText !== false
			? (column.widthRem ?? MIN_COLUMN_WIDTH_REM)
			: PROGRESS_ICON_COL_REM;
	}
	return column.widthRem ?? (column.key === "resources" ? 6.75 : undefined);
}

/** Explicit widths keep table-layout:fixed from redistributing saved widths. */
export function resolveColumnWidths(
	columns: LibraryColumnPref[],
	viewportRem: number,
	weight: (column: LibraryColumnPref) => number,
): number[] {
	const widths = columns.map(fixedWidth);
	const fixed = widths.reduce<number>((sum, width) => sum + (width ?? 0), 0);
	const available = Math.max(56.25, viewportRem) - fixed;
	const totalWeight = columns.reduce(
		(sum, col, index) => sum + (widths[index] === undefined ? weight(col) : 0),
		0,
	);
	return columns.map(
		(col, index) =>
			widths[index] ??
			Math.max(MIN_COLUMN_WIDTH_REM, (available * weight(col)) / totalWeight),
	);
}
