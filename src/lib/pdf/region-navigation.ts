import type { PdfDocumentObject } from "@embedpdf/models";
import type { ScrollScope } from "@embedpdf/plugin-scroll";
import {
	layoutKindFromRegionId,
	setFocusedLayoutRegion,
} from "@/lib/pdf/layout";
import type { PdfNavigationRegion } from "@/lib/pdf/pending-pdf-page";

/**
 * Jump to an unrotated PDF point. `scrollToPage` applies the current scale and
 * rotation to `pageCoordinates`, so the point lands at the same viewport spot
 * at any zoom; without it the viewport stops at the page's top-left corner.
 */
export function scrollToPdfPoint(
	scroll: ScrollScope | null | undefined,
	pageIndex: number,
	point?: { x: number; y: number },
): void {
	if (!scroll) return;
	scroll.scrollToPage({
		pageNumber: pageIndex + 1,
		behavior: "instant",
		...(point ? { pageCoordinates: point, alignX: 0, alignY: 18 } : {}),
	});
}

export function scrollToPdfRegion(
	documentId: string,
	region: PdfNavigationRegion,
	document: PdfDocumentObject | null | undefined,
	scroll: ScrollScope,
	options?: { embedded?: boolean },
): void {
	const kind = region.kind ?? layoutKindFromRegionId(region.id);
	const bbox = region.bbox;
	const size = document?.pages[region.pageIndex]?.size;
	scrollToPdfPoint(
		scroll,
		region.pageIndex,
		size ? { x: bbox.x * size.width, y: bbox.y * size.height } : undefined,
	);
	// Embeds paint their own persistent overlay, independent of global focus.
	if (options?.embedded) return;
	setFocusedLayoutRegion(
		documentId,
		region.id,
		{ pageIndex: region.pageIndex, bbox, kind },
		{ flash: true },
	);
}
