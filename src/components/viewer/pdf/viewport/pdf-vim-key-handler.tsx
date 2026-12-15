import { useScrollCapability } from "@embedpdf/plugin-scroll/react";
import { useViewportElement } from "@embedpdf/plugin-viewport/react";
import { handleScrollSyncIntent } from "@/lib/pdf/scroll-sync";
import {
	type PdfVimKeyOptions,
	usePdfVimKeys,
} from "../hooks/use-pdf-vim-keys";

export function PdfVimKeyHandler(props: PdfVimKeyOptions) {
	const { documentId } = props;
	const viewportRef = useViewportElement();
	const { provides: scroll } = useScrollCapability();
	usePdfVimKeys({
		...props,
		navigation() {
			const viewport = viewportRef?.current;
			const scope = scroll?.forDocument(documentId);
			if (!viewport || !scope) return null;
			return {
				height: viewport.clientHeight,
				goToPage(pageNumber) {
					handleScrollSyncIntent(documentId);
					scope.scrollToPage({ pageNumber, behavior: "instant" });
				},
				stepPage(direction) {
					handleScrollSyncIntent(documentId);
					if (direction > 0) scope.scrollToNextPage("instant");
					else scope.scrollToPreviousPage("instant");
				},
				scrollBy(left, top) {
					handleScrollSyncIntent(documentId);
					if (left) viewport.scrollLeft += left;
					if (top) viewport.scrollTop += top;
				},
			};
		},
	});
	return null;
}
