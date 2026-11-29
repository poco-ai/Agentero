import { createPluginRegistration } from "@embedpdf/core";
import { EmbedPDF } from "@embedpdf/core/react";
import type { PdfBookmarkObject } from "@embedpdf/models";
import {
	BookmarkPluginPackage,
	useBookmarkCapability,
} from "@embedpdf/plugin-bookmark/react";
import {
	DocumentContent,
	DocumentManagerPluginPackage,
} from "@embedpdf/plugin-document-manager/react";
import {
	GlobalPointerProvider,
	InteractionManagerPluginPackage,
	PagePointerProvider,
} from "@embedpdf/plugin-interaction-manager/react";
import {
	RenderLayer,
	RenderPluginPackage,
} from "@embedpdf/plugin-render/react";
import {
	type PageLayout,
	Scroller,
	ScrollPluginPackage,
	ScrollStrategy,
	useScroll,
} from "@embedpdf/plugin-scroll/react";
import {
	SearchLayer,
	SearchPluginPackage,
	useSearch,
} from "@embedpdf/plugin-search/react";
import {
	SelectionLayer,
	SelectionPluginPackage,
	useSelectionCapability,
} from "@embedpdf/plugin-selection/react";
import {
	TilingLayer,
	TilingPluginPackage,
} from "@embedpdf/plugin-tiling/react";
import {
	Viewport,
	ViewportPluginPackage,
} from "@embedpdf/plugin-viewport/react";
import {
	useZoom,
	ZoomGestureWrapper,
	ZoomMode,
	ZoomPluginPackage,
} from "@embedpdf/plugin-zoom/react";
import {
	ChevronDown,
	ChevronUp,
	Copy,
	FilePlus2,
	Languages,
	List,
	LoaderCircle,
	Maximize2,
	Palette,
	Search,
	Sparkles,
	X,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { MobileBottomSheet } from "@/components/mobile/mobile-bottom-sheet";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { usePdfEngineContext } from "@/components/viewer/pdf/engine-provider";
import {
	readPdfPaperTone,
	writePdfPaperTone,
} from "@/components/viewer/pdf/paper-tone";
import { copyTextToClipboard } from "@/lib/core/clipboard";
import { cn } from "@/lib/core/utils";
import { embedPdfDocumentId } from "@/lib/pdf/document-id";
import {
	PDF_PAGE_RASTER_DARK_CLASS,
	PDF_PAPER_SHELL_CLASS,
	PDF_PAPER_TINT,
	PDF_PAPER_TONES,
	PDF_SEARCH_SOURCE_ACTIVE_FILL,
	PDF_SEARCH_SOURCE_HIT_FILL,
	type PdfPaperTone,
} from "@/lib/pdf/page-theme";
import { PDF_ZOOM_MAX, PDF_ZOOM_MIN } from "@/lib/pdf/zoom";

export type MobilePdfSelection = {
	text: string;
	pageNumber: number;
};

export type MobilePdfViewerProps = {
	source: string | null;
	sourceBytes?: ArrayBuffer | null;
	docId: string;
	onTranslateSelection: (selection: MobilePdfSelection) => void;
	onAskSelection: (selection: MobilePdfSelection) => void;
	onAskPaper: (currentPage: number) => void;
	onQuoteToNotes?: (selection: MobilePdfSelection) => void;
	onChromeVisibilityChange?: (visible: boolean) => void;
	chromeVisible?: boolean;
};

/**
 * Touch-first PDF reader built on EmbedPDF 2.14 + shared PDFium WASM engine.
 * Supports pinch-to-zoom, tap-to-toggle immersive chrome, touch text selection
 * with floating Translate / Ask / Quote / Copy pill, outline TOC sheet,
 * in-document search sheet, page scrubber, and paper tones.
 */
export const MobilePdfViewer = memo(function MobilePdfViewer(
	props: MobilePdfViewerProps,
) {
	const { t } = useTranslation("mobile");
	const {
		engine,
		isLoading: engineLoading,
		error: engineError,
	} = usePdfEngineContext();

	const sourceBytes = props.sourceBytes ?? null;
	const source = props.source?.trim() || null;
	const docId = embedPdfDocumentId(props.docId, sourceBytes);

	const pdfBuffer = useMemo(() => {
		if (!sourceBytes) return null;
		try {
			return sourceBytes.slice(0);
		} catch {
			return null;
		}
	}, [sourceBytes]);
	const effectiveSourceBytes = pdfBuffer ?? sourceBytes;

	const plugins = useMemo(() => {
		if (!source && !effectiveSourceBytes) return null;
		const initialDocument = effectiveSourceBytes
			? { buffer: effectiveSourceBytes, documentId: docId, name: docId }
			: { url: source as string, documentId: docId, name: docId };
		return [
			createPluginRegistration(DocumentManagerPluginPackage, {
				initialDocuments: [initialDocument],
			}),
			createPluginRegistration(ViewportPluginPackage),
			createPluginRegistration(ScrollPluginPackage, {
				defaultBufferSize: 2,
				defaultStrategy: ScrollStrategy.Vertical,
			}),
			createPluginRegistration(RenderPluginPackage, {
				defaultImageType: "image/bmp",
			}),
			createPluginRegistration(TilingPluginPackage, { tileSize: 512 }),
			createPluginRegistration(ZoomPluginPackage, {
				defaultZoomLevel: ZoomMode.FitWidth,
				minZoom: PDF_ZOOM_MIN,
				maxZoom: PDF_ZOOM_MAX,
			}),
			createPluginRegistration(InteractionManagerPluginPackage),
			createPluginRegistration(SelectionPluginPackage, {
				marquee: { enabled: false },
			}),
			createPluginRegistration(SearchPluginPackage),
			createPluginRegistration(BookmarkPluginPackage),
		];
	}, [docId, effectiveSourceBytes, source]);

	if (engineError) {
		return (
			<div className="grid h-full place-items-center p-6 text-center text-destructive text-sm">
				{engineError.message}
			</div>
		);
	}

	if (engineLoading || !engine || !plugins) {
		return (
			<div className="grid h-full place-items-center gap-2 text-muted-foreground text-sm">
				<LoaderCircle className="size-5 animate-spin" />
				<span>{t("reader.loadingPdf")}</span>
			</div>
		);
	}

	return (
		<div className="relative flex h-full min-h-0 flex-col bg-muted/40">
			<EmbedPDF key={docId} engine={engine} plugins={plugins}>
				<DocumentContent documentId={docId}>
					{({ isLoading, isError, isLoaded }) => {
						if (isLoading) {
							return (
								<div className="grid h-full place-items-center gap-2 text-muted-foreground text-sm">
									<LoaderCircle className="size-5 animate-spin" />
									<span>{t("reader.loadingPdf")}</span>
								</div>
							);
						}
						if (isError || !isLoaded) {
							return (
								<div className="grid h-full place-items-center p-6 text-center text-muted-foreground text-sm">
									{t("reader.pdfUnavailable")}
								</div>
							);
						}
						return <MobilePdfViewerInner {...props} docId={docId} />;
					}}
				</DocumentContent>
			</EmbedPDF>
		</div>
	);
});

function MobilePdfViewerInner({
	docId,
	onTranslateSelection,
	onAskSelection,
	onAskPaper,
	onQuoteToNotes,
	onChromeVisibilityChange,
	chromeVisible = true,
}: MobilePdfViewerProps & { docId: string }) {
	const { t } = useTranslation("mobile");
	const { provides: scroll, state: scrollState } = useScroll(docId);
	const { provides: zoom } = useZoom(docId);
	const { provides: selectionCap } = useSelectionCapability();
	const { provides: search, state: searchState } = useSearch(docId);
	const { provides: bookmarkCap } = useBookmarkCapability();

	const [paperTone, setPaperTone] = useState<PdfPaperTone>(() =>
		readPdfPaperTone(),
	);
	const [selection, setSelection] = useState<MobilePdfSelection | null>(null);
	const [outline, setOutline] = useState<PdfBookmarkObject[]>([]);
	const [outlineOpen, setOutlineOpen] = useState(false);
	const [searchOpen, setSearchOpen] = useState(false);
	const [searchQuery, setSearchQuery] = useState("");
	const [pageJumpOpen, setPageJumpOpen] = useState(false);
	const tapStartRef = useRef<{ x: number; y: number; t: number } | null>(null);

	const totalPages = scrollState.totalPages ?? 0;
	const currentPage = scrollState.currentPage ?? 1;

	// Load document outline bookmarks
	useEffect(() => {
		if (!bookmarkCap || totalPages <= 0) return;
		let active = true;
		void bookmarkCap
			.forDocument(docId)
			.getBookmarks()
			.toPromise()
			.then((res) => {
				if (active) setOutline(res?.bookmarks ?? []);
			})
			.catch(() => undefined);
		return () => {
			active = false;
		};
	}, [bookmarkCap, docId, totalPages]);

	// Listen for touch / drag text selections
	useEffect(() => {
		if (!selectionCap) return;
		const scope = selectionCap.forDocument(docId);
		const offEnd = scope.onEndSelection(async () => {
			try {
				const lines = await selectionCap.getSelectedText(docId).toPromise();
				const text = (lines ?? []).join("\n").trim();
				if (!text) {
					setSelection(null);
					return;
				}
				const formatted = scope.getFormattedSelection?.() ?? [];
				const pageIndex = formatted[0]?.pageIndex;
				setSelection({
					text,
					pageNumber:
						typeof pageIndex === "number" ? pageIndex + 1 : currentPage,
				});
			} catch {
				setSelection(null);
			}
		});
		const offChange = scope.onSelectionChange((sel) => {
			if (!sel) setSelection(null);
		});
		return () => {
			offEnd();
			offChange();
		};
	}, [currentPage, docId, selectionCap]);

	// Debounced document search
	useEffect(() => {
		if (!search) return;
		const q = searchQuery.trim();
		if (!q) {
			search.stopSearch();
			return;
		}
		const timer = window.setTimeout(() => {
			void search.searchAllPages(q);
		}, 240);
		return () => window.clearTimeout(timer);
	}, [search, searchQuery]);

	// Scroll to active search hit
	useEffect(() => {
		const hit = searchState.results[searchState.activeResultIndex];
		if (!hit || !scroll) return;
		scroll.scrollToPage({ pageNumber: hit.pageIndex + 1 });
	}, [scroll, searchState.activeResultIndex, searchState.results]);

	const clearSelection = useCallback(() => {
		selectionCap?.forDocument(docId).clear();
		setSelection(null);
	}, [docId, selectionCap]);

	const cycleTone = useCallback(() => {
		const idx = PDF_PAPER_TONES.indexOf(paperTone);
		const next = PDF_PAPER_TONES[(idx + 1) % PDF_PAPER_TONES.length];
		setPaperTone(next);
		writePdfPaperTone(next);
	}, [paperTone]);

	const goToPage = useCallback(
		(page: number) => {
			if (!scroll || totalPages <= 0) return;
			const clamped = Math.max(1, Math.min(totalPages, page));
			scroll.scrollToPage({ pageNumber: clamped });
		},
		[scroll, totalPages],
	);

	const tint = PDF_PAPER_TINT[paperTone];
	const darkPaper = paperTone === "dark";

	const renderPage = useCallback(
		(page: PageLayout) => (
			<div
				key={page.pageIndex}
				className={cn(
					"relative overflow-hidden shadow-sm ring-1",
					PDF_PAPER_SHELL_CLASS[paperTone],
				)}
				style={{
					width: page.width,
					height: page.height,
				}}
			>
				<PagePointerProvider documentId={docId} pageIndex={page.pageIndex}>
					<div
						className={cn(
							"relative size-full",
							darkPaper && PDF_PAGE_RASTER_DARK_CLASS,
						)}
					>
						<RenderLayer documentId={docId} pageIndex={page.pageIndex} />
						<TilingLayer documentId={docId} pageIndex={page.pageIndex} />
					</div>
					{tint ? (
						<div
							aria-hidden
							className="pointer-events-none absolute inset-0 mix-blend-multiply"
							style={{ backgroundColor: tint }}
						/>
					) : null}
					<SearchLayer
						documentId={docId}
						pageIndex={page.pageIndex}
						highlightColor={PDF_SEARCH_SOURCE_HIT_FILL}
						activeHighlightColor={PDF_SEARCH_SOURCE_ACTIVE_FILL}
					/>
					<SelectionLayer documentId={docId} pageIndex={page.pageIndex} />
				</PagePointerProvider>
			</div>
		),
		[darkPaper, docId, paperTone, tint],
	);

	return (
		<div className="relative flex h-full min-h-0 flex-1 flex-col overflow-hidden">
			<div
				className="relative min-h-0 flex-1 overflow-hidden"
				onPointerDown={(event) => {
					tapStartRef.current = {
						x: event.clientX,
						y: event.clientY,
						t: Date.now(),
					};
				}}
				onPointerUp={(event) => {
					const start = tapStartRef.current;
					tapStartRef.current = null;
					if (!start) return;
					const dist = Math.hypot(
						event.clientX - start.x,
						event.clientY - start.y,
					);
					const dt = Date.now() - start.t;
					if (dist < 10 && dt < 280 && !selection) {
						onChromeVisibilityChange?.(!chromeVisible);
					}
				}}
			>
				<Viewport documentId={docId} className="size-full bg-muted/40">
					<GlobalPointerProvider documentId={docId}>
						<ZoomGestureWrapper documentId={docId} enableWheel={false}>
							<Scroller documentId={docId} renderPage={renderPage} />
						</ZoomGestureWrapper>
					</GlobalPointerProvider>
				</Viewport>
			</div>

			{/* Floating selection action pill */}
			<AnimatePresence>
				{selection ? (
					<motion.div
						initial={{ opacity: 0, y: 16, scale: 0.96 }}
						animate={{ opacity: 1, y: 0, scale: 1 }}
						exit={{ opacity: 0, y: 12, scale: 0.96 }}
						transition={{ type: "spring", bounce: 0, duration: 0.24 }}
						className="pointer-events-auto absolute inset-x-3 bottom-[max(4.75rem,calc(4.25rem+env(safe-area-inset-bottom)))] z-30 mx-auto flex max-w-md items-center justify-between gap-1 rounded-2xl border bg-background/92 p-1.5 shadow-xl backdrop-blur-xl"
					>
						<Button
							type="button"
							size="sm"
							variant="ghost"
							className="h-9 flex-1 gap-1.5 rounded-xl text-xs font-medium"
							onClick={() => {
								const sel = selection;
								clearSelection();
								onTranslateSelection(sel);
							}}
						>
							<Languages className="size-4 text-primary" />
							<span>{t("reader.translate")}</span>
						</Button>
						<Button
							type="button"
							size="sm"
							variant="ghost"
							className="h-9 flex-1 gap-1.5 rounded-xl text-xs font-medium"
							onClick={() => {
								const sel = selection;
								clearSelection();
								onAskSelection(sel);
							}}
						>
							<Sparkles className="size-4 text-primary" />
							<span>{t("reader.ask")}</span>
						</Button>
						{onQuoteToNotes ? (
							<Button
								type="button"
								size="sm"
								variant="ghost"
								className="h-9 gap-1 rounded-xl px-2.5 text-xs font-medium"
								onClick={() => {
									const sel = selection;
									clearSelection();
									onQuoteToNotes(sel);
								}}
								aria-label={t("reader.addToNotes")}
							>
								<FilePlus2 className="size-4" />
							</Button>
						) : null}
						<Button
							type="button"
							size="sm"
							variant="ghost"
							className="h-9 gap-1 rounded-xl px-2.5 text-xs font-medium"
							onClick={() => {
								const text = selection.text;
								clearSelection();
								void copyTextToClipboard(text).catch(() => undefined);
							}}
							aria-label={t("reader.copy")}
						>
							<Copy className="size-4" />
						</Button>
						<Button
							type="button"
							size="icon-sm"
							variant="ghost"
							className="size-8 shrink-0 rounded-full text-muted-foreground"
							onClick={clearSelection}
							aria-label={t("settings.closeMenu")}
						>
							<X className="size-3.5" />
						</Button>
					</motion.div>
				) : null}
			</AnimatePresence>

			{/* Floating translucent reader bottom bar */}
			<AnimatePresence>
				{chromeVisible ? (
					<motion.div
						initial={{ opacity: 0, y: 20 }}
						animate={{ opacity: 1, y: 0 }}
						exit={{ opacity: 0, y: 20 }}
						transition={{ type: "spring", bounce: 0, duration: 0.28 }}
						className="pointer-events-none absolute inset-x-3 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-20 flex justify-center"
					>
						<div className="pointer-events-auto flex items-center gap-1 rounded-2xl border bg-background/88 px-2 py-1.5 shadow-lg backdrop-blur-xl">
							<Button
								type="button"
								variant="ghost"
								size="icon-sm"
								className="size-9 rounded-xl"
								aria-label={t("reader.outline")}
								disabled={outline.length === 0}
								onClick={() => setOutlineOpen(true)}
							>
								<List className="size-4" />
							</Button>
							<Button
								type="button"
								variant="ghost"
								size="icon-sm"
								className="size-9 rounded-xl"
								aria-label={t("reader.search")}
								onClick={() => setSearchOpen(true)}
							>
								<Search className="size-4" />
							</Button>

							<button
								type="button"
								onClick={() => setPageJumpOpen(true)}
								className="mx-0.5 flex h-9 min-w-16 items-center justify-center rounded-xl bg-muted/60 px-2.5 font-medium text-xs tabular-nums transition-colors active:scale-95"
							>
								{totalPages > 0 ? `${currentPage} / ${totalPages}` : "—"}
							</button>

							<Button
								type="button"
								variant="ghost"
								size="icon-sm"
								className="size-9 rounded-xl text-primary"
								aria-label={t("reader.askPaper")}
								onClick={() => onAskPaper(currentPage)}
							>
								<Sparkles className="size-4" />
							</Button>
							<Button
								type="button"
								variant="ghost"
								size="icon-sm"
								className="size-9 rounded-xl"
								aria-label={t("reader.paperTone")}
								onClick={cycleTone}
							>
								<Palette className="size-4" />
							</Button>
							<Button
								type="button"
								variant="ghost"
								size="icon-sm"
								className="size-9 rounded-xl"
								aria-label={t("reader.fitWidth")}
								onClick={() => zoom?.requestZoom(ZoomMode.FitWidth)}
							>
								<Maximize2 className="size-4" />
							</Button>
						</div>
					</motion.div>
				) : null}
			</AnimatePresence>

			{/* Outline TOC Sheet */}
			<MobileBottomSheet
				open={outlineOpen}
				onClose={() => setOutlineOpen(false)}
				title={t("reader.outline")}
				closeLabel={t("settings.closeMenu")}
			>
				{outline.length === 0 ? (
					<p className="px-4 py-8 text-center text-muted-foreground text-sm">
						{t("reader.outlineEmpty")}
					</p>
				) : (
					<OutlineList
						items={outline}
						depth={0}
						onJump={(pageIndex) => {
							goToPage(pageIndex + 1);
							setOutlineOpen(false);
						}}
					/>
				)}
			</MobileBottomSheet>

			{/* Find in PDF Sheet */}
			<MobileBottomSheet
				open={searchOpen}
				onClose={() => {
					setSearchOpen(false);
					setSearchQuery("");
					search?.stopSearch();
				}}
				title={t("reader.search")}
				closeLabel={t("settings.closeMenu")}
				heightClassName="max-h-[45dvh]"
			>
				<div className="space-y-3 px-4 py-4">
					<div className="flex items-center gap-2">
						<Input
							value={searchQuery}
							onChange={(event) => setSearchQuery(event.target.value)}
							placeholder={t("reader.searchPlaceholder")}
							autoFocus
							className="h-10 flex-1 rounded-xl text-base md:text-sm"
						/>
						<Button
							type="button"
							size="icon"
							variant="outline"
							className="size-10 shrink-0 rounded-xl"
							disabled={searchState.total === 0}
							onClick={() => search?.previousResult()}
							aria-label={t("reader.prevMatch")}
						>
							<ChevronUp className="size-4" />
						</Button>
						<Button
							type="button"
							size="icon"
							variant="outline"
							className="size-10 shrink-0 rounded-xl"
							disabled={searchState.total === 0}
							onClick={() => search?.nextResult()}
							aria-label={t("reader.nextMatch")}
						>
							<ChevronDown className="size-4" />
						</Button>
					</div>
					{searchQuery.trim() ? (
						<p className="text-muted-foreground text-xs tabular-nums">
							{searchState.total > 0
								? `${searchState.activeResultIndex + 1} / ${searchState.total}`
								: t("reader.noMatches")}
						</p>
					) : null}
				</div>
			</MobileBottomSheet>

			{/* Page Scrubber Sheet */}
			<MobileBottomSheet
				open={pageJumpOpen}
				onClose={() => setPageJumpOpen(false)}
				title={t("reader.jumpToPage")}
				closeLabel={t("settings.closeMenu")}
				heightClassName="max-h-[40dvh]"
			>
				<div className="space-y-4 px-5 py-5">
					<div className="flex items-center justify-between text-sm font-medium tabular-nums">
						<span>{t("reader.pageLabel", { page: currentPage })}</span>
						<span className="text-muted-foreground">/ {totalPages}</span>
					</div>
					<input
						type="range"
						min={1}
						max={Math.max(1, totalPages)}
						value={currentPage}
						onChange={(event) => goToPage(Number(event.target.value))}
						className="w-full accent-primary"
					/>
				</div>
			</MobileBottomSheet>
		</div>
	);
}

function OutlineList({
	items,
	depth,
	onJump,
}: {
	items: PdfBookmarkObject[];
	depth: number;
	onJump: (pageIndex: number) => void;
}) {
	return (
		<ul className="divide-y">
			{items.map((item) => {
				const destPage =
					item.target?.type === "destination"
						? item.target.destination.pageIndex
						: item.target?.type === "action" &&
								"destination" in item.target.action &&
								item.target.action.destination
							? item.target.action.destination.pageIndex
							: null;
				return (
					<li key={`${depth}-${destPage ?? "none"}-${item.title}`}>
						<button
							type="button"
							disabled={destPage === null}
							onClick={() => {
								if (destPage !== null) onJump(destPage);
							}}
							style={{ paddingLeft: `${1 + depth * 1}rem` }}
							className="flex min-h-11 w-full items-center justify-between gap-2 pr-4 py-2.5 text-left text-sm transition-colors active:bg-muted/60 disabled:opacity-50"
						>
							<span className="line-clamp-2 min-w-0 flex-1">{item.title}</span>
							{destPage !== null ? (
								<span className="shrink-0 text-muted-foreground text-xs tabular-nums">
									{destPage + 1}
								</span>
							) : null}
						</button>
						{item.children && item.children.length > 0 ? (
							<OutlineList
								items={item.children}
								depth={depth + 1}
								onJump={onJump}
							/>
						) : null}
					</li>
				);
			})}
		</ul>
	);
}
