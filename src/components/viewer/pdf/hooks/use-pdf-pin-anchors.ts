/**
 * Ask threads for the opened PDF and their pin-anchor projections.
 *
 * The viewer's marks arrays are replaced wholesale on every stream chunk, but
 * gutter pins only depend on anchor geometry — these projections isolate that
 * geometry with a stable identity (see {@link useStableDerived}) so
 * `buildMarksIndex` (and with it every mounted page) skips re-deriving while an
 * answer streams.
 */

import { useMemo } from "react";
import { useStableDerived } from "@/components/viewer/pdf/hooks/use-stable-derived";
import {
	askThreadBelongsToPdf,
	threadHasUserQuestion,
	threadPreview,
} from "@/lib/pdf/ask/schema";
import {
	MAIN_ASK_PDF_KEY,
	type PdfAskNormalizedRect,
	type PdfAskThread,
} from "@/lib/pdf/ask/types";

/**
 * Geometry-only projection of a mark for gutter pins. Extracted from the ask
 * array with a stable identity (see {@link useStableDerived}) so the per-chunk
 * streaming message bodies cannot invalidate `pinsByPage` (and with it every
 * mounted page).
 */
export type AskPinAnchor = {
	id: string;
	/** 1-based page number */
	page: number;
	rects: PdfAskNormalizedRect[];
	/** Translation-overlay boxes, when quick chat started on a translation. */
	translatedRects?: PdfAskNormalizedRect[];
	preview: string;
	ended: boolean;
};

/** Compact value fingerprint of normalized rects (pin geometry input). */
function rectsKey(
	rects: ReadonlyArray<{ x: number; y: number; w: number; h: number }>,
): string {
	return rects.map((r) => `${r.x},${r.y},${r.w},${r.h}`).join("~");
}

export type UsePdfPinAnchorsOptions = {
	threads: PdfAskThread[];
	sourcePdfKey?: string;
};

export type PdfPinAnchors = {
	askPinAnchors: AskPinAnchor[];
	visibleAskThreads: PdfAskThread[];
};

export function usePdfPinAnchors({
	threads,
	sourcePdfKey = MAIN_ASK_PDF_KEY,
}: UsePdfPinAnchorsOptions): PdfPinAnchors {
	const visibleAskThreads = useMemo(
		() =>
			threads.filter((thread) => askThreadBelongsToPdf(thread, sourcePdfKey)),
		[threads, sourcePdfKey],
	);
	/**
	 * Pin geometry is anchor data only. While an answer streams, every chunk
	 * replaces the whole threads array, but none of the fields fingerprinted
	 * below change — so these projections keep their identity and `pinsByPage`
	 * (and thus every mounted page) skips re-rendering per chunk.
	 */
	const askPinAnchors = useStableDerived<AskPinAnchor[]>(
		() =>
			visibleAskThreads
				.filter((th) => (th.anchor.rects?.length ?? 0) > 0)
				.map((th) => ({
					id: th.id,
					page: th.anchor.page,
					rects: th.anchor.rects,
					...(th.anchor.translatedRects?.length
						? { translatedRects: th.anchor.translatedRects }
						: {}),
					preview: threadPreview(th),
					ended: th.status === "ended",
				})),
		visibleAskThreads
			.map(
				(th) =>
					`${th.id}|${threadHasUserQuestion(th) ? 1 : 0}|${th.anchor.page}|${th.status}|${threadPreview(th)}|${rectsKey(th.anchor.rects)}|${rectsKey(th.anchor.translatedRects ?? [])}`,
			)
			.join(";"),
	);
	return { askPinAnchors, visibleAskThreads };
}
