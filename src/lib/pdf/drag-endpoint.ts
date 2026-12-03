import type { PdfGlyphSlim, PdfPageGeometry, PdfRun } from "@embedpdf/models";

import { baselineTolerance } from "./layout/reading-order";

// Keep the owning run so its nominal font size stays available during hit testing.
const pages = new WeakMap<PdfPageGeometry, PdfRun[]>();

function lineScale(run: PdfRun, glyph: PdfGlyphSlim): number {
	if (run.fontSize && run.fontSize > 0) return run.fontSize;
	// Missing font and ink metrics leave only the minimum baseline tolerance.
	return glyph.tightHeight ?? 0;
}

function center(glyph: PdfGlyphSlim): number {
	return glyph.tightWidth && glyph.tightWidth > 0
		? (glyph.tightX ?? glyph.x) + glyph.tightWidth / 2
		: glyph.x + glyph.width / 2;
}

/**
 * A drag ends between characters. The plugin's hit is useful for locating
 * the line, but a period's ink sits far below the center of that line.
 * Compare horizontal midpoints on the same baseline for the inclusive slice.
 */
export function resolvePdfDragEndpoint(
	geometry: PdfPageGeometry,
	index: number,
	x: number,
	forward: boolean,
): number {
	let runs = pages.get(geometry);
	if (!runs) {
		runs = [];
		for (const run of geometry.runs) {
			for (let offset = 0; offset < run.glyphs.length; offset++) {
				runs[run.charStart + offset] = run;
			}
		}
		pages.set(geometry, runs);
	}
	const hitRun = runs[index];
	const hit = hitRun?.glyphs[index - hitRun.charStart];
	if (!hit || hit.flags === 2 || hit.width <= 0) return index;
	const hitBottom = hit.y + hit.height;
	const hitScale = lineScale(hitRun, hit);
	let closest = index;
	for (const step of [-1, 1]) {
		let from = index;
		let a = hit;
		let target = from + step;
		while (runs[target]) {
			const run = runs[target];
			const b = run.glyphs[target - run.charStart];
			if (b.flags === 2) {
				target += step;
				continue;
			}
			// Loose font boxes can span several lines. Compare every candidate
			// to the native hit, so successive small shifts cannot drift across lines.
			if (
				Math.abs(b.y + b.height - hitBottom) >
				baselineTolerance(hitScale, lineScale(run, b))
			)
				break;
			const overlap =
				Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
			const height = Math.min(a.height, b.height);
			const gap = Math.max(a.x, b.x) - Math.min(a.x + a.width, b.x + b.width);
			if (height <= 0 || overlap < height / 2 || gap > height || b.width <= 0)
				break;
			const left = center(a);
			const right = center(b);
			if (x === left) return from;
			if (x === right) return target;
			if ((left < x && x < right) || (right < x && x < left))
				return forward ? Math.min(from, target) : Math.max(from, target);
			if (Math.abs(right - x) >= Math.abs(left - x)) break;
			closest = target;
			from = target;
			a = b;
			target += step;
		}
	}
	return closest;
}
