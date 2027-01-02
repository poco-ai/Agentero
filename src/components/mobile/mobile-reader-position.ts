import { useDocumentManagerCapability } from "@embedpdf/plugin-document-manager/react";
import { useScrollCapability } from "@embedpdf/plugin-scroll/react";
import { useViewportCapability } from "@embedpdf/plugin-viewport/react";
import { useZoomCapability } from "@embedpdf/plugin-zoom/react";
import { useLayoutEffect, useRef } from "react";
import { writeReadingPage } from "@/lib/pdf/reading-position";
import {
	capturePdfReloadPosition,
	type PdfReloadPosition,
	pdfReloadScrollTarget,
} from "@/lib/pdf/reload-position";
import { getScrollSyncElement } from "@/lib/pdf/scroll-sync";
import { readJsonStorage, writeJsonStorage } from "@/lib/platform/storage";
import { STORAGE_KEYS } from "@/lib/platform/storage-registry";

type Position = PdfReloadPosition & { fit: boolean; sha256?: string };

// The shared viewer remembers page numbers after scrolling settles. A phone
// can leave the reader before that debounce, even in the same tap as a jump.
export function useReaderPosition(
	docId: string,
	paperKey: string,
	sha256: string | undefined,
) {
	const scroll = useScrollCapability().provides;
	const zoom = useZoomCapability().provides;
	const documents = useDocumentManagerCapability().provides;
	const viewportPlugin = useViewportCapability().provides;
	const flush = useRef<() => void>(() => {});

	useLayoutEffect(() => {
		if (!scroll || !zoom || !documents || !viewportPlugin) return;
		const key = `${STORAGE_KEYS.mobilePdfPositionPrefix}${paperKey}`;
		const scroller = scroll.forDocument(docId);
		const scale = zoom.forDocument(docId);
		let position: Position | null = null;
		let width = 0;
		let frame = 0;
		let ready = false;
		let waitingForFit = false;
		const gestures = new AbortController();
		const interrupt = () => {
			waitingForFit = false;
			cancelAnimationFrame(frame);
			frame = 0;
		};
		const capture = () => {
			if (!ready || frame || waitingForFit) return;
			const viewport = getScrollSyncElement(docId);
			if (!viewport?.clientWidth || viewport.clientWidth !== width) return;
			const metrics = scroller.getMetrics();
			const state = documents.getDocumentState(docId);
			const page = state?.document?.pages[metrics.currentPage - 1];
			const { currentZoomLevel, zoomLevel } = scale.getState();
			const snapshot = capturePdfReloadPosition(
				docId,
				metrics,
				currentZoomLevel,
				viewport,
				page && {
					size: page.size,
					rotation: page.rotation + (state?.rotation ?? 0),
				},
			);
			if (snapshot)
				position = { ...snapshot, fit: typeof zoomLevel !== "number", sha256 };
		};
		const save = () => {
			if (!position) return;
			writeReadingPage(paperKey, position.page);
			writeJsonStorage(key, position);
		};
		flush.current = save;
		const align = (anchor: Position) => {
			cancelAnimationFrame(frame);
			// Let Fit Width finish recomputing the virtual page layout first.
			frame = requestAnimationFrame(() => {
				frame = requestAnimationFrame(() => {
					const viewport = getScrollSyncElement(docId);
					frame = 0;
					if (!viewport?.clientHeight || !viewport.clientWidth) return;
					// EmbedPDF adds the viewport inset when scrolling, but leaves it
					// out of visibility metrics. Cancel it so repeated splits don't drift.
					const gap = viewportPlugin.getViewportGap() * 100;
					scroller.scrollToPage({
						...pdfReloadScrollTarget(anchor, scroller.getTotalPages()),
						alignX: anchor.alignX + gap / viewport.clientWidth,
						alignY: anchor.alignY + gap / viewport.clientHeight,
					});
				});
			});
		};
		const resize = new ResizeObserver(() => {
			const next = getScrollSyncElement(docId)?.clientWidth;
			if (!next || next === width) return;
			width = next;
			if (!position) return;
			interrupt();
			// Fit Width runs after the viewport resize. Until it commits, the
			// browser clamps scrollTop against the old document height.
			if (position.fit) waitingForFit = true;
			else align(position);
		});
		const offLayout = scroll.onLayoutReady((event) => {
			if (event.documentId !== docId || ready) return;
			const viewport = getScrollSyncElement(docId);
			if (!viewport) return;
			width = viewport.clientWidth;
			resize.observe(viewport);
			for (const event of ["pointerdown", "wheel", "keydown"]) {
				viewport.addEventListener(event, interrupt, {
					signal: gestures.signal,
					passive: true,
				});
			}
			ready = true;
			const saved = readJsonStorage<Position | null>(key, null);
			if (
				saved &&
				saved.sha256 === sha256 &&
				Number.isInteger(saved.page) &&
				saved.zoom > 0 &&
				saved.page >= 1 &&
				saved.page <= event.totalPages &&
				[saved.x, saved.y, saved.zoom, saved.alignX, saved.alignY].every(
					Number.isFinite,
				)
			) {
				if (!saved.fit) scale.requestZoom(saved.zoom);
				position = saved;
				align(saved);
			}
		});
		const offScroll = scroller.onScroll(capture);
		const offZoom = scale.onZoomChange((event) => {
			if (waitingForFit && position) {
				if (typeof event.level === "number") interrupt();
				else {
					if (event.viewport.clientWidth !== width) return;
					waitingForFit = false;
					align(position);
					return;
				}
			}
			capture();
		});
		window.addEventListener("pagehide", save);
		document.addEventListener("visibilitychange", save);
		return () => {
			save();
			cancelAnimationFrame(frame);
			gestures.abort();
			resize.disconnect();
			offLayout();
			offScroll();
			offZoom();
			window.removeEventListener("pagehide", save);
			document.removeEventListener("visibilitychange", save);
		};
	}, [documents, scroll, zoom, viewportPlugin, docId, paperKey, sha256]);
	return flush;
}
