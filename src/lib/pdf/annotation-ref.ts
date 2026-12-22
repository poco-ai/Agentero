/**
 * Resolve a paper-local annotation / visual-trace id for wiki `[[target@id]]`
 * links and `![[…]]` embeds.
 *
 * Sources (MVP):
 * - highlights / text notes: `marks/annotations.json` (EmbedPDF transfer)
 * - visual marks: `marks/<id>.json` with `kind: "visual"` (legacy `agent-trace`)
 *
 * Marks are stored under the paper folder. UI state is keyed by the open
 * PDF body view id, which differs from the NOTES companion tab — resolve
 * through the paper folder, not only the active tab id.
 */

import type { PdfAnnotationObject } from "@embedpdf/models";
import { loadPdfVisualTraceImage } from "@/lib/pdf/agent-trace/image";
import { readPdfVisualTraces } from "@/lib/pdf/agent-trace/io";
import {
	parsePdfVisualSessionTrace,
	traceMessagesForEmbed,
} from "@/lib/pdf/agent-trace/schema";
import type {
	PdfVisualTraceImage,
	PdfVisualTraceMessage,
} from "@/lib/pdf/agent-trace/types";
import {
	highlightColorOf,
	highlightQuoteOf,
	highlightViewFromObject,
	isTextMarkupObject,
	readAnnotationItems,
	textMarkupKindOf,
} from "@/lib/pdf/highlight/annotation-store";
import type { HighlightColor } from "@/lib/pdf/highlight/palette";
import type { PdfTextMarkupKind } from "@/lib/pdf/highlight/types";
import { normalizeSentenceKey } from "@/lib/pdf/layout/layout-sentences";
import { readMarkRaw } from "@/lib/pdf/selection/marks-io";
import type { PdfVisualNormalizedRect } from "@/lib/pdf-visual/types";

export type AnnotationRefKind = "highlight" | "visual" | "agent-trace";

export type AnnotationRefRect = {
	/** 0–1 relative to page box (top-down when from app marks). */
	x: number;
	y: number;
	w: number;
	h: number;
};

export type AnnotationRef = {
	kind: AnnotationRefKind;
	id: string;
	/** Absolute paper directory when known. */
	paperAbsPath: string;
	/** 1-based page. */
	page: number;
	/** Highlighted quote (highlights) or empty. */
	quote: string;
	/** User comment / visual-trace comment. */
	comment: string;
	color?: HighlightColor;
	/** Text-markup shape; highlights / legacy refs default to `highlight`. */
	shape?: PdfTextMarkupKind;
	/** Optional crop preview for visual traces. */
	image?: PdfVisualTraceImage;
	/** Normalized rects when known (for outline y matching). */
	rects?: AnnotationRefRect[];
	/** Visual-trace multi-turn transcript (read-only embed). */
	messages?: PdfVisualTraceMessage[];
};

/** Min y of rects (0–1), for outline location. */
export function annotationAnchorY(
	rects: AnnotationRefRect[] | undefined,
): number | undefined {
	if (!rects?.length) return undefined;
	let min = Number.POSITIVE_INFINITY;
	for (const r of rects) {
		if (Number.isFinite(r.y)) min = Math.min(min, r.y);
	}
	return Number.isFinite(min) ? min : undefined;
}

function rectsFromVisual(
	rects: PdfVisualNormalizedRect[],
): AnnotationRefRect[] {
	return rects.map((r) => ({ x: r.x, y: r.y, w: r.w, h: r.h }));
}

/** One list row for panels / `@` completion (disk or memory). */
export type PaperAnnotationSummary = {
	kind: AnnotationRefKind;
	id: string;
	page: number;
	quote: string;
	comment: string;
	color?: HighlightColor;
	/** Short text for alias / candidate label (already truncated). */
	preview: string;
};

/** Default max length for wikilink alias / completion labels. */
export const ANNOTATION_PREVIEW_MAX = 36;

/** Collapse whitespace and truncate for alias/candidate display. */
export function truncateAnnotationPreview(
	text: string,
	max = ANNOTATION_PREVIEW_MAX,
): string {
	const compact = text.replace(/\s+/g, " ").trim();
	if (!compact) return "";
	if (compact.length <= max) return compact;
	if (max <= 1) return "…";
	return `${compact.slice(0, Math.max(1, max - 1))}…`;
}

/**
 * Display alias: `Paper Title·truncated note`.
 * Falls back to preview-only or title-only when one side is empty.
 */
export function annotationWikilinkAlias(
	paperTitle: string | null | undefined,
	snippet: string | null | undefined,
	maxSnippet = ANNOTATION_PREVIEW_MAX,
): string | undefined {
	const title = paperTitle?.replace(/\s+/g, " ").trim() || "";
	const preview = truncateAnnotationPreview(snippet ?? "", maxSnippet);
	if (title && preview) return `${title}·${preview}`;
	if (title) return title;
	if (preview) return preview;
	return undefined;
}

/** Prefer comment, else quote, for alias/list preview body. */
export function annotationSnippet(input: {
	comment?: string | null;
	quote?: string | null;
}): string {
	return (input.comment?.trim() || input.quote?.trim() || "").trim();
}

function transferItemId(item: unknown): string | null {
	if (!item || typeof item !== "object") return null;
	const annotation = (item as { annotation?: unknown }).annotation;
	if (annotation && typeof annotation === "object") {
		const id = (annotation as { id?: unknown }).id;
		if (typeof id === "string" && id) return id;
	}
	const id = (item as { id?: unknown }).id;
	return typeof id === "string" && id ? id : null;
}

/**
 * Highlight color for a composer reference. A saved annotation id wins; otherwise
 * the quote (and page, when given) matches the note on disk.
 */
export function highlightColorFromItems(
	items: readonly unknown[],
	query: { id?: string; quote?: string; page?: number },
): HighlightColor | null {
	const quoteKey = query.quote ? normalizeSentenceKey(query.quote) : "";
	let quoteMatch: HighlightColor | null = null;
	for (const item of items) {
		if (!item || typeof item !== "object") continue;
		const annotation = (item as { annotation?: unknown }).annotation;
		if (!annotation || typeof annotation !== "object") continue;
		if (!isTextMarkupObject(annotation as PdfAnnotationObject)) continue;
		const color = highlightColorOf(
			annotation as Parameters<typeof highlightColorOf>[0],
		);
		const id = (annotation as { id?: string }).id;
		if (query.id && id === query.id) return color;
		if (!quoteKey) continue;
		const stored = highlightQuoteOf(
			annotation as Parameters<typeof highlightQuoteOf>[0],
		);
		if (normalizeSentenceKey(stored) !== quoteKey) continue;
		const page = ((annotation as { pageIndex?: number }).pageIndex ?? 0) + 1;
		if (query.page != null && page !== query.page) continue;
		quoteMatch = color;
	}
	return quoteMatch;
}

/** Look up one id under a paper folder (highlight or visual-trace). */
export async function lookupAnnotationRef(
	paperAbsPath: string,
	id: string,
	options?: { includeImage?: boolean },
): Promise<AnnotationRef | null> {
	if (!paperAbsPath || !id) return null;

	const items = await readAnnotationItems(paperAbsPath);
	for (const item of items) {
		const annotation = (item as { annotation?: unknown }).annotation;
		if (!annotation || typeof annotation !== "object") continue;
		const obj = annotation as {
			id?: string;
			pageIndex?: number;
			contents?: string;
		};
		if (obj.id !== id) continue;
		if (isTextMarkupObject(annotation as never)) {
			const hl = annotation as Parameters<typeof highlightQuoteOf>[0];
			const comment = obj.contents?.trim() ?? "";
			// PDF point coordinates cannot be normalized without page dimensions.
			return {
				kind: "highlight",
				id,
				paperAbsPath,
				page: (obj.pageIndex ?? 0) + 1,
				quote: highlightQuoteOf(hl),
				comment,
				color: highlightColorOf(hl),
				shape: textMarkupKindOf(hl),
			};
		}
		// Non-highlight annotation objects still jump by id if present.
		return {
			kind: "highlight",
			id,
			paperAbsPath,
			page: (obj.pageIndex ?? 0) + 1,
			quote: "",
			comment: obj.contents?.trim() ?? "",
		};
	}

	const raw = await readMarkRaw(paperAbsPath, id);
	const trace = parsePdfVisualSessionTrace(raw);
	if (trace && trace.id === id) {
		// Embed: note field vs conversation are separate; do not promote comment
		// into a synthetic "user" turn (see traceMessagesForEmbed).
		const messages = traceMessagesForEmbed(trace);
		const image = options?.includeImage
			? await loadPdfVisualTraceImage(paperAbsPath, trace.image)
			: null;
		return {
			kind: "visual",
			id,
			paperAbsPath,
			page: trace.page,
			quote: "",
			comment: trace.comment,
			...(image ? { image } : {}),
			rects: rectsFromVisual(trace.rects),
			...(messages.length ? { messages } : {}),
		};
	}

	// Id present in transfer under a different shape (id at top-level only).
	if (items.some((item) => transferItemId(item) === id)) {
		return {
			kind: "highlight",
			id,
			paperAbsPath,
			page: 1,
			quote: "",
			comment: "",
		};
	}

	return null;
}

/**
 * Load all linkable marks for a paper from disk (not the in-memory PDF tab store).
 * Use when the NOTES companion is focused and the PDF tab store is empty/unmounted.
 */
export async function listPaperAnnotationSummaries(
	paperAbsPath: string,
): Promise<PaperAnnotationSummary[]> {
	if (!paperAbsPath) return [];
	const out: PaperAnnotationSummary[] = [];
	const items = await readAnnotationItems(paperAbsPath);
	for (const item of items) {
		const annotation = (item as { annotation?: unknown }).annotation;
		if (!annotation || typeof annotation !== "object") continue;
		if (!isTextMarkupObject(annotation as never)) continue;
		const view = highlightViewFromObject(
			annotation as Parameters<typeof highlightViewFromObject>[0],
			paperAbsPath,
		);
		const snippet = annotationSnippet({
			comment: view.comment,
			quote: view.quote,
		});
		out.push({
			kind: "highlight",
			id: view.id,
			page: view.page,
			quote: view.quote,
			comment: view.comment ?? "",
			color: view.color as HighlightColor | undefined,
			preview: truncateAnnotationPreview(snippet) || view.id,
		});
	}
	const traces = await readPdfVisualTraces(paperAbsPath);
	for (const trace of traces) {
		const snippet = annotationSnippet({ comment: trace.comment });
		out.push({
			kind: "visual",
			id: trace.id,
			page: trace.page,
			quote: "",
			comment: trace.comment,
			preview: truncateAnnotationPreview(snippet) || trace.id,
		});
	}
	out.sort((a, b) => a.page - b.page || a.id.localeCompare(b.id));
	return out;
}
