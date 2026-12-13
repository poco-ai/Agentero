import type { ReaderBlock } from "@/lib/pdf/layout/bilingual-reader";
import type { LayoutTranslateItem } from "@/lib/pdf/layout/types";

export type { ReaderAnchor } from "./types";

import type { PdfHighlight, ReaderAnchor, ReaderSide } from "./types";

export type ReaderPaint = { start: number; end: number; mark: PdfHighlight };
export function visibleText(value: string) {
	return value.replace(/⟪(?:F|S|\/S)\d+⟫/gu, "");
}
export function isReaderAnchor(a: unknown): a is ReaderAnchor {
	if (!a || typeof a !== "object") return false;
	const x = a as ReaderAnchor;
	return (
		(x.side === "source" || x.side === "translation") &&
		Number.isSafeInteger(x.start) &&
		x.start >= 0 &&
		typeof x.quote === "string" &&
		!!x.quote.trim() &&
		typeof x.block === "string" &&
		typeof x.source === "string" &&
		typeof x.before === "string" &&
		typeof x.after === "string"
	);
}
// Prefer surrounding text after a reflow. An ambiguous repeated quote is never guessed.
export function locateQuote(
	text: string,
	quote: string,
	anchor?: ReaderAnchor,
) {
	if (!quote) return;
	const index = text.indexOf(quote);
	if (index < 0) return;
	let start = index;
	if (index !== text.lastIndexOf(quote)) {
		if (!anchor) return;
		const full = anchor.before + quote + anchor.after;
		const at = text.indexOf(full);
		if (at < 0 || at !== text.lastIndexOf(full)) return;
		start = at + anchor.before.length;
	}
	return { start, end: start + quote.length };
}
export function sentenceRanges(
	text: string,
	item: LayoutTranslateItem | undefined,
	side: ReaderSide,
) {
	let cursor = 0;
	return (item?.sentences ?? []).flatMap((s, index) => {
		const quote = visibleText(
			side === "source" ? s.quote : s.display || s.translated,
		).trim();
		if (!quote) return [];
		const start = text.indexOf(quote, cursor);
		if (start < 0) return [];
		cursor = start + quote.length;
		return [
			{
				index,
				start,
				end: cursor,
				source: s.quote,
				translated: visibleText(s.display || s.translated).trim(),
			},
		];
	});
}
export function readerPaints(
	block: ReaderBlock,
	item: LayoutTranslateItem | undefined,
	marks: readonly PdfHighlight[],
	side: ReaderSide,
): ReaderPaint[] {
	const text = visibleText(
		(side === "source" ? block.text : block.translation) ?? "",
	);
	if (!text || !marks.length) return [];
	const source = visibleText(block.text ?? "");
	const box = block.bbox;
	const paints: ReaderPaint[] = [];
	for (const mark of marks) {
		const matching = mark.readerAnchors?.filter((a) => a.block === block.id);
		if (
			!matching?.length &&
			!mark.rects.some(
				(r) =>
					r.x + r.w / 2 >= box.x &&
					r.x + r.w / 2 <= box.x + box.w &&
					r.y + r.h / 2 >= box.y &&
					r.y + r.h / 2 <= box.y + box.h,
			)
		)
			continue;
		const same = matching?.filter((a) => a.side === side);
		if (same?.length) {
			for (const a of same) {
				const hit = locateQuote(text, a.quote, a);
				if (hit) paints.push({ ...hit, mark });
			}
			continue;
		}
		for (const quote of matching?.length
			? matching.map((a) => a.source)
			: [mark.quote]) {
			const hit = locateQuote(source, visibleText(quote).trim());
			if (!hit) continue;
			if (side === "source") {
				paints.push({ ...hit, mark });
				continue;
			}
			const pairs = sentenceRanges(source, item, "source").filter(
				(s) => hit.start < s.end && hit.end > s.start,
			);
			for (const pair of pairs) {
				const mapped = locateQuote(text, pair.translated);
				if (mapped) paints.push({ ...mapped, mark });
			}
		}
	}
	return paints;
}
