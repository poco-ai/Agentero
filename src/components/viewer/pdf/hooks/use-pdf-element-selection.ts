/**
 * Layout element selection, crop-gesture selection suppression, and sentence
 * hover catalog synchronization for `PdfViewerInner`.
 */

import type { PdfEngine } from "@embedpdf/models";
import type { DocumentManagerCapability } from "@embedpdf/plugin-document-manager";
import type { InteractionManagerCapability } from "@embedpdf/plugin-interaction-manager";
import type { SelectionCapability } from "@embedpdf/plugin-selection";
import type { MutableRefObject, RefObject } from "react";
import { useCallback, useEffect } from "react";
import { useStore } from "zustand";
import {
	layoutElementActionStore,
	setLayoutElementSelection,
} from "@/components/viewer/pdf/layout-element-action-store";
import {
	bindLayoutSentenceGlyphs,
	type LayoutSentenceHover,
	publishLayoutSentenceCatalog,
	suppressLayoutSentenceHover,
} from "@/components/viewer/pdf/layout-sentence-hover";
import { usePdfSentenceInteraction } from "@/components/viewer/pdf/layout-sentence-pairing";
import {
	type LayoutTranslateItem,
	layoutSentenceScope,
	type PdfLayoutRegion,
} from "@/lib/pdf/layout";
import {
	splitLayoutSentences,
	withHoverSentences,
} from "@/lib/pdf/layout/layout-sentences";
import {
	isInsideVisualLayoutRegion,
	sentenceHoverTextRegions,
} from "@/lib/pdf/layout/translatable";

export function usePdfElementSelection({
	docId,
	engine,
	docCapRef,
	hostRef,
	interactionCap,
	selectionCap,
	plainViewer,
	isRemotePaper,
	isSelecting,
	readingSentenceLayer,
	pdfSentenceHover,
	layoutRawRegions,
	layoutTranslateItemsByPage,
	closeSelectionMenu,
	openSentenceMenu,
}: {
	docId: string;
	engine: PdfEngine | null;
	docCapRef: MutableRefObject<DocumentManagerCapability | null>;
	hostRef: RefObject<HTMLDivElement | null>;
	interactionCap: InteractionManagerCapability | null;
	selectionCap: SelectionCapability | null;
	plainViewer: boolean;
	isRemotePaper: boolean;
	isSelecting: boolean;
	readingSentenceLayer: boolean;
	pdfSentenceHover: boolean;
	layoutRawRegions: PdfLayoutRegion[] | null;
	layoutTranslateItemsByPage: ReadonlyMap<
		number,
		readonly LayoutTranslateItem[]
	>;
	closeSelectionMenu: () => void;
	openSentenceMenu: (sentence: LayoutSentenceHover, event: MouseEvent) => void;
}) {
	useEffect(() => {
		if (!engine) return;
		return bindLayoutSentenceGlyphs({
			docId,
			engine,
			getDocument: () => docCapRef.current?.getDocument(docId) ?? null,
		});
	}, [docId, engine, docCapRef]);

	useEffect(() => {
		const root = hostRef.current;
		if (!root) return;
		root.toggleAttribute("data-pdf-selecting", isSelecting);
		if (isSelecting) suppressLayoutSentenceHover();
	}, [isSelecting, hostRef]);

	const hoverRegions =
		readingSentenceLayer && pdfSentenceHover ? layoutRawRegions : null;
	useEffect(() => {
		if (!hoverRegions) {
			publishLayoutSentenceCatalog(docId, []);
			return;
		}
		const allTranslated = [...layoutTranslateItemsByPage.values()].flat();
		const translatedIds = new Set(allTranslated.map((item) => item.id));
		const translated = allTranslated
			.filter((item) => !isInsideVisualLayoutRegion(item, hoverRegions))
			.map((item) => withHoverSentences(item));
		const source = sentenceHoverTextRegions(hoverRegions)
			.filter((region) => !translatedIds.has(region.id))
			.map((region) => ({
				id: region.id,
				pageIndex: region.pageIndex,
				bbox: region.bbox,
				source: region.text ?? "",
				sentences: splitLayoutSentences(region.text ?? "").map((quote) => ({
					quote,
					translated: "",
				})),
			}));
		publishLayoutSentenceCatalog(docId, [...source, ...translated]);
	}, [docId, layoutTranslateItemsByPage, hoverRegions]);

	useEffect(() => {
		return () => {
			publishLayoutSentenceCatalog(docId, []);
		};
	}, [docId]);

	const elementSelectionEnabled = useStore(
		layoutElementActionStore,
		(state) => state.selectionDocumentId === layoutSentenceScope(docId),
	);
	const elementSelecting =
		elementSelectionEnabled && !plainViewer && !isRemotePaper;

	const toggleElementSelection = useCallback(() => {
		if (plainViewer || isRemotePaper || !engine) return;
		closeSelectionMenu();
		selectionCap?.clear(docId);
		setLayoutElementSelection(docId, !elementSelectionEnabled);
	}, [
		docId,
		elementSelectionEnabled,
		plainViewer,
		isRemotePaper,
		engine,
		closeSelectionMenu,
		selectionCap,
	]);

	const cropGestureDocumentId = useStore(
		layoutElementActionStore,
		(state) => state.cropGestureDocumentId,
	);
	const cropGestureActive =
		cropGestureDocumentId != null &&
		layoutSentenceScope(cropGestureDocumentId) === layoutSentenceScope(docId);

	useEffect(() => {
		if (!cropGestureActive) return;
		const mode =
			interactionCap?.forDocument(docId).getActiveMode() ?? "pointerMode";
		selectionCap?.clear(docId);
		closeSelectionMenu();
		const pointerMode = {
			enableSelection: false,
			showSelectionRects: true,
			enableMarquee: false,
			showMarqueeRects: true,
		};
		selectionCap?.enableForMode(mode, pointerMode, docId);
		return () => {
			selectionCap?.enableForMode(
				mode,
				{ ...pointerMode, enableSelection: true },
				docId,
			);
			selectionCap?.clear(docId);
		};
	}, [
		cropGestureActive,
		docId,
		interactionCap,
		selectionCap,
		closeSelectionMenu,
	]);

	useEffect(() => {
		return () => setLayoutElementSelection(docId, false);
	}, [docId]);

	useEffect(() => {
		if (!elementSelecting) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented) return;
			if (layoutElementActionStore.getState().action) return;
			event.preventDefault();
			closeSelectionMenu();
			setLayoutElementSelection(docId, false);
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [docId, elementSelecting, closeSelectionMenu]);

	usePdfSentenceInteraction(docId, hostRef, openSentenceMenu, {
		enabled: hoverRegions !== null,
	});

	return {
		elementSelecting,
		toggleElementSelection,
	};
}
