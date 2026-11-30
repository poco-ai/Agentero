import type { PdfGlyphSlim, PdfPageGeometry } from "@embedpdf/models";

const pages = new WeakMap<PdfPageGeometry, PdfGlyphSlim[]>();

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
	let glyphs = pages.get(geometry);
	if (!glyphs) {
		glyphs = [];
		for (const run of geometry.runs) {
			for (let offset = 0; offset < run.glyphs.length; offset++) {
				glyphs[run.charStart + offset] = run.glyphs[offset];
			}
		}
		pages.set(geometry, glyphs);
	}
	const hit = glyphs[index];
	if (!hit || hit.flags === 2 || hit.width <= 0) return index;
	let closest = index;
	for (const step of [-1, 1]) {
		let from = index;
		let target = from + step;
		while (glyphs[target]) {
			const a = glyphs[from];
			const b = glyphs[target];
			if (b.flags === 2) {
				target += step;
				continue;
			}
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
			target += step;
		}
	}
	return closest;
}
