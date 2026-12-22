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

function clampRegionBox(box: Box): Box | null {
	if (
		!box ||
		!Number.isFinite(box.x) ||
		!Number.isFinite(box.y) ||
		!Number.isFinite(box.w) ||
		!Number.isFinite(box.h) ||
		box.w <= 0 ||
		box.h <= 0 ||
		box.x < -0.03 ||
		box.y < -0.03 ||
		box.x + box.w > 1.03 ||
		box.y + box.h > 1.03
	) {
		return null;
	}
	const x1 = Math.max(0, Math.min(1, box.x));
	const y1 = Math.max(0, Math.min(1, box.y));
	const x2 = Math.max(0, Math.min(1, box.x + box.w));
	const y2 = Math.max(0, Math.min(1, box.y + box.h));
	const w = x2 - x1;
	const h = y2 - y1;
	if (!(w > 0 && h > 0)) return null;
	return { x: x1, y: y1, w, h };
}

function unionBoxes(a: Box, b: Box): Box {
	const x1 = Math.min(a.x, b.x);
	const y1 = Math.min(a.y, b.y);
	const x2 = Math.max(a.x + a.w, b.x + b.w);
	const y2 = Math.max(a.y + a.h, b.y + b.h);
	return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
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

function attachFormulaNumbers(
	visuals: PdfLayoutRegion[],
	equations: readonly PdfLayoutRegion[],
	rawFormulaNumbers: readonly PdfLayoutRegion[],
): PdfLayoutRegion[] {
	const candidateMap = new Map<string, PdfLayoutRegion>();
	for (const r of [...visuals, ...rawFormulaNumbers]) {
		if (r.kind !== "formula_number") continue;
		if (r.bbox.w >= 0.2 || r.bbox.h >= 0.1) continue;
		if (equations.some((eq) => bboxCoveredBy(r.bbox, eq.bbox) > 0.9)) continue;
		if (!candidateMap.has(r.id)) candidateMap.set(r.id, r);
	}
	const candidates = [...candidateMap.values()];
	const consumedIds = new Set<string>();
	const mergedVisuals = visuals.map((region) => {
		if (region.kind !== "formula" || region.titleBbox) return region;
		const f = region.bbox;
		const fCy = f.y + f.h / 2;
		let best: PdfLayoutRegion | null = null;
		let bestCost = Number.POSITIVE_INFINITY;
		for (const num of candidates) {
			if (consumedIds.has(num.id)) continue;
			const n = num.bbox;
			const nCy = n.y + n.h / 2;
			const vOverlap = Math.max(
				0,
				Math.min(f.y + f.h, n.y + n.h) - Math.max(f.y, n.y),
			);
			const vRatio = vOverlap / Math.max(1e-6, Math.min(f.h, n.h));
			const sameBand =
				vRatio >= 0.2 ||
				Math.abs(fCy - nCy) <= Math.max(f.h, n.h) * 0.5 + 0.015;
			if (!sameBand) continue;
			if (f.x + f.w <= 0.52 && n.x >= 0.52) continue;
			if (f.x >= 0.48 && n.x + n.w <= 0.48) continue;
			let hGap = 0;
			if (n.x >= f.x + f.w) {
				hGap = n.x - (f.x + f.w);
				if (hGap > 0.35) continue;
			} else if (n.x + n.w <= f.x) {
				hGap = f.x - (n.x + n.w);
				if (hGap > 0.25) continue;
			}
			const cost = Math.abs(fCy - nCy) * 2 + hGap;
			if (cost < bestCost) {
				bestCost = cost;
				best = num;
			}
		}
		if (!best) return region;
		consumedIds.add(best.id);
		const expanded = unionBoxes(f, best.bbox);
		for (const num of candidates) {
			if (bboxCoveredBy(num.bbox, expanded) > 0.8) consumedIds.add(num.id);
		}
		return {
			...region,
			bbox: expanded,
			titleBbox: best.bbox,
			readingOrder: Math.min(region.readingOrder, best.readingOrder),
		};
	});
	return mergedVisuals.filter(
		(r) => !(r.kind === "formula_number" && consumedIds.has(r.id)),
	);
}

// Crop raw panels, never the caption-expanded figure bounds. A merged
// equation, on the other hand, should keep its original equation number.
function visualBlocks(
	raw: PdfLayoutRegion[],
	merged: readonly PdfLayoutRegion[],
	rawFormulaNumbers: readonly PdfLayoutRegion[],
) {
	// The gallery renumbers merged equations from zero. Use the original
	// equation's order when interleaving a numbered crop with raw text.
	const equations: PdfLayoutRegion[] = [];
	for (const r of merged) {
		if (r.kind !== "formula" || !r.titleBbox) continue;
		const bbox = clampRegionBox(r.bbox);
		if (!bbox) continue;
		const parts = raw.filter(
			(rawRegion) =>
				(rawRegion.kind === "formula" || rawRegion.kind === "formula_number") &&
				!isInlineFormulaLabel(rawRegion.label) &&
				bboxCoveredBy(rawRegion.bbox, bbox) > 0.9,
		);
		equations.push(
			parts.length
				? {
						...r,
						bbox,
						readingOrder: Math.min(...parts.map((p) => p.readingOrder)),
					}
				: { ...r, bbox },
		);
	}
	const visuals = attachFormulaNumbers(
		raw.filter(
			(r) =>
				isLayoutVisualKind(r.kind) &&
				!isInlineFormulaLabel(r.label) &&
				!equations.some((eq) => bboxCoveredBy(r.bbox, eq.bbox) > 0.9),
		),
		equations,
		rawFormulaNumbers,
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

function stripUnresolvedTokens(value: string, paragraph?: Paragraph): string {
	if (!value.includes("⟪")) return value;
	let stripped = false;
	const cleaned = value.replace(
		/⟪(F|S|\/S)(\d+)⟫/gu,
		(full, kind: string, id: string) => {
			const resolved =
				kind === "F"
					? Boolean(paragraph?.formulas.some((f) => f.id === id))
					: Boolean(paragraph?.styles[id]);
			if (resolved) return full;
			stripped = true;
			return "";
		},
	);
	return stripped ? cleaned.replace(/[ \t]{2,}/gu, " ").trim() : cleaned;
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
			? region.text || stripUnresolvedTokens(source, paragraph)
			: item?.raw || region.text || source);
	const rawTranslation =
		item?.status === "done" ? item.translated?.trim() : undefined;
	const resolvedTranslation = rawTranslation
		? stripUnresolvedTokens(rawTranslation, paragraph)
		: undefined;
	return {
		...region,
		text,
		paragraph,
		translation: resolvedTranslation || undefined,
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
const EQUATION_NUMBER_RE = /^\(\s*\d+(?:\.\d+)*[a-z]?\s*\)$/iu;
const PAGE_NUMBER_RE = /^(?:p(?:age)?)?\d+(?:of\d+)?$/iu;
const MARGIN_BOILERPLATE_RE =
	/\b(?:arxiv|preprint|under review|published|accepted|presented|conference|workshop|symposium|proceedings|journal|iclr|icml|neurips|nips|cvpr|iccv|eccv|acl|emnlp|naacl|aaai|ijcai|ieee|acm|springer|elsevier|copyright)\b/iu;
const TEXT_PAD = 0.005;
const VISUAL_PAD = 0.012;
const VISUAL_COVER_MIN = 0.25;
const MAX_UNCOVERED_PROSE_CHARS = 40;
const MAX_UNCOVERED_PROSE_RATIO = 0.12;
const MIN_TEXTLESS_PROSE_CHARS = 80;

function padBox(bbox: Box, pad = TEXT_PAD): Box {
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

function normalizeRunText(rawTrimmed: string): string {
	return rawTrimmed
		.replace(/\u00AD/gu, "")
		.replace(/(\p{Ll})[-\u2010-\u2013]\s+(\p{Ll})/gu, "$1$2")
		.replace(/(\p{Ll})[-\u2010-\u2013]$/u, "$1")
		.trim();
}

function isMarginNoise(
	box: Box,
	rawTrimmed: string,
	normalized: string,
	compactText: string,
): boolean {
	if (
		(box.x < 0.045 && box.x + box.w < 0.14) ||
		(box.x + box.w > 0.955 && box.x > 0.86)
	) {
		return true;
	}
	if (box.y < 0.06 || box.y > 0.92) {
		if (
			PAGE_NUMBER_RE.test(compactText) ||
			MARGIN_BOILERPLATE_RE.test(normalized) ||
			(rawTrimmed.length <= 80 && box.h <= 0.04)
		) {
			return true;
		}
	}
	return false;
}

// PDFium returns line fragments, sometimes split at font or column boundaries.
// Check both location and content so a large but truncated OCR box can't
// silently swallow a paragraph, while tolerating isolated inline math symbols,
// superscripts/markers, line-break hyphens, headers/footers, and tight visual edges.
function coversText(
	blocks: ReaderBlock[],
	runs: readonly PageTextRect[],
	size: { width: number; height: number },
) {
	if (!(size.width > 0 && size.height > 0)) return false;
	const sources = blocks.map((block) =>
		compact(
			`${block.paragraph?.source ?? ""} ${(block.text ?? "").replace(/⟪(?:F|\/?S)\d+⟫/gu, " ")}`,
		),
	);
	const textPaddedBoxes = blocks.map((b) =>
		b.text ? padBox(b.bbox, TEXT_PAD) : null,
	);
	const visualPaddedBoxes = blocks.map((b) =>
		!b.text ? padBox(b.bbox, VISUAL_PAD) : null,
	);
	let totalProseChars = 0;
	let uncoveredProseChars = 0;
	for (const { rect, content } of runs) {
		const rawTrimmed = content.normalize("NFKC").trim();
		if (!rawTrimmed || EQUATION_NUMBER_RE.test(rawTrimmed)) continue;
		const normalized = normalizeRunText(rawTrimmed);
		const text = compact(normalized);
		if (!text) continue;
		const box = {
			x: rect.origin.x / size.width,
			y: rect.origin.y / size.height,
			w: rect.size.width / size.width,
			h: rect.size.height / size.height,
		};
		if (!(box.w > 0 && box.h > 0)) continue;
		if (isMarginNoise(box, rawTrimmed, normalized, text)) continue;
		if (text.length <= 2 && !CJK_CHAR.test(text)) continue;
		if (
			visualPaddedBoxes.some(
				(padded) => padded && bboxCoveredBy(box, padded) >= VISUAL_COVER_MIN,
			)
		) {
			continue;
		}
		if (text.length < 4 && !CJK_CHAR.test(text)) continue;
		totalProseChars += text.length;
		const textOverlaps: number[] = [];
		for (let i = 0; i < textPaddedBoxes.length; i++) {
			const padded = textPaddedBoxes[i];
			if (padded && bboxCoveredBy(box, padded) > 0.1) textOverlaps.push(i);
		}
		if (!textOverlaps.length) {
			uncoveredProseChars += text.length;
			continue;
		}
		const nearby = textOverlaps.map((i) => sources[i]).join("");
		if (nearby.includes(text)) continue;
		const words = normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
		let runUncovered = 0;
		for (const word of words) {
			const lower = word.toLowerCase();
			if (nearby.includes(lower)) continue;
			if (lower.length <= 2 && !CJK_CHAR.test(lower)) continue;
			if (unmatchedMarkerChars(lower, nearby) !== null) continue;
			runUncovered += lower.length;
		}
		uncoveredProseChars += runUncovered;
	}
	if (
		blocks.filter((b) => b.text).length === 0 &&
		totalProseChars >= MIN_TEXTLESS_PROSE_CHARS
	) {
		return false;
	}
	if (
		uncoveredProseChars >= MAX_UNCOVERED_PROSE_CHARS &&
		uncoveredProseChars / Math.max(1, totalProseChars) >
			MAX_UNCOVERED_PROSE_RATIO
	) {
		return false;
	}
	return true;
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
	const regions: PdfLayoutRegion[] = [];
	const rawFormulaNumbers: PdfLayoutRegion[] = [];
	for (const r of raw) {
		const bbox = clampRegionBox(r.bbox);
		if (!bbox) continue;
		const normalized = bbox === r.bbox ? r : { ...r, bbox };
		if (normalized.kind === "formula_number" && normalized.score >= 0.15) {
			rawFormulaNumbers.push(normalized);
		}
		if (normalized.score >= LAYOUT_SIDEBAR_MIN_SCORE) {
			regions.push(normalized);
		}
	}
	if (!regions.length) return null;
	const visuals = visualBlocks(regions, merged, rawFormulaNumbers);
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
		if (!block.text?.trim()) continue;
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
		if (item.reflow?.origin !== "fallback") continue;
		const bbox = clampRegionBox(item.bbox);
		if (
			!bbox ||
			blocks.some((b) => b.id === item.id || bboxCoveredBy(bbox, b.bbox) > 0.6)
		)
			continue;
		// The IR assigns recovered lines orders above 10000. Anchor them
		// next to the nearest preceding detection in the same column.
		const prev = regions
			.filter(
				({ bbox: b }) =>
					b.y < bbox.y && b.x < bbox.x + bbox.w && b.x + b.w > bbox.x,
			)
			.sort((a, b) => b.bbox.y - a.bbox.y)[0];
		const readingOrder = prev ? prev.readingOrder + 0.0001 : -1;
		const block = paragraphBlock(
			{ ...item, bbox, label: "text", readingOrder },
			item,
		);
		if (!block.text?.trim()) continue;
		blocks.push(block);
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
