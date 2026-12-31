/**
 * Normalized bounding box for jump-destination attention flashes.
 *
 * Bibliography entries often span several lines inside one column of a
 * two-column page. When page text rects are available we expand a citation
 * target across its entry lines while staying within that column; otherwise
 * we fall back to a column-safe single-line highlight.
 */

import type { PdfAskNormalizedRect } from "@/lib/pdf/ask/types";
import type { LineSegment, PageTextRect } from "@/lib/pdf/link-text";
import { referenceLines } from "@/lib/pdf/text-references";

export type JumpDestPoint = {
	pdfX: number | null;
	pdfY: number;
};

const MAX_ENTRY_LINES = 12;
const MAX_ENTRY_HEIGHT_RATIO = 0.25;
const FALLBACK_HEIGHT = 0.022;
const BOX_PAD_PT = 1.5;
const SECTION_BOUNDARY_RE =
	/^(?:appendix|supporting information|supplementary materials?|acknowledg(?:e)?ments?|references|bibliography|ethics statement|broader impact|impact statement|reproducibility)\b/i;
const NUMBERED_ENTRY_RE = /^\s*(?:\[\s*\d{1,4}\s*\]|\d+\s*\.(?:\s|$))/;

function isNumberedEntryStart(
	line: LineSegment,
	text: string,
	startLine: LineSegment,
	startIsNumbered: boolean,
	medianHeight: number,
): boolean {
	if (/^\s*\[\s*\d{1,4}\s*\]/.test(text)) return true;
	const match = /^\s*(\d+)\s*\.(?:\s|$)/.exec(text);
	if (!match) return false;
	const num = Number(match[1]);
	// Year-leading continuation lines like `2026. Title...` in ACL references.
	if (num >= 1800 && num <= 2100) return false;
	if (!startIsNumbered && line.left - startLine.left > medianHeight * 0.5) {
		return false;
	}
	return true;
}

function clamp01(value: number): number {
	return Math.min(1, Math.max(0, value));
}

function median(values: readonly number[], fallback: number): number {
	if (!values.length) return fallback;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted[mid] ?? fallback;
}

function lineText(line: LineSegment): string {
	return line.glyphs
		.map((g) => g.ch)
		.join("")
		.trim();
}

function fallbackSingleLine(
	pageWidth: number,
	pageHeight: number,
	pdfX: number | null,
	pdfY: number,
): PdfAskNormalizedRect {
	const yTop = 1 - pdfY / pageHeight;
	const anchorX =
		pdfX != null && Number.isFinite(pdfX)
			? Math.min(Math.max(pdfX / pageWidth - 0.005, 0.02), 0.9)
			: 0.05;
	const y = Math.min(
		Math.max(yTop - FALLBACK_HEIGHT / 2, 0),
		1 - FALLBACK_HEIGHT,
	);
	return {
		x: anchorX,
		y,
		w: Math.max(0.06, 0.95 - anchorX),
		h: FALLBACK_HEIGHT,
	};
}

function findStartLine(
	lines: readonly LineSegment[],
	targetX: number | null,
	targetY: number,
	medianHeight: number,
): LineSegment | null {
	let best: LineSegment | null = null;
	let bestScore = Number.POSITIVE_INFINITY;
	const reach = Math.max(18, medianHeight * 2.5);
	for (const line of lines) {
		const xMatch =
			targetX == null ||
			(targetX >= line.left - 18 && targetX <= line.right + 18);
		if (!xMatch) continue;
		// hyperref `/XYZ` anchors sit at or slightly above the first line top.
		const dy =
			targetY < line.coreTop
				? line.coreTop - targetY
				: targetY > line.coreBottom
					? targetY - line.coreBottom + 4
					: 0;
		if (dy > reach) continue;
		const dx =
			targetX == null
				? 0
				: targetX < line.left
					? line.left - targetX
					: targetX > line.right
						? targetX - line.right
						: 0;
		const score = dy + dx * 0.25;
		if (score < bestScore) {
			bestScore = score;
			best = line;
		}
	}
	return best;
}

function columnLinesFor(
	lines: readonly LineSegment[],
	startLine: LineSegment,
	pageWidth: number,
): {
	colLines: LineSegment[];
	colLeft: number;
	colRight: number;
	fullWidth: boolean;
} {
	const fullWidth = startLine.right - startLine.left > pageWidth * 0.65;
	if (fullWidth) {
		const colLines = [...lines].sort((a, b) => a.coreTop - b.coreTop);
		return {
			colLines,
			colLeft: startLine.left,
			colRight: startLine.right,
			fullWidth: true,
		};
	}
	const mid = pageWidth / 2;
	const startOnLeft = (startLine.left + startLine.right) / 2 < mid;
	const twoColumns =
		lines.some(
			(l) => l.left > mid - 12 && l.right - l.left <= pageWidth * 0.65,
		) &&
		lines.some(
			(l) => l.right < mid + 12 && l.right - l.left <= pageWidth * 0.65,
		);

	const colLines = lines
		.filter((line) => {
			if (line.right - line.left > pageWidth * 0.65) return false;
			if (twoColumns) {
				const onLeft = (line.left + line.right) / 2 < mid;
				return onLeft === startOnLeft;
			}
			const overlap =
				Math.min(line.right, startLine.right + 24) -
				Math.max(line.left, startLine.left - 24);
			return overlap > 0;
		})
		.sort((a, b) => a.coreTop - b.coreTop);

	return {
		colLines,
		colLeft: Math.min(...colLines.map((l) => l.left)),
		colRight: Math.max(...colLines.map((l) => l.right)),
		fullWidth: false,
	};
}

function normalizeBox(
	left: number,
	top: number,
	right: number,
	bottom: number,
	pageWidth: number,
	pageHeight: number,
): PdfAskNormalizedRect {
	const x = clamp01((left - BOX_PAD_PT) / pageWidth);
	const y = clamp01((top - BOX_PAD_PT) / pageHeight);
	const x2 = clamp01((right + BOX_PAD_PT) / pageWidth);
	const y2 = clamp01((bottom + BOX_PAD_PT) / pageHeight);
	return {
		x,
		y,
		w: Math.max(0.02, x2 - x),
		h: Math.max(0.012, y2 - y),
	};
}

/**
 * Compute the normalized highlight box for an internal jump target in
 * visible-box coordinates (PDF bottom-left origin).
 */
export function computeJumpHighlightBbox(input: {
	pageWidth: number;
	pageHeight: number;
	pdfX: number | null;
	pdfY: number;
	textRects?: readonly PageTextRect[] | null;
	/** Known citation destination anchors on this page (visible-box space). */
	citationDestPoints?: readonly JumpDestPoint[] | null;
	/** Expand across subsequent lines of the same bibliography entry. */
	expandMultiLine?: boolean;
}): PdfAskNormalizedRect {
	const {
		pageWidth,
		pageHeight,
		pdfX,
		pdfY,
		textRects,
		citationDestPoints,
		expandMultiLine = false,
	} = input;
	if (!textRects?.length || pageWidth <= 0 || pageHeight <= 0) {
		return fallbackSingleLine(pageWidth, pageHeight, pdfX, pdfY);
	}

	const lines = referenceLines(textRects);
	if (!lines.length) {
		return fallbackSingleLine(pageWidth, pageHeight, pdfX, pdfY);
	}

	const medianHeight = median(
		lines.map((l) => l.height),
		10,
	);
	const targetY = pageHeight - pdfY;
	const targetX = pdfX != null && Number.isFinite(pdfX) ? pdfX : null;
	const startLine = findStartLine(lines, targetX, targetY, medianHeight);
	if (!startLine) {
		return fallbackSingleLine(pageWidth, pageHeight, pdfX, pdfY);
	}

	const { colLines, colLeft, colRight, fullWidth } = columnLinesFor(
		lines,
		startLine,
		pageWidth,
	);
	if (!expandMultiLine) {
		return normalizeBox(
			startLine.left,
			startLine.coreTop,
			startLine.right,
			startLine.coreBottom,
			pageWidth,
			pageHeight,
		);
	}

	const startIdx = colLines.indexOf(startLine);
	if (startIdx < 0) {
		return normalizeBox(
			startLine.left,
			startLine.coreTop,
			startLine.right,
			startLine.coreBottom,
			pageWidth,
			pageHeight,
		);
	}

	const steps: number[] = [];
	for (let i = 1; i < colLines.length; i++) {
		const prev = colLines[i - 1];
		const cur = colLines[i];
		if (!prev || !cur) continue;
		const step = cur.coreTop - prev.coreTop;
		if (step > 0 && step <= medianHeight * 2.2) steps.push(step);
	}
	const medianStep = median(steps, medianHeight * 1.25);

	// Only trust destination stops that belong to the same column (or any x on
	// single-column pages) so a neighbouring column entry never cuts us short.
	const destStops = (citationDestPoints ?? [])
		.filter((point) => {
			if (fullWidth) return true;
			if (point.pdfX == null || !Number.isFinite(point.pdfX)) return false;
			return point.pdfX >= colLeft - 24 && point.pdfX <= colRight + 24;
		})
		.map((point) => pageHeight - point.pdfY)
		.filter((destTop) => destTop > startLine.coreTop + medianHeight * 0.5)
		.sort((a, b) => a - b);

	const entryLines: LineSegment[] = [startLine];
	const startIsNumbered = NUMBERED_ENTRY_RE.test(lineText(startLine));
	let sawHangingIndent = false;
	const maxHeightPt = pageHeight * MAX_ENTRY_HEIGHT_RATIO;

	for (let i = startIdx + 1; i < colLines.length; i++) {
		if (entryLines.length >= MAX_ENTRY_LINES) break;
		const prev = entryLines[entryLines.length - 1];
		const cur = colLines[i];
		if (!prev || !cur) break;
		if (cur.coreBottom - startLine.coreTop > maxHeightPt) break;

		const nextDestStop = destStops.find(
			(stop) => stop > prev.coreTop && stop <= cur.coreTop + cur.height * 0.6,
		);
		if (nextDestStop != null) break;

		if (
			cur.coreTop - prev.coreTop >
			Math.max(medianStep * 1.38, prev.height * 1.75)
		) {
			break;
		}

		const text = lineText(cur);
		if (
			SECTION_BOUNDARY_RE.test(text) ||
			isNumberedEntryStart(cur, text, startLine, startIsNumbered, medianHeight)
		) {
			break;
		}

		if (sawHangingIndent && cur.left - startLine.left <= medianHeight * 0.35) {
			break;
		}

		if (cur.left - startLine.left > medianHeight * 0.5) {
			sawHangingIndent = true;
		}
		entryLines.push(cur);
	}

	const left = Math.min(...entryLines.map((l) => l.left));
	const top = Math.min(...entryLines.map((l) => l.coreTop));
	const right = Math.max(...entryLines.map((l) => l.right));
	const bottom = Math.max(...entryLines.map((l) => l.coreBottom));
	return normalizeBox(left, top, right, bottom, pageWidth, pageHeight);
}
