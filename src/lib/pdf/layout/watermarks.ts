import type { PdfTextRun } from "@embedpdf/models";
import { LAYOUT_SIDEBAR_MIN_SCORE } from "./constants";
import { isLayoutVisualKind } from "./labels";
import type { PdfLayoutRegion } from "./types";

/**
 * PDFium exposes a text object's bounds here, but angles only on individual
 * glyphs. Look for pale, oversized runs spanning multiple lines of prose.
 * An ordinary horizontal or vertical label is narrow on at least one axis.
 */
export function diagonalWatermarkRuns(
	runs: readonly PdfTextRun[],
	regions: readonly PdfLayoutRegion[],
	pageIndex: number,
): Set<PdfTextRun> {
	const marks = new Set<PdfTextRun>();
	for (const run of runs) {
		const { origin, size } = run.rect;
		const em = run.fontSize;
		if (!(em > 0 && Math.min(size.width, size.height) >= 3 * em)) continue;
		const { red, green, blue, alpha } = run.color;
		if (Math.min(red, green, blue) < 180 && alpha > 80) continue;

		const page = regions.filter(
			(r) => r.pageIndex === pageIndex && r.score >= LAYOUT_SIDEBAR_MIN_SCORE,
		);
		const contains = (r: PdfLayoutRegion, x: number, y: number) =>
			x >= r.rect.x &&
			x <= r.rect.x + r.rect.w &&
			y >= r.rect.y &&
			y <= r.rect.y + r.rect.h;
		if (
			page.some(
				(r) =>
					isLayoutVisualKind(r.kind) &&
					contains(r, origin.x + size.width / 2, origin.y + size.height / 2),
			)
		)
			continue;

		let top = Infinity,
			bottom = -Infinity;
		for (const line of runs) {
			const { origin: p, size: s } = line.rect;
			if (
				line.fontSize * 2 > em ||
				s.height > 2 * line.fontSize ||
				!line.text.trim()
			)
				continue;
			const left = Math.max(origin.x, p.x);
			const right = Math.min(origin.x + size.width, p.x + s.width);
			const y = p.y + s.height / 2;
			if (right - left < em || y < origin.y || y > origin.y + size.height)
				continue;
			if (
				!page.some(
					(r) =>
						(r.kind === "text" || r.kind === "abstract") &&
						contains(r, (left + right) / 2, y),
				)
			)
				continue;
			top = Math.min(top, y);
			bottom = Math.max(bottom, y);
			if (bottom - top >= em) {
				marks.add(run);
				break;
			}
		}
	}
	return marks;
}
