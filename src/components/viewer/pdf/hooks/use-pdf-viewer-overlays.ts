/**
 * Floating card stack props assembly, immersive chrome visibility, fit-width
 * zoom helper, and jump-destination attention flash for `PdfViewerInner`.
 */

import type { PdfEngine } from "@embedpdf/models";
import type { DocumentManagerCapability } from "@embedpdf/plugin-document-manager";
import { ZoomMode, type ZoomScope } from "@embedpdf/plugin-zoom/react";
import type { MutableRefObject, RefObject } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { CitationPreviewImportMenu } from "@/components/viewer/pdf/cards/citation-preview";
import type { PdfBookmarkEditor } from "@/components/viewer/pdf/hooks/use-pdf-bookmark-editor";
import type { LinkUrlTipState } from "@/components/viewer/pdf/hooks/use-pdf-link-url-tip";
import type {
	CitationPreviewState,
	CrossrefPreviewState,
	SelectionMenuState,
} from "@/components/viewer/pdf/types";
import type { PdfVisualSessionTrace } from "@/lib/pdf/agent-trace";
import type { PdfAskThread } from "@/lib/pdf/ask/types";
import type { HighlightColor } from "@/lib/pdf/highlight/palette";
import type { PdfTextMarkupKind } from "@/lib/pdf/highlight/types";
import {
	computeJumpHighlightBbox,
	type JumpDestPoint,
} from "@/lib/pdf/jump-highlight";
import {
	dismissLayoutFocusFlash,
	layoutAnalysisStore,
	setFocusedLayoutRegion,
} from "@/lib/pdf/layout";
import type { PageTextRect } from "@/lib/pdf/link-text";
import type { PdfTranslateRecord } from "@/lib/pdf/translate/types";
import type { MenuContext } from "@/lib/shell/commands/menu-contributions";
import { layout } from "@/lib/shell/ui-store";
import { vaultRelativePath } from "@/lib/vault/path";

/** Context for `pdf.selection`. Paper id only when this viewer already has one. */
function pdfSelectionMenuContext(input: {
	vaultPath: string | null;
	paperRelPath: string | null;
	paperAbsPath: string | null;
	paperId: string | undefined;
	selectionMenu: SelectionMenuState | null;
}): MenuContext {
	const direct = input.paperRelPath?.trim();
	let relPath = direct || undefined;
	if (!relPath && input.vaultPath && input.paperAbsPath) {
		relPath =
			vaultRelativePath(input.vaultPath, input.paperAbsPath) || undefined;
	}
	const selectionText =
		(
			input.selectionMenu?.copyText ?? input.selectionMenu?.anchor.quote
		)?.trim() || undefined;
	return {
		vaultPath: input.vaultPath,
		...(relPath ? { relPath } : {}),
		...(input.paperId ? { paperId: input.paperId } : {}),
		...(selectionText ? { selectionText } : {}),
	};
}

const JUMP_SCROLL_SETTLE_IDLE_MS = 120;
const JUMP_SCROLL_START_TIMEOUT_MS = 150;
const JUMP_SCROLL_MAX_WAIT_MS = 3000;

/**
 * Wait for a smooth viewport scroll to finish before triggering the callback,
 * so the flash hold timer does not burn while scrolling across distant pages.
 */
function waitForViewportScrollSettle(
	viewport: HTMLElement | null,
	onSettled: () => void,
): () => void {
	if (!viewport) {
		onSettled();
		return () => {};
	}
	let done = false;
	let sawScroll = false;
	let idleTimer: ReturnType<typeof setTimeout> | null = null;
	let noScrollTimer: ReturnType<typeof setTimeout> | null = null;
	let maxTimer: ReturnType<typeof setTimeout> | null = null;

	const cleanup = () => {
		if (idleTimer != null) clearTimeout(idleTimer);
		if (noScrollTimer != null) clearTimeout(noScrollTimer);
		if (maxTimer != null) clearTimeout(maxTimer);
		viewport.removeEventListener("scroll", onScroll);
		viewport.removeEventListener("scrollend", finish);
	};

	const finish = () => {
		if (done) return;
		done = true;
		cleanup();
		onSettled();
	};

	const onScroll = () => {
		sawScroll = true;
		if (noScrollTimer != null) {
			clearTimeout(noScrollTimer);
			noScrollTimer = null;
		}
		if (idleTimer != null) clearTimeout(idleTimer);
		idleTimer = setTimeout(finish, JUMP_SCROLL_SETTLE_IDLE_MS);
	};

	viewport.addEventListener("scroll", onScroll, { passive: true });
	viewport.addEventListener("scrollend", finish, { passive: true });
	noScrollTimer = setTimeout(() => {
		if (!sawScroll) finish();
	}, JUMP_SCROLL_START_TIMEOUT_MS);
	maxTimer = setTimeout(finish, JUMP_SCROLL_MAX_WAIT_MS);

	return () => {
		if (done) return;
		done = true;
		cleanup();
	};
}

export function usePdfJumpFlash({
	docId,
	hostRef,
	docCapRef,
	engineRef,
	pageTextRectsRef,
	getPageCitationDestPointsRef,
}: {
	docId: string;
	hostRef: RefObject<HTMLDivElement | null>;
	docCapRef: MutableRefObject<DocumentManagerCapability | null>;
	engineRef?: RefObject<PdfEngine | null>;
	pageTextRectsRef?: RefObject<ReadonlyMap<number, readonly PageTextRect[]>>;
	getPageCitationDestPointsRef?: RefObject<
		((pageIndex: number) => readonly JumpDestPoint[]) | null
	>;
}) {
	const cancelPendingRef = useRef<(() => void) | null>(null);
	const jumpSeqRef = useRef(0);

	const cancelPending = useCallback(() => {
		jumpSeqRef.current++;
		cancelPendingRef.current?.();
		cancelPendingRef.current = null;
	}, []);

	const flashJumpTarget = useCallback(
		(target: {
			pageIndex: number;
			pdfX: number | null;
			pdfY: number;
			isCitation?: boolean;
		}) => {
			cancelPending();
			const seq = jumpSeqRef.current;
			const doc = docCapRef.current?.getDocument(docId);
			const page = doc?.pages[target.pageIndex];
			if (!doc || !page) return;

			// Clear any previous transient flash immediately so it does not linger
			// on the origin page during a long smooth scroll.
			const current = layoutAnalysisStore.getState().focused;
			if (current?.documentId === docId && current.flash) {
				setFocusedLayoutRegion(docId, null);
			}

			// Prefetch destination page text rects while the smooth scroll runs so
			// multi-line bibliography bounds are ready as soon as scrolling settles.
			let prefetchedRects: readonly PageTextRect[] | null =
				pageTextRectsRef?.current?.get(target.pageIndex) ?? null;
			if (!prefetchedRects && engineRef?.current) {
				void engineRef.current
					.getPageTextRects(doc, page)
					.toPromise()
					.then((rects) => {
						if (jumpSeqRef.current === seq) prefetchedRects = rects;
					})
					.catch(() => {});
			}

			const viewport =
				hostRef.current?.querySelector<HTMLElement>("[data-pdf-viewport]") ??
				null;
			cancelPendingRef.current = waitForViewportScrollSettle(viewport, () => {
				cancelPendingRef.current = null;
				if (jumpSeqRef.current !== seq) return;
				const latestRects =
					pageTextRectsRef?.current?.get(target.pageIndex) ?? prefetchedRects;
				const bbox = computeJumpHighlightBbox({
					pageWidth: page.size.width,
					pageHeight: page.size.height,
					pdfX: target.pdfX,
					pdfY: target.pdfY,
					textRects: latestRects,
					citationDestPoints: getPageCitationDestPointsRef?.current?.(
						target.pageIndex,
					),
					expandMultiLine: Boolean(target.isCitation),
				});
				setFocusedLayoutRegion(
					docId,
					`jump:${target.pageIndex}:${target.pdfY.toFixed(1)}`,
					{
						pageIndex: target.pageIndex,
						bbox,
						kind: "text",
					},
					{ flash: true },
				);
			});
		},
		[
			docId,
			hostRef,
			docCapRef,
			engineRef,
			pageTextRectsRef,
			getPageCitationDestPointsRef,
			cancelPending,
		],
	);

	useEffect(() => {
		const host = hostRef.current;
		if (!host) return () => cancelPending();
		const dismiss = () => {
			cancelPending();
			dismissLayoutFocusFlash(docId);
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") dismiss();
		};
		host.addEventListener("pointerdown", dismiss, true);
		host.addEventListener("wheel", dismiss, { capture: true, passive: true });
		host.addEventListener("keydown", onKeyDown, true);
		return () => {
			cancelPending();
			host.removeEventListener("pointerdown", dismiss, true);
			host.removeEventListener("wheel", dismiss, true);
			host.removeEventListener("keydown", onKeyDown, true);
		};
	}, [docId, hostRef, cancelPending]);

	return flashJumpTarget;
}

export function usePdfViewerOverlays({
	hostRef,
	zoomCapRef,
	immersiveReading,
	pdfScrollStrategy,
	isRemotePaper,
	plainViewer,
	vaultPath,
	paperRelPath,
	paperAbsPath,
	paperTitle,
	paperLink,
	contributionPaperId,
	bookmarkEditor,
	showOutline,
	openPanel,
	selectionMenu,
	closeSelectionMenu,
	handleHighlight,
	handleMenuNote,
	handleMenuAsk,
	handleMenuAddToChat,
	handleMenuTranslate,
	handleMenuCopy,
	citationPreview,
	citationImportMenu,
	markCitationHoverEnter,
	scheduleCitationHide,
	crossrefPreview,
	markCrossrefHoverEnter,
	scheduleCrossrefHide,
	linkUrlTip,
	markLinkUrlHoverEnter,
	scheduleLinkUrlHide,
	activeThread,
	streaming,
	askError,
	askStatus,
	sendAskQuestion,
	resendAskQuestion,
	hideAskThread,
	deleteAskThread,
	stopAskStreaming,
	activeTranslate,
	translateStreaming,
	translateError,
	openTranslateSettings,
	toggleTranslatePin,
	translateSelection,
	activeVisualTrace,
	deleteVisualTraceById,
	hideActiveCard,
}: {
	hostRef: RefObject<HTMLDivElement | null>;
	zoomCapRef: MutableRefObject<ZoomScope | null>;
	immersiveReading: boolean;
	pdfScrollStrategy: string;
	isRemotePaper: boolean;
	plainViewer: boolean;
	vaultPath: string | null;
	paperRelPath: string | null;
	paperAbsPath: string | null;
	paperTitle: string | undefined;
	paperLink: string | undefined;
	contributionPaperId: string | undefined;
	bookmarkEditor: PdfBookmarkEditor;
	showOutline: boolean;
	openPanel: (panel: "outline" | "references" | "figures") => void;
	selectionMenu: SelectionMenuState | null;
	closeSelectionMenu: () => void;
	handleHighlight: (color: HighlightColor, shape: PdfTextMarkupKind) => void;
	handleMenuNote: (shape?: PdfTextMarkupKind) => void;
	handleMenuAsk: () => void;
	handleMenuAddToChat: () => void;
	handleMenuTranslate: () => void;
	handleMenuCopy: () => Promise<boolean>;
	citationPreview: CitationPreviewState | null;
	citationImportMenu?: CitationPreviewImportMenu;
	markCitationHoverEnter: () => void;
	scheduleCitationHide: () => void;
	crossrefPreview: CrossrefPreviewState | null;
	markCrossrefHoverEnter: () => void;
	scheduleCrossrefHide: () => void;
	linkUrlTip: LinkUrlTipState | null;
	markLinkUrlHoverEnter: () => void;
	scheduleLinkUrlHide: () => void;
	activeThread: PdfAskThread | null;
	streaming: boolean;
	askError: string | null;
	askStatus?: string | null;
	sendAskQuestion: (question: string) => void;
	resendAskQuestion: (messageId: string, question: string) => void;
	hideAskThread: () => void;
	deleteAskThread: () => void;
	stopAskStreaming: () => void;
	activeTranslate: PdfTranslateRecord | null;
	translateStreaming: boolean;
	translateError: string | null;
	openTranslateSettings: () => void;
	toggleTranslatePin: (record: PdfTranslateRecord) => void;
	translateSelection: (
		anchor: SelectionMenuState["anchor"],
		mode?: "dictionary" | "translate",
		existing?: PdfTranslateRecord,
	) => void;
	activeVisualTrace: PdfVisualSessionTrace | null;
	deleteVisualTraceById: (id: string) => void;
	hideActiveCard: () => void;
}) {
	const { t } = useTranslation("viewer");
	const [immersiveChrome, setImmersiveChrome] = useState(true);

	useEffect(() => {
		if (!immersiveReading) {
			setImmersiveChrome(true);
			return;
		}
		const root = hostRef.current;
		if (!root) return;
		setImmersiveChrome(true);
		const hide = () => {
			if (
				!root.querySelector(
					"[data-pdf-chrome]:hover, [data-pdf-chrome]:focus-within",
				)
			)
				setImmersiveChrome(false);
		};
		let timer = window.setTimeout(hide, 1800);
		const show = () => {
			setImmersiveChrome(true);
			window.clearTimeout(timer);
			timer = window.setTimeout(hide, 1800);
		};
		root.addEventListener("pointermove", show);
		root.addEventListener("pointerdown", show);
		root.addEventListener("focusin", show);
		root.addEventListener("focusout", show);
		return () => {
			window.clearTimeout(timer);
			root.removeEventListener("pointermove", show);
			root.removeEventListener("pointerdown", show);
			root.removeEventListener("focusin", show);
			root.removeEventListener("focusout", show);
		};
	}, [immersiveReading, hostRef]);

	const canBookmark = bookmarkEditor.canEdit && !bookmarkEditor.draft?.saving;
	const bookmarkSelection = useCallback(
		(page: number, quote: string) => {
			if (!canBookmark) return;
			const title = quote.replace(/\s+/g, " ").trim();
			bookmarkEditor.begin();
			bookmarkEditor.change([
				...bookmarkEditor.nodes,
				{
					id: crypto.randomUUID(),
					origin: null,
					title: title || t("pdf.bookmarks.defaultTitle", { page }),
					pageIndex: page - 1,
					children: [],
				},
			]);
			if (!showOutline) openPanel("outline");
		},
		[t, canBookmark, bookmarkEditor, showOutline, openPanel],
	);

	const handleBookmarkSelection = useCallback(() => {
		if (!selectionMenu?.pages.length) return;
		bookmarkSelection(
			selectionMenu.anchor.page,
			selectionMenu.anchor.quote ?? selectionMenu.copyText ?? "",
		);
		closeSelectionMenu();
	}, [selectionMenu, bookmarkSelection, closeSelectionMenu]);

	const canMarkSelection =
		!isRemotePaper && !plainViewer && Boolean(selectionMenu?.pages.length);

	const cardSelectionMenu = useMemo(
		() => ({
			state: selectionMenu,
			onHighlight: handleHighlight,
			onNote: canMarkSelection ? handleMenuNote : undefined,
			onAsk: handleMenuAsk,
			onAddToChat: handleMenuAddToChat,
			onTranslate: handleMenuTranslate,
			onCopy: handleMenuCopy,
			onBookmark:
				canBookmark && selectionMenu?.pages.length
					? handleBookmarkSelection
					: undefined,
			showHighlight: canMarkSelection,
			showTranslate:
				!selectionMenu?.fromTranslation && !isRemotePaper && !plainViewer,
			contributionContext: pdfSelectionMenuContext({
				vaultPath,
				paperRelPath,
				paperAbsPath,
				paperId: contributionPaperId,
				selectionMenu,
			}),
		}),
		[
			plainViewer,
			selectionMenu,
			canMarkSelection,
			handleHighlight,
			handleMenuNote,
			handleMenuAsk,
			handleMenuAddToChat,
			handleMenuTranslate,
			handleMenuCopy,
			canBookmark,
			handleBookmarkSelection,
			isRemotePaper,
			vaultPath,
			paperRelPath,
			paperAbsPath,
			contributionPaperId,
		],
	);

	const cardCitationPreview = useMemo(
		() => ({
			state: citationPreview,
			paperPath: paperRelPath ?? null,
			importMenu: citationImportMenu,
			onHoverEnter: markCitationHoverEnter,
			onHoverLeave: scheduleCitationHide,
		}),
		[
			citationPreview,
			paperRelPath,
			citationImportMenu,
			markCitationHoverEnter,
			scheduleCitationHide,
		],
	);

	const cardCrossrefPreview = useMemo(
		() => ({
			state: crossrefPreview,
			onHoverEnter: markCrossrefHoverEnter,
			onHoverLeave: scheduleCrossrefHide,
		}),
		[crossrefPreview, markCrossrefHoverEnter, scheduleCrossrefHide],
	);

	const cardLinkUrlTip = useMemo(
		() => ({
			state: linkUrlTip,
			onHoverEnter: markLinkUrlHoverEnter,
			onHoverLeave: scheduleLinkUrlHide,
		}),
		[linkUrlTip, markLinkUrlHoverEnter, scheduleLinkUrlHide],
	);

	const cardAsk = useMemo(
		() => ({
			thread: activeThread,
			paperTitle,
			paperLink,
			streaming,
			error: askError,
			statusText: askStatus,
			onSend: sendAskQuestion,
			onResend: resendAskQuestion,
			onHide: hideAskThread,
			onDelete: deleteAskThread,
			onStop: stopAskStreaming,
		}),
		[
			activeThread,
			paperTitle,
			paperLink,
			streaming,
			askError,
			askStatus,
			sendAskQuestion,
			resendAskQuestion,
			hideAskThread,
			deleteAskThread,
			stopAskStreaming,
		],
	);

	const handleToggleTranslatePin = useCallback(() => {
		if (activeTranslate) toggleTranslatePin(activeTranslate);
	}, [activeTranslate, toggleTranslatePin]);

	const handleTranslateModeChange = useCallback(
		(mode: "dictionary" | "translate") => {
			if (activeTranslate?.quote)
				translateSelection(
					{
						page: activeTranslate.page,
						rects: activeTranslate.rects,
						selectionPages: activeTranslate.selectionPages,
						quote: activeTranslate.quote,
						trigger: "selection",
					},
					mode,
					activeTranslate,
				);
		},
		[activeTranslate, translateSelection],
	);

	const cardTranslate = useMemo(
		() => ({
			record: activeTranslate,
			onModeChange: handleTranslateModeChange,
			streaming: translateStreaming,
			error: translateError,
			onOpenSettings: openTranslateSettings,
			onTogglePin:
				paperAbsPath && activeTranslate?.rects.length
					? handleToggleTranslatePin
					: undefined,
			onHide: hideActiveCard,
		}),
		[
			activeTranslate,
			translateStreaming,
			translateError,
			openTranslateSettings,
			paperAbsPath,
			handleToggleTranslatePin,
			handleTranslateModeChange,
			hideActiveCard,
		],
	);

	const handleDeleteVisualTrace = useCallback(() => {
		if (activeVisualTrace) deleteVisualTraceById(activeVisualTrace.id);
	}, [activeVisualTrace, deleteVisualTraceById]);

	const cardVisual = useMemo(
		() => ({
			trace: activeVisualTrace,
			onHide: hideActiveCard,
			onDelete: handleDeleteVisualTrace,
		}),
		[activeVisualTrace, hideActiveCard, handleDeleteVisualTrace],
	);

	const handleZoomSliderChange = useCallback(
		(next: number) => {
			zoomCapRef.current?.requestZoom(next);
		},
		[zoomCapRef],
	);

	const exitImmersiveReading = useCallback(() => {
		layout()?.toggleImmersiveReading();
	}, []);

	const handleFitWidth = useCallback(() => {
		const centerReadingSurface = () => {
			if (pdfScrollStrategy === "horizontal") return;
			const viewport = hostRef.current?.querySelector<HTMLElement>(
				"[data-pdf-viewport]",
			);
			if (viewport && viewport.scrollLeft !== 0) viewport.scrollLeft = 0;
		};

		const requestFitWidth = (retry = false) => {
			const capability = zoomCapRef.current;
			if (!capability) {
				if (!retry) {
					window.requestAnimationFrame(() => requestFitWidth(true));
				}
				return;
			}

			try {
				capability.requestZoom(ZoomMode.FitWidth);
				if (!retry) {
					window.requestAnimationFrame(() => requestFitWidth(true));
					return;
				}
				window.requestAnimationFrame(centerReadingSurface);
			} catch {
				if (!retry) {
					window.requestAnimationFrame(() => requestFitWidth(true));
				}
			}
		};

		requestFitWidth();
	}, [pdfScrollStrategy, hostRef, zoomCapRef]);

	return {
		immersiveChrome,
		canBookmark,
		bookmarkSelection,
		cardSelectionMenu,
		cardCitationPreview,
		cardCrossrefPreview,
		cardLinkUrlTip,
		cardAsk,
		cardTranslate,
		cardVisual,
		handleZoomSliderChange,
		exitImmersiveReading,
		handleFitWidth,
	};
}
