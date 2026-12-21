import type { LibraryColumnPref } from "@/lib/settings";

export const MIN_COLUMN_WIDTH_REM = 5;
export const MAX_COLUMN_WIDTH_REM = 120;
/** GitHub issue-list gutter: just wide enough for the 16px status mark. */
export const PROGRESS_ICON_COL_REM = 1.5;
export const clampColumnWidth = (width: number) =>
	Math.min(MAX_COLUMN_WIDTH_REM, Math.max(MIN_COLUMN_WIDTH_REM, width));

function isProgressIconColumn(column: LibraryColumnPref): boolean {
	return column.key === "progress" && column.showText !== true;
}

/** Explicit widths keep table-layout:fixed from redistributing saved widths. */
export function resolveColumnWidths(
	columns: LibraryColumnPref[],
	viewportRem: number,
	weight: (column: LibraryColumnPref) => number,
): number[] {
	const iconFixed = columns.reduce(
		(sum, col) => sum + (isProgressIconColumn(col) ? PROGRESS_ICON_COL_REM : 0),
		0,
	);
	const fixed =
		iconFixed +
		columns.reduce(
			(sum, col) => sum + (isProgressIconColumn(col) ? 0 : (col.widthRem ?? 0)),
			0,
		);
	const adaptive = columns.filter(
		(col) => col.widthRem === undefined && !isProgressIconColumn(col),
	);
	const available = Math.max(56.25, viewportRem) - fixed;
	const totalWeight = adaptive.reduce((sum, col) => sum + weight(col), 0);
	return columns.map((col) => {
		if (isProgressIconColumn(col)) return PROGRESS_ICON_COL_REM;
		return (
			col.widthRem ??
			Math.max(MIN_COLUMN_WIDTH_REM, (available * weight(col)) / totalWeight)
		);
	});
}
