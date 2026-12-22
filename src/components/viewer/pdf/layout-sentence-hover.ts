/**
 * Sentence under the layout-element pointer.
 * Subscribers paint DOM. Pointer moves do not render the page tree.
 * Source and translation panes share one catalog keyed by paper scope.
 * An empty publish from either pane does not erase the other's sentence pairs.
 */

import type { PdfEngine, Rect } from "@embedpdf/models";
import {
	type ElementSentenceHit,
	type ElementSentenceMember,
	elementSentenceAtPoint,
	indexSentenceMembers,
	mergeSentenceItems,
	type SentenceFractionRect,
	type SentenceItem,
	sentenceItemsUnderPoint,
	sourceSentenceHoverBands,
} from "@/lib/pdf/layout/element-sentence";
import { pointInBbox } from "@/lib/pdf/layout/hit-test";
import {
	reflowSentenceGlyphRects,
	sentenceGlyphRects,
} from "@/lib/pdf/layout/layout-sentence-selection";
import {
	layoutSentenceScope,
	setLayoutSentenceScopeLookup,
} from "@/lib/pdf/layout/store";
import {
	getTranslatedLinkSource,
	subscribeTranslatedLinkSource,
} from "@/lib/pdf/layout/translated-link-source";
import type { GlyphRun } from "@/lib/pdf/layout/translated-links";
import type { Paragraph, ParagraphLayout } from "@/lib/pdf/reflow/types";
import {
	pageSelectionInkRects,
	selectionGlyphInkRect,
} from "@/lib/pdf/selection-appearance";
import { pdfTranslationSourceId } from "@/lib/workspace/viewer/pdf-document-surface";

setLayoutSentenceScopeLookup(pdfTranslationSourceId);

export type LayoutSentenceMember = ElementSentenceMember & {
	rects: SentenceFractionRect[];
};

export type LayoutSentenceHover = Omit<ElementSentenceHit, "members"> & {
	docId: string;
	regionId: string;
	pageIndex: number;
	members: LayoutSentenceMember[];
};

type CatalogItem = SentenceItem & {
	reflow?: Paragraph;
	reflowLayout?: ParagraphLayout;
	bbox: { x: number; y: number; w: number; h: number };
	source: string;
	raw?: string;
	translated?: string;
};

/** Blocks on one page of the shared paper catalog, including reflow placement. */
export function layoutSentenceCatalogItems(
	docId: string,
	pageIndex: number,
): readonly CatalogItem[] {
	return pageItems(layoutSentenceScope(docId), pageIndex);
}

type GlyphDocument = {
	pages: { size: { width: number; height: number } }[];
};

type GlyphSource = {
	docId: string;
	engine: PdfEngine;
	getDocument: () => GlyphDocument | null;
};

type PointerQuery = {
	docId: string;
	regionId: string;
	pageIndex: number;
	x: number;
	y: number;
	span?: { itemId: string; sentenceIndex: number } | null;
	elementSelection?: boolean;
};

type CatalogSlot = { scope: string; items: CatalogItem[] };

let hover: LayoutSentenceHover | null = null;
let held: LayoutSentenceHover | null = null;
let lastQuery: PointerQuery | null = null;
let lastSample: PointerQuery | null = null;
let suppressed = false;
const sources = new Map<string, GlyphSource>();

const slots = new Map<string, CatalogSlot>();
const sourceInk = new Map<string, Map<number, SentenceFractionRect[]>>();
const sourceGlyphs = new Map<
	string,
	Map<number, { text: string; rect: Rect }[]>
>();
const generationByScope = new Map<string, number>();
const glyphs = new Map<string, readonly (readonly SentenceFractionRect[])[]>();
const inflight = new Set<string>();
const listeners = new Map<() => void, { docId: string; pageIndex: number }>();

type CatalogPage = {
	items: CatalogItem[];
	reflowReady?: boolean;
	adopted?: {
		published: readonly GlyphRun[] | undefined;
		exact: readonly { text: string; rect: Rect }[] | undefined;
	};
};
type SentenceCatalog = {
	items: CatalogItem[];
	pages: Map<number, CatalogPage>;
	chains?: ReturnType<typeof indexSentenceMembers>;
};
const catalogCache = new Map<string, SentenceCatalog>();
const lineRectCache = new Map<string, Map<number, SentenceFractionRect[]>>();
const sentenceBandCache = new WeakMap<
	readonly (readonly SentenceFractionRect[])[],
	{ lines: readonly SentenceFractionRect[]; bands: SentenceFractionRect[][] }
>();
const EMPTY_LINE_RECTS: readonly SentenceFractionRect[] = [];

function invalidateCatalog(scope: string): void {
	catalogCache.delete(scope);
	lineRectCache.delete(scope);
}

function glyphKey(scope: string, item: CatalogItem): string {
	const quotes =
		item.sentences?.map((sentence) => sentence.quote).join("\u0001") ?? "";
	return `${scope}:${item.id}:${quotes}`;
}

function scopeGeneration(scope: string): number {
	return generationByScope.get(scope) ?? 0;
}

function bumpScope(scope: string): void {
	invalidateCatalog(scope);
	generationByScope.set(scope, scopeGeneration(scope) + 1);
	for (const key of inflight) {
		if (key.startsWith(`${scope}:`)) inflight.delete(key);
	}
	for (const key of glyphs.keys()) {
		if (key.startsWith(`${scope}:`)) glyphs.delete(key);
	}
}

function scopeStillPublished(scope: string): boolean {
	for (const slot of slots.values()) {
		if (slot.scope === scope) return true;
	}
	return false;
}

function catalogFor(scope: string): SentenceCatalog {
	const cached = catalogCache.get(scope);
	if (cached) return cached;
	const groups: CatalogItem[][] = [];
	for (const slot of slots.values()) {
		if (slot.scope === scope) groups.push(slot.items);
	}
	const paired = new Map<number, string[]>();
	for (const group of groups) {
		for (const item of group) {
			if (!item.sentences?.some((s) => s.translated.trim())) continue;
			const quotes = paired.get(item.pageIndex) ?? [];
			for (const sentence of item.sentences)
				quotes.push(sentence.quote.replace(/\s+/g, " "));
			paired.set(item.pageIndex, quotes);
		}
	}
	const items = mergeSentenceItems(groups).filter((item) => {
		const quotes = paired.get(item.pageIndex);
		if (!quotes || item.sentences?.some((s) => s.translated.trim()))
			return true;
		const source = item.source.replace(/\s+/g, " ");
		return !quotes.some((quote) => source.includes(quote));
	});
	const pages = new Map<number, CatalogPage>();
	for (const item of items) {
		const page = pages.get(item.pageIndex);
		if (page) page.items.push(item);
		else pages.set(item.pageIndex, { items: [item] });
	}
	const catalog = { items, pages };
	catalogCache.set(scope, catalog);
	return catalog;
}

function pageItems(scope: string, pageIndex: number) {
	return catalogFor(scope).pages.get(pageIndex)?.items ?? [];
}

function mountedPages(query: PointerQuery) {
	const scope = layoutSentenceScope(query.docId);
	const pages = new Set([query.pageIndex]);
	for (const page of listeners.values()) {
		if (layoutSentenceScope(page.docId) === scope) pages.add(page.pageIndex);
	}
	return pages;
}

function notify(): void {
	for (const listener of listeners.keys()) listener();
}

function sameHover(
	a: LayoutSentenceHover | null,
	b: LayoutSentenceHover | null,
): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	if (
		a.docId !== b.docId ||
		a.regionId !== b.regionId ||
		a.pageIndex !== b.pageIndex ||
		a.key !== b.key
	) {
		return false;
	}
	if (
		!rectListSame(a.rects, b.rects) ||
		a.members.length !== b.members.length
	) {
		return false;
	}
	for (let index = 0; index < a.members.length; index++) {
		const left = a.members[index];
		const right = b.members[index];
		if (
			!left ||
			!right ||
			left.itemId !== right.itemId ||
			left.sentenceIndex !== right.sentenceIndex
		) {
			return false;
		}
		if (!rectListSame(left.rects, right.rects)) return false;
	}
	return true;
}

function rectListSame(
	left: readonly SentenceFractionRect[],
	right: readonly SentenceFractionRect[],
): boolean {
	if (left.length !== right.length) return false;
	for (let index = 0; index < left.length; index++) {
		const a = left[index];
		const b = right[index];
		if (!a || !b) return false;
		if (a.x !== b.x || a.y !== b.y || a.w !== b.w || a.h !== b.h) return false;
	}
	return true;
}

function publish(next: LayoutSentenceHover | null): void {
	if (held) return;
	if (sameHover(hover, next)) return;
	hover = next;
	notify();
}

export function layoutSentenceHover(): LayoutSentenceHover | null {
	return held ?? hover;
}

export function layoutSentencePointerHover(): LayoutSentenceHover | null {
	return hover;
}

export function subscribeLayoutSentenceHover(
	docId: string,
	pageIndex: number,
	listener: () => void,
): () => void {
	listeners.set(listener, { docId, pageIndex });
	// A virtualized partner page can enter the buffer without another pointer move.
	if (
		lastQuery &&
		hover &&
		layoutSentenceScope(lastQuery.docId) === layoutSentenceScope(docId) &&
		hover.members.some((m) => m.pageIndex === pageIndex && !m.rects.length)
	)
		applyPointer(lastQuery);
	return () => listeners.delete(listener);
}

export function bindLayoutSentenceGlyphs(next: GlyphSource): () => void {
	const scope = layoutSentenceScope(next.docId);
	sources.set(scope, next);
	if (
		lastQuery &&
		!suppressed &&
		layoutSentenceScope(lastQuery.docId) === scope
	)
		applyPointer(lastQuery);
	return () => {
		if (sources.get(scope) !== next) return;
		sources.delete(scope);
		sourceInk.delete(scope);
		sourceGlyphs.delete(scope);
		invalidateCatalog(scope);
		if (!scopeStillPublished(scope)) bumpScope(scope);
	};
}

/** Full paragraph ink establishes stable vertical bounds for every sentence slice. */
export function layoutSentenceLineRects(
	docId: string,
	pageIndex: number,
): SentenceFractionRect[] {
	const scope = layoutSentenceScope(docId);
	const cachedInk = sourceInk.get(scope)?.get(pageIndex);
	if (cachedInk?.length) return cachedInk;
	const cachedLines = lineRectCache.get(scope)?.get(pageIndex);
	if (cachedLines) return cachedLines;
	const rects = pageItems(scope, pageIndex).flatMap((item) => {
		if (!item.reflow || !item.bbox.w || !item.bbox.h) return [];
		const width = item.reflow.box.w / item.bbox.w;
		const height = item.reflow.box.h / item.bbox.h;
		return item.reflow.characters
			.filter((char) => char.text.trim())
			.map((char) => ({
				x: char.visualBox.x / width,
				y: char.visualBox.y / height,
				w: char.visualBox.w / width,
				h: char.visualBox.h / height,
			}));
	});
	const pages =
		lineRectCache.get(scope) ?? new Map<number, SentenceFractionRect[]>();
	pages.set(pageIndex, rects);
	lineRectCache.set(scope, pages);
	return rects;
}

export function publishLayoutSentenceCatalog(
	docId: string,
	items: readonly CatalogItem[],
): void {
	const scope = layoutSentenceScope(docId);
	const previous = slots.get(docId);
	invalidateCatalog(scope);
	if (previous && previous.scope !== scope) invalidateCatalog(previous.scope);
	const nextItems = items.filter((item) => (item.sentences?.length ?? 0) > 0);
	if (nextItems.length === 0) slots.delete(docId);
	else slots.set(docId, { scope, items: nextItems });
	if (
		previous &&
		previous.scope !== scope &&
		!scopeStillPublished(previous.scope)
	) {
		bumpScope(previous.scope);
	}
	if (!scopeStillPublished(scope) && !sources.has(scope)) bumpScope(scope);
	const merged = catalogFor(scope).items;
	if (
		hover &&
		layoutSentenceScope(hover.docId) === scope &&
		!merged.some((item) =>
			hover?.members.some((member) => member.itemId === item.id),
		)
	) {
		publish(null);
	}
	notify();
	if (
		lastQuery &&
		!suppressed &&
		layoutSentenceScope(lastQuery.docId) === scope
	) {
		applyPointer(lastQuery);
	}
}

function glyphsFor(
	scope: string,
	pageIndex: number,
	point?: { x: number; y: number },
): Map<string, readonly (readonly SentenceFractionRect[])[]> {
	const map = new Map<string, readonly (readonly SentenceFractionRect[])[]>();
	// An estimated run can put the pointer on the wrong side of a sentence
	// boundary. Wait for the pending character read before offering that hit.
	const awaitingGlyphs =
		!sourceGlyphs.get(scope)?.has(pageIndex) &&
		inflight.has(`${scope}:${pageIndex}:${scopeGeneration(scope)}`);
	const pageLines = layoutSentenceLineRects(scope, pageIndex);
	const lines = pageLines.length ? pageLines : EMPTY_LINE_RECTS;
	const items = point
		? sentenceItemsUnderPoint(
				pageItems(scope, pageIndex),
				pageIndex,
				point.x,
				point.y,
			)
		: pageItems(scope, pageIndex);
	for (const item of items) {
		if (awaitingGlyphs && !item.reflow) continue;
		const cached = glyphs.get(glyphKey(scope, item));
		if (!cached) continue;
		let entry = sentenceBandCache.get(cached);
		if (!entry || entry.lines !== lines) {
			entry = {
				lines,
				bands: cached.map((rects) =>
					sourceSentenceHoverBands(
						rects,
						1000,
						1000,
						lines.length ? lines : undefined,
						0,
					),
				),
			};
			sentenceBandCache.set(cached, entry);
		}
		map.set(item.id, entry.bands);
	}
	return map;
}

function rectsHaveBoxes(
	rects: readonly (readonly SentenceFractionRect[])[],
): boolean {
	return rects.some((list) => list.length > 0);
}

/**
 * The source viewer already reads page text for link ink. Those runs are page
 * fractions of the English glyphs, which is the same space as a layout bbox.
 * Adopting them lets either pane resolve a sentence without a second PDFium
 * read. A later non-empty read replaces an empty cache.
 */
function adoptPublishedRuns(scope: string, pageIndex: number): boolean {
	const published =
		getTranslatedLinkSource(scope).glyphRunsByPage.get(pageIndex);
	const exact = sourceGlyphs.get(scope)?.get(pageIndex);
	if (!published?.length && !exact?.length) return false;
	const catalog = catalogFor(scope).pages.get(pageIndex);
	if (!catalog) return false;
	// An unsuccessful alignment is final for these inputs. A new catalog,
	// published run array or exact geometry must still retry it.
	if (
		catalog.adopted &&
		catalog.adopted.published === published &&
		catalog.adopted.exact === exact
	)
		return false;
	catalog.adopted = { published, exact };
	const items = catalog.items.filter(
		(item) => !rectsHaveBoxes(glyphs.get(glyphKey(scope, item)) ?? []),
	);
	if (!items.length) return false;
	// Keep exact endpoints when the catalog changes after a page has been read.
	const page = sources.get(scope)?.getDocument()?.pages[pageIndex];
	const width = page?.size.width || 1000;
	const height = page?.size.height || 1000;
	const runs = (published ?? []).map((glyph) => ({
		text: glyph.text,
		rect: {
			origin: { x: glyph.box.x * width, y: glyph.box.y * height },
			size: { width: glyph.box.w * width, height: glyph.box.h * height },
		},
	}));
	let changed = false;
	for (const item of items) {
		const rects = sentenceGlyphRects({
			sentences: item.sentences ?? [],
			raw: item.raw,
			source: item.source,
			runs,
			glyphs: page ? exact : undefined,
			pageWidth: width,
			pageHeight: height,
			bbox: item.bbox,
		});
		glyphs.set(glyphKey(scope, item), rects);
		if (rectsHaveBoxes(rects)) changed = true;
	}
	return changed;
}

function adoptReflowGlyphs(scope: string, pageIndex: number): void {
	const page = catalogFor(scope).pages.get(pageIndex);
	if (!page || page.reflowReady) return;
	page.reflowReady = true;
	for (const item of page.items) {
		if (!item.reflow || item.bbox.w <= 0 || item.bbox.h <= 0) continue;
		const key = glyphKey(scope, item);
		if (rectsHaveBoxes(glyphs.get(key) ?? [])) continue;
		const width = item.reflow.box.w / item.bbox.w;
		const height = item.reflow.box.h / item.bbox.h;
		if (!(width > 0) || !(height > 0)) continue;
		const rects = reflowSentenceGlyphRects(item).map((sentence) =>
			sentence.map((rect) => ({
				x: rect.origin.x / width,
				y: rect.origin.y / height,
				w: rect.size.width / width,
				h: rect.size.height / height,
			})),
		);
		if (rectsHaveBoxes(rects)) glyphs.set(key, rects);
	}
}

export function primeLayoutSentenceGlyphs(
	pageIndex: number,
	documentId: string,
): void {
	const scope = layoutSentenceScope(documentId);
	const source = sources.get(scope);
	if (!source) return;
	const captured = scopeGeneration(scope);
	const flight = `${scope}:${pageIndex}:${captured}`;
	if (inflight.has(flight)) return;
	const onPage = pageItems(scope, pageIndex);
	if (onPage.length === 0) return;
	const items = onPage.filter((item) => !glyphs.has(glyphKey(scope, item)));
	if (items.length === 0 && sourceGlyphs.get(scope)?.has(pageIndex)) return;
	const engine = source.engine;
	const document = source.getDocument();
	const page = document?.pages[pageIndex];
	if (!document || !page || page.size.width <= 0 || page.size.height <= 0)
		return;
	inflight.add(flight);
	void (async () => {
		let runs: { text: string; rect: Rect }[] = [];
		try {
			const pageRuns = await engine
				.getPageTextRuns(
					document as Parameters<PdfEngine["getPageTextRuns"]>[0],
					page as Parameters<PdfEngine["getPageTextRuns"]>[1],
				)
				.toPromise();
			runs = (pageRuns?.runs ?? []).map((run) => ({
				text: run.text ?? "",
				rect: run.rect,
			}));
		} catch {
			runs = [];
		}
		if (captured !== scopeGeneration(scope) || sources.get(scope) !== source) {
			return;
		}

		for (const item of items) {
			const key = glyphKey(scope, item);
			if (rectsHaveBoxes(glyphs.get(key) ?? [])) continue;
			const rects = item.sentences?.length
				? sentenceGlyphRects({
						sentences: item.sentences,
						raw: item.raw,
						source: item.source,
						runs,
						pageWidth: page.size.width,
						pageHeight: page.size.height,
						bbox: item.bbox,
					})
				: [];
			glyphs.set(key, rects);
		}
		if (
			lastQuery &&
			!suppressed &&
			layoutSentenceScope(lastQuery.docId) === scope
		) {
			applyPointer(lastQuery);
		} else notify();
		// Text-run bounds include font leading. Only glyph ink defines the line tint.
		if (!sourceGlyphs.get(scope)?.has(pageIndex)) {
			try {
				const geometry = await engine
					.getPageGeometry(
						document as Parameters<PdfEngine["getPageGeometry"]>[0],
						page as Parameters<PdfEngine["getPageGeometry"]>[1],
					)
					.toPromise();
				if (
					captured !== scopeGeneration(scope) ||
					sources.get(scope) !== source
				)
					return;
				const inkPages =
					sourceInk.get(scope) ?? new Map<number, SentenceFractionRect[]>();
				inkPages.set(
					pageIndex,
					pageSelectionInkRects(geometry).map((rect) => ({
						x: rect.origin.x / page.size.width,
						y: rect.origin.y / page.size.height,
						w: rect.size.width / page.size.width,
						h: rect.size.height / page.size.height,
					})),
				);
				sourceInk.set(scope, inkPages);
				const indexed = geometry.runs.flatMap((run) =>
					run.glyphs.map((glyph, offset) => ({
						glyph,
						index: run.charStart + offset,
					})),
				);
				const characters = await engine
					.getTextSlices(
						document as Parameters<PdfEngine["getTextSlices"]>[0],
						indexed.map(({ index }) => ({
							pageIndex,
							charIndex: index,
							charCount: 1,
							rawCharacters: true,
						})),
					)
					.toPromise();
				if (
					captured !== scopeGeneration(scope) ||
					sources.get(scope) !== source
				)
					return;
				const exact = indexed.flatMap(({ glyph }, index) => {
					const rect = selectionGlyphInkRect(glyph);
					const text = characters[index] ?? "";
					return rect && text ? [{ text, rect }] : [];
				});
				const pages =
					sourceGlyphs.get(scope) ??
					new Map<number, { text: string; rect: Rect }[]>();
				pages.set(pageIndex, exact);
				sourceGlyphs.set(scope, pages);
				for (const item of pageItems(scope, pageIndex).filter(
					(item) => !item.reflow,
				)) {
					glyphs.set(
						glyphKey(scope, item),
						sentenceGlyphRects({
							sentences: item.sentences ?? [],
							raw: item.raw,
							source: item.source,
							runs,
							glyphs: exact,
							pageWidth: page.size.width,
							pageHeight: page.size.height,
							bbox: item.bbox,
						}),
					);
				}
			} catch {
				if (
					captured !== scopeGeneration(scope) ||
					sources.get(scope) !== source
				)
					return;
				const inkPages =
					sourceInk.get(scope) ?? new Map<number, SentenceFractionRect[]>();
				inkPages.set(pageIndex, []);
				sourceInk.set(scope, inkPages);
				const pages =
					sourceGlyphs.get(scope) ??
					new Map<number, { text: string; rect: Rect }[]>();
				pages.set(pageIndex, []);
				sourceGlyphs.set(scope, pages);
			}
		}
		if (
			lastQuery &&
			!suppressed &&
			layoutSentenceScope(lastQuery.docId) === scope
		) {
			applyPointer(lastQuery);
		} else notify();
	})().finally(() => {
		inflight.delete(flight);
	});
}

function hoveredMembers(
	query: PointerQuery,
	hit: ElementSentenceHit,
	activate: boolean,
) {
	const scope = layoutSentenceScope(query.docId);
	// Hover only needs pages that can paint. An explicit activation still
	// prepares the full chain for the cross-page selection toolbar.
	const pages = activate ? null : mountedPages(query);
	const pageMaps = new Map<number, ReturnType<typeof glyphsFor>>();
	return hit.members.map((member) => {
		const { pageIndex } = member;
		if (pages && !pages.has(pageIndex)) return { ...member, rects: [] };
		let map = pageMaps.get(pageIndex);
		if (!map) {
			adoptReflowGlyphs(scope, pageIndex);
			adoptPublishedRuns(scope, pageIndex);
			map = glyphsFor(scope, pageIndex);
			pageMaps.set(pageIndex, map);
		}
		const rects = map.get(member.itemId)?.[member.sentenceIndex] ?? [];
		if (!rects.length) primeLayoutSentenceGlyphs(pageIndex, query.docId);
		return { ...member, rects: [...rects] };
	});
}

/** One text line, in page fractions. A sample that lands just outside still counts. */
const SENTENCE_LOOKBACK = 0.02;

function pointerInCurrentSentence(query: PointerQuery): boolean {
	if (!hover || held || suppressed) return false;
	if (hover.docId !== query.docId || hover.regionId !== query.regionId) {
		return false;
	}
	if (query.span) {
		return hover.members.some(
			(member) =>
				member.pageIndex === query.pageIndex &&
				member.itemId === query.span?.itemId &&
				member.sentenceIndex === query.span.sentenceIndex,
		);
	}
	if (
		hover.pageIndex === query.pageIndex &&
		hover.rects.some((rect) => pointInBbox(query.x, query.y, rect))
	) {
		return true;
	}
	return hover.members.some(
		(member) =>
			member.pageIndex === query.pageIndex &&
			member.rects.some((rect) => pointInBbox(query.x, query.y, rect)),
	);
}

/**
 * Points within one line back along this move, then the pointer itself.
 * The caller tries the pointer first. A miss can still light the block the
 * frame just crossed. Landing on the next block does not replay the ones
 * in between.
 */
function samplesNearPointer(query: PointerQuery): PointerQuery[] {
	const previous = lastSample;
	if (
		query.span ||
		!previous ||
		layoutSentenceScope(previous.docId) !== layoutSentenceScope(query.docId) ||
		previous.pageIndex !== query.pageIndex
	) {
		return [query];
	}
	const dx = query.x - previous.x;
	const dy = query.y - previous.y;
	const dist = Math.hypot(dx, dy);
	if (dist <= 0.012) return [query];
	const reach = Math.min(dist, SENTENCE_LOOKBACK);
	const steps = Math.min(3, Math.ceil(reach / 0.01));
	const samples: PointerQuery[] = [];
	for (let step = steps; step >= 1; step--) {
		const scale = (reach * step) / dist;
		samples.push({
			...query,
			x: query.x - dx * scale,
			y: query.y - dy * scale,
			span: null,
		});
	}
	samples.push(query);
	return samples;
}

function locateSentence(scope: string, query: PointerQuery) {
	const catalog = catalogFor(scope);
	catalog.chains ??= indexSentenceMembers(catalog.items);
	return elementSentenceAtPoint({
		items: pageItems(scope, query.pageIndex),
		chains: catalog.chains,
		glyphs: glyphsFor(scope, query.pageIndex, {
			x: query.x,
			y: query.y,
		}),
		regionId: query.regionId,
		pageIndex: query.pageIndex,
		x: query.x,
		y: query.y,
		span: query.span,
	});
}

function applyPointer(
	query: PointerQuery,
	mode: "move" | "activate" | "refresh" = "refresh",
): void {
	const track = mode === "move";
	if (held) return;
	if (suppressed) {
		lastSample = null;
		publish(null);
		return;
	}
	if (track && pointerInCurrentSentence(query)) {
		lastSample = query;
		return;
	}
	const scope = layoutSentenceScope(query.docId);
	adoptReflowGlyphs(scope, query.pageIndex);
	adoptPublishedRuns(scope, query.pageIndex);
	if (
		!sourceGlyphs.get(scope)?.has(query.pageIndex) &&
		pageItems(scope, query.pageIndex).some((item) => !item.reflow)
	) {
		primeLayoutSentenceGlyphs(query.pageIndex, query.docId);
	}
	const samples =
		track && !query.elementSelection ? samplesNearPointer(query) : null;
	lastSample = query;
	let locate = locateSentence(scope, query);
	let chosen = query;
	if (samples && locate.status !== "sentence" && locate.status !== "pending") {
		for (let index = samples.length - 2; index >= 0; index--) {
			const sample = samples[index];
			if (!sample) continue;
			const result = locateSentence(scope, sample);
			if (result.status !== "sentence") continue;
			locate = result;
			chosen = sample;
			break;
		}
	}
	if (locate.status === "pending") {
		primeLayoutSentenceGlyphs(query.pageIndex, query.docId);
		if (
			track &&
			!query.elementSelection &&
			hover &&
			layoutSentenceScope(hover.docId) === scope &&
			hover.regionId === query.regionId
		) {
			return;
		}
		publish(null);
		return;
	}
	if (locate.status === "element") {
		publish(null);
		return;
	}
	const members = hoveredMembers(chosen, locate.hit, mode === "activate");
	const regionId =
		chosen === query
			? query.regionId
			: (locate.hit.members.find(
					(member) => member.pageIndex === query.pageIndex,
				)?.itemId ?? query.regionId);
	publish({
		...locate.hit,
		docId: query.docId,
		regionId,
		pageIndex: query.pageIndex,
		members,
	});
}

subscribeTranslatedLinkSource(() => {
	if (!lastQuery || suppressed) return;
	const scope = layoutSentenceScope(lastQuery.docId);
	const pages = mountedPages(lastQuery);
	let changed = false;
	for (const pageIndex of pages) {
		if (
			pageIndex !== lastQuery.pageIndex &&
			!hover?.members.some((m) => m.pageIndex === pageIndex)
		)
			continue;
		if (adoptPublishedRuns(scope, pageIndex)) changed = true;
	}
	if (changed) applyPointer(lastQuery);
});

/** Pointer is choosing a sentence. No-op while a text drag owns the page. */
export function syncLayoutSentencePointer(query: PointerQuery): void {
	if (held && query.elementSelection)
		releaseHeldLayoutSentenceHover(held.docId);
	lastQuery = query;
	applyPointer(query, "move");
}

/** Click / Enter resolves the sentence even if the drag guard had cleared it. */
export function sentenceForActivation(
	query: PointerQuery,
): LayoutSentenceHover | null {
	suppressed = false;
	// A new activation supersedes the sentence the previous toolbar owned;
	// otherwise `applyPointer` stays frozen and resolves a stale document.
	held = null;
	lastQuery = query;
	applyPointer(query, "activate");
	const current = hover;
	if (
		!current ||
		current.docId !== query.docId ||
		(query.regionId !== "" && current.regionId !== query.regionId)
	) {
		return null;
	}
	return current;
}

/** Keep the matching sentence painted while a double-click toolbar owns it. */
export function holdLayoutSentenceHover(docId: string): void {
	if (hover?.docId !== docId) return;
	held = hover;
	notify();
}

export function heldLayoutSentenceDocument(): string | null {
	return held?.docId ?? null;
}

export function releaseHeldLayoutSentenceHover(docId: string): void {
	if (held?.docId !== docId) return;
	held = null;
	lastQuery = null;
	lastSample = null;
	publish(null);
}

export function suppressLayoutSentenceHover(): void {
	suppressed = true;
	lastQuery = null;
	lastSample = null;
	publish(null);
}

export function releaseLayoutSentenceHover(): void {
	suppressed = false;
}

export function clearLayoutSentenceHover(): void {
	lastQuery = null;
	lastSample = null;
	publish(null);
}
