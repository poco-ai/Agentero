import type { PageTextRect } from "@/lib/pdf/link-text";
import type { Paragraph } from "@/lib/pdf/reflow/types";
import { LAYOUT_SIDEBAR_MIN_SCORE } from "./constants";
import { bboxIoU, dedupeLayoutRegions } from "./dedupe";
import { documentReadingOrder } from "./document-reading-order";
import {
	isInlineFormulaLabel,
	isLayoutElementTextKind,
	isLayoutVisualKind,
} from "./labels";
import { bboxCoveredBy } from "./merge-captions";
import { layoutRegionSourceText } from "./translatable";
import type { LayoutTranslateItem, PdfLayoutRegion } from "./types";

type Box = PdfLayoutRegion["bbox"];
export type ReaderBlock = Pick<
	PdfLayoutRegion,
	"id" | "bbox" | "pageIndex" | "kind" | "readingOrder" | "label"
> & {
	text?: string;
	translation?: string;
	paragraph?: Paragraph;
};

function reliable(box: Box) {
	return (
		box.w > 0 &&
		box.h > 0 &&
		box.x >= -0.01 &&
		box.y >= -0.01 &&
		box.x + box.w <= 1.01 &&
		box.y + box.h <= 1.01
	);
}

// Some charts have a row of short legend labels detected as separate
// captions. Keep the labels and their color keys together in the crop.
function includeChartKey(chart: PdfLayoutRegion, raw: PdfLayoutRegion[]) {
	if (chart.kind !== "chart") return chart;
	const { x, y, w, h } = chart.bbox;
	const labels = raw.filter(
		({ kind, bbox: b }) =>
			kind === "figure_title" &&
			b.w < w * 0.5 &&
			b.x + b.w > x &&
			b.x < x + w &&
			b.y < y &&
			Math.abs(b.y + b.h - y) < 0.012,
	);
	if (labels.length < 2) return chart;
	const left = Math.max(
		0,
		Math.min(x, ...labels.map(({ bbox: b }) => b.x - 2 * b.h)),
	);
	const top = Math.max(
		0,
		Math.min(...labels.map(({ bbox: b }) => b.y)) - 0.004,
	);
	const right = Math.max(x + w, ...labels.map(({ bbox: b }) => b.x + b.w));
	return {
		...chart,
		bbox: { x: left, y: top, w: right - left, h: y + h - top },
	};
}

// Crop raw panels, never the caption-expanded figure bounds. A merged
// equation, on the other hand, should keep its original equation number.
function visualBlocks(
	raw: PdfLayoutRegion[],
	merged: readonly PdfLayoutRegion[],
) {
	// The gallery renumbers merged equations from zero. Use the original
	// equation's order when interleaving a numbered crop with raw text.
	const equations = merged
		.filter((r) => r.kind === "formula" && r.titleBbox && reliable(r.bbox))
		.map((eq) => {
			const parts = raw.filter(
				(r) =>
					(r.kind === "formula" || r.kind === "formula_number") &&
					!isInlineFormulaLabel(r.label) &&
					bboxCoveredBy(r.bbox, eq.bbox) > 0.9,
			);
			return parts.length
				? { ...eq, readingOrder: Math.min(...parts.map((p) => p.readingOrder)) }
				: eq;
		});
	const visuals = raw.filter(
		(r) =>
			isLayoutVisualKind(r.kind) &&
			!isInlineFormulaLabel(r.label) &&
			!equations.some((eq) => bboxCoveredBy(r.bbox, eq.bbox) > 0.9),
	);
	const candidates = dedupeLayoutRegions([...equations, ...visuals], {
		minArea: 0,
	});
	const crops: PdfLayoutRegion[] = [];
	for (const region of candidates.sort(
		(a, b) => b.bbox.w * b.bbox.h - a.bbox.w * a.bbox.h,
	)) {
		if (!crops.some((crop) => bboxCoveredBy(region.bbox, crop.bbox) >= 0.9))
			crops.push(includeChartKey(region, raw));
	}
	return crops;
}

function paragraphBlock(
	region: ReaderBlock,
	item?: LayoutTranslateItem,
): ReaderBlock {
	const paragraph = item?.reflow;
	// A fast sidecar hydrate can arrive before the character IR. Never show
	// a protected token literally or guess which formula belongs to it.
	const protectedMath = /⟪F\d+⟫/u;
	const source = item?.source || "";
	const hasFormula = (value: string) =>
		Array.from(value.matchAll(/⟪F(\d+)⟫/gu)).every(([, id]) =>
			paragraph?.formulas.some((f) => f.id === id),
		);
	const text =
		(paragraph?.protectedText &&
			hasFormula(paragraph.protectedText) &&
			paragraph.protectedText) ||
		(protectedMath.test(source)
			? region.text
			: item?.raw || region.text || source);
	const translation =
		item?.status === "done" ? item.translated?.trim() : undefined;
	return {
		...region,
		text,
		paragraph,
		translation:
			translation && !hasFormula(translation) ? undefined : translation,
	};
}

function compact(text: string) {
	return text
		.normalize("NFKC")
		.replace(/[^\p{L}\p{N}]/gu, "")
		.toLowerCase();
}

const CJK_CHAR =
	/\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u;
const MAX_RUN_MARKER_CHARS = 6;
const MAX_PAGE_MISSED_CHARS = 20;
const MAX_PAGE_MISSED_RATIO = 0.02;
const MIN_PAGE_MISSED_CHARS = 2;

function padBox(bbox: Box, pad = 0.005): Box {
	return {
		x: bbox.x - pad,
		y: bbox.y - pad,
		w: bbox.w + pad * 2,
		h: bbox.h + pad * 2,
	};
}

function isMinorMarker(text: string) {
	return /^\d{1,3}$/u.test(text) || (text.length === 1 && !CJK_CHAR.test(text));
}

function unmatchedMarkerChars(word: string, nearby: string): number | null {
	if (isMinorMarker(word)) return word.length;
	if (/\d{4,}/u.test(word)) return null;
	const digits = word.match(/\d{1,3}/gu);
	if (!digits) return null;
	const parts = word.split(/\d{1,3}/gu).filter(Boolean);
	if (
		!parts.length ||
		(parts.join("").length < 2 && !parts.some((part) => CJK_CHAR.test(part))) ||
		!parts.every((part) => nearby.includes(part))
	)
		return null;
	return digits.reduce((sum, d) => sum + d.length, 0);
}

// PDFium returns line fragments, sometimes split at font or column boundaries.
// Check both location and content so a large but truncated OCR box can't
// silently swallow a paragraph, while tolerating isolated superscript/marker
// mismatches (e.g. a dropped footnote index) and tight visual-crop edges.
function coversText(
	blocks: ReaderBlock[],
	runs: readonly PageTextRect[],
	size: { width: number; height: number },
) {
	const sources = blocks.map((block) =>
		compact(block.paragraph?.source ?? block.text ?? ""),
	);
	const paddedBoxes = blocks.map(({ bbox }) => padBox(bbox));
	let totalChars = 0;
	let missedChars = 0;
	for (const { rect, content } of runs) {
		const text = compact(content);
		if (!text) continue;
		const box = {
			x: rect.origin.x / size.width,
			y: rect.origin.y / size.height,
			w: rect.size.width / size.width,
			h: rect.size.height / size.height,
		};
		if (!box.w || !box.h) continue;
		if ((box.y < 0.06 || box.y > 0.92) && /^(?:p(?:age)?)?\d+$/u.test(text))
			continue;
		const overlaps = paddedBoxes.flatMap((padded, i) =>
			bboxCoveredBy(box, padded) > 0.1 ? [i] : [],
		);
		if (
			overlaps.some(
				(i) => !blocks[i].text && bboxCoveredBy(box, paddedBoxes[i]) >= 0.5,
			)
		)
			continue;
		totalChars += text.length;
		if (!overlaps.some((i) => Boolean(blocks[i].text))) {
			if (!isMinorMarker(text)) return false;
			missedChars += text.length;
			continue;
		}
		const nearby = overlaps.map((i) => sources[i]).join("");
		if (nearby.includes(text)) continue;
		const words = content.normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? [];
		let runMissedChars = 0;
		for (const word of words) {
			const lower = word.toLowerCase();
			if (nearby.includes(lower)) continue;
			const markerChars = unmatchedMarkerChars(lower, nearby);
			if (markerChars === null) return false;
			runMissedChars += markerChars;
			if (runMissedChars > MAX_RUN_MARKER_CHARS) return false;
		}
		missedChars += runMissedChars;
	}
	const allowedMissed = Math.max(
		MIN_PAGE_MISSED_CHARS,
		Math.min(
			MAX_PAGE_MISSED_CHARS,
			Math.floor(totalChars * MAX_PAGE_MISSED_RATIO),
		),
	);
	return missedChars <= allowedMissed;
}

/** A null result keeps just this source page intact. All positions stay
 * normalized to the original page, independently of the reader's font size. */
export function readerPageBlocks(
	raw: readonly PdfLayoutRegion[],
	merged: readonly PdfLayoutRegion[],
	items: readonly LayoutTranslateItem[],
	runs: readonly PageTextRect[],
	size: { width: number; height: number },
): ReaderBlock[] | null {
	const regions = raw.filter((r) => r.score >= LAYOUT_SIDEBAR_MIN_SCORE);
	if (!regions.length || regions.some((r) => !reliable(r.bbox))) return null;
	const visuals = visualBlocks(regions, merged);
	const byId = new Map(items.map((item) => [item.id, item]));
	const blocks: ReaderBlock[] = visuals.map((region) => ({
		...region,
		text: undefined,
	}));
	const text = regions
		.filter((r) => isLayoutElementTextKind(r.kind))
		.sort((a, b) => b.score - a.score);
	for (const region of text) {
		if (visuals.some((v) => bboxCoveredBy(region.bbox, v.bbox) >= 0.5))
			continue;
		const item = byId.get(region.id);
		const source = layoutRegionSourceText(region);
		const block = paragraphBlock({ ...region, text: source }, item);
		if (!block.text?.trim()) return null;
		if (
			blocks.some(
				(b) =>
					b.text &&
					bboxIoU(b.bbox, block.bbox) > 0.6 &&
					compact(b.text) === compact(block.text ?? ""),
			)
		)
			continue;
		blocks.push(block);
	}
	// IR extraction can recover text outside all model boxes. Table cells
	// and plot labels are already part of a visual and must not be repeated.
	for (const item of items) {
		if (
			item.reflow?.origin !== "fallback" ||
			!reliable(item.bbox) ||
			blocks.some(
				(b) => b.id === item.id || bboxCoveredBy(item.bbox, b.bbox) > 0.6,
			)
		)
			continue;
		// The IR assigns recovered lines orders above 10000. Anchor them
		// next to the nearest preceding detection in the same column.
		const prev = regions
			.filter(
				({ bbox: b }) =>
					b.y < item.bbox.y &&
					b.x < item.bbox.x + item.bbox.w &&
					b.x + b.w > item.bbox.x,
			)
			.sort((a, b) => b.bbox.y - a.bbox.y)[0];
		const readingOrder = prev ? prev.readingOrder + 0.0001 : -1;
		blocks.push(paragraphBlock({ ...item, label: "text", readingOrder }, item));
	}
	if (!blocks.length || !coversText(blocks, runs, size)) return null;
	const ordered = documentReadingOrder(blocks) as ReaderBlock[];
	for (const host of merged) {
		const title = host.titleBbox;
		if (!title || host.kind === "formula") continue;
		const caption = ordered.find(
			(b) => b.text && bboxIoU(b.bbox, title) > 0.65,
		);
		const panels = ordered.filter(
			(b) => !b.text && bboxCoveredBy(b.bbox, host.bbox) > 0.8,
		);
		if (!caption || !panels.length) continue;
		ordered.splice(ordered.indexOf(caption), 1);
		const first = panels[0];
		const last = panels[panels.length - 1];
		ordered.splice(
			title.y < first.bbox.y
				? ordered.indexOf(first)
				: ordered.indexOf(last) + 1,
			0,
			caption,
		);
	}
	return ordered;
}
