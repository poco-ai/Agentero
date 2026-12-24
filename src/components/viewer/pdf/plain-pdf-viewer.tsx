import { localEngine } from "@embedpdf/engine";
import {
	FontCharset,
	type PdfBookmarkObject,
	PdfZoomMode,
} from "@embedpdf/models";
import { interactionPlugin } from "@embedpdf/react/interaction";
import { LinkLayer, linkPlugin } from "@embedpdf/react/link";
import {
	outlinePlugin,
	useOutline,
	useOutlineState,
} from "@embedpdf/react/outline";
import { RenderLayer, renderPlugin } from "@embedpdf/react/render";
import {
	DocumentGate,
	type OpenInput,
	useDocuments,
	Viewer,
} from "@embedpdf/react/runtime";
import {
	SearchLayer,
	searchPlugin,
	useSearch,
	useSearchState,
} from "@embedpdf/react/search";
import {
	SelectionClipboard,
	SelectionLayer,
	selectionPlugin,
	useSelection,
} from "@embedpdf/react/selection";
import {
	Stage,
	type StageViewState,
	stagePlugin,
	useStage,
	useStageState,
} from "@embedpdf/react/stage";
import {
	type ReactElement,
	type RefObject,
	use,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useSettings } from "@/hooks/use-app-stores";
import { errorText } from "@/lib/core/error";
import { cn } from "@/lib/core/utils";
import { embedPdfDocumentId } from "@/lib/pdf/document-id";
import {
	ownsPdfKeyboard,
	pdfSurfaceOwnsFind,
} from "@/lib/pdf/keyboard-ownership";
import { EMBED_PAGE_ATTR } from "@/lib/pdf/page-dom";
import {
	PDF_PAGE_RASTER_DARK_CLASS,
	PDF_PAPER_TINT,
} from "@/lib/pdf/page-theme";
import {
	type PdfNavigationRegion,
	registerPdfNavigationOwner,
} from "@/lib/pdf/pending-pdf-page";
import { loadSystemCjkFontFallback } from "@/lib/pdf/system-font-fallback";
import { PDF_ZOOM_MAX, PDF_ZOOM_MIN } from "@/lib/pdf/zoom";
import { notifyError } from "@/lib/platform/notify";
import { markOnce } from "@/lib/platform/perf";
import { normalizeFindSeed } from "@/lib/shell/find-seed";
import { isFindShortcut } from "@/lib/shell/shortcuts";
import { PageBookmarkButton } from "./chrome/page-bookmark-button";
import { PdfBottomBar } from "./chrome/pdf-bottom-bar";
import { PdfFindBar } from "./chrome/pdf-find-bar";
import { PdfLeftToolbar } from "./chrome/pdf-left-toolbar";
import { PdfOutlinePanel } from "./chrome/pdf-outline-panel";
import {
	usePageBookmarks,
	usePdfBookmarkEditor,
} from "./hooks/use-pdf-bookmark-editor";
import { usePdfLeftPanels } from "./hooks/use-pdf-left-panels";
import { usePdfPaperTone } from "./hooks/use-pdf-paper-tone";
import { usePdfSyncTex } from "./hooks/use-pdf-synctex";
import { usePdfVimKeys } from "./hooks/use-pdf-vim-keys";
import { usePlainPdfWritingSelection } from "./hooks/use-plain-pdf-writing-selection";
import type { PdfViewerProps } from "./types";

const plugins = [
	interactionPlugin(),
	stagePlugin({
		minZoom: PDF_ZOOM_MIN,
		maxZoom: PDF_ZOOM_MAX,
		zoom: { mode: "fit-width" },
	}),
	renderPlugin(),
	selectionPlugin(),
	searchPlugin(),
	linkPlugin(),
	outlinePlugin(),
];
// Viewer owns each engine and requires a synchronous factory. Suspend until
// the shared font URL is ready so even the first page uses the fallback.
const engineFactory = loadSystemCjkFontFallback().then((config) => {
	const cjk = config?.fonts[FontCharset.GB2312];
	return () =>
		localEngine({ fallbackFonts: cjk ? [{ key: "system-cjk", ...cjk }] : [] });
});

export default function PlainPdfViewer({
	source,
	sourceBytes,
	docId,
	legacy,
	loadingFallback,
	...props
}: PdfViewerProps & { legacy: ReactElement }) {
	const savedView = useRef<{ baseId: string; view: StageViewState } | null>(
		null,
	);
	const baseId = docId?.trim() || source || "pdf";
	const id = embedPdfDocumentId(baseId, sourceBytes ?? null);
	// The worker can transfer the buffer. Allocate the copy per attempt, including StrictMode remounts.
	const open = async (): Promise<OpenInput> => {
		if (sourceBytes)
			return { kind: "bytes", id, bytes: new Uint8Array(sourceBytes.slice(0)) };
		const response = await fetch(source?.trim() ?? "");
		if (!response.ok) throw new Error(response.statusText);
		return {
			kind: "bytes",
			id,
			bytes: new Uint8Array(await response.arrayBuffer()),
		};
	};
	return (
		<Viewer
			key={sourceBytes ? id : JSON.stringify([id, source])}
			engine={use(engineFactory)}
			plugins={plugins}
			initialDocuments={[{ source: open }]}
			fallback={loadingFallback}
			renderError={() => legacy}
		>
			<DocumentGate
				fallback={loadingFallback}
				error={() => legacy}
				locked={() => legacy}
			>
				<Reader
					{...props}
					baseId={baseId}
					docId={id}
					sourceBytes={sourceBytes}
					savedView={savedView}
				/>
			</DocumentGate>
		</Viewer>
	);
}

// The existing editor writes the original PDF objects by tree position. Preserve the
// full outline order and resolve object references to zero-based page indices.
function usePlainOutline({
	baseId,
	pdfPath,
	sourceBytes,
	currentPage,
}: Pick<PdfViewerProps, "pdfPath" | "sourceBytes"> & {
	baseId: string;
	currentPage: number;
}) {
	const documents = useDocuments();
	const stage = useStage();
	const capability = useOutline();
	const items = useOutlineState((s) => s.items);
	const ready = useOutlineState((s) => s.status === "ready" && !s.incomplete);
	useEffect(() => {
		void capability.ensureLoaded().catch(() => {});
	}, [capability]);
	const outline = useMemo(() => {
		const roots: PdfBookmarkObject[] = [];
		const parents = new Map<number, PdfBookmarkObject[]>();
		for (const item of items) {
			const children: PdfBookmarkObject[] = [];
			parents.set(item.ref.objectNumber, children);
			const siblings = item.parent
				? parents.get(item.parent.objectNumber)
				: roots;
			const pageIndex =
				item.target?.kind === "goto"
					? documents.getPageIndex(item.target.destination.page)
					: -1;
			siblings?.push({
				title: item.title,
				children,
				target:
					pageIndex < 0
						? undefined
						: {
								type: "destination",
								destination: {
									pageIndex,
									view: [],
									zoom: { mode: PdfZoomMode.Unknown },
								},
							},
			});
		}
		return roots;
	}, [documents, items]);
	const editor = usePdfBookmarkEditor({
		path: pdfPath ?? null,
		bytes: sourceBytes ?? null,
		outline,
		ready,
	});
	const { activePanel, togglePanel } = usePdfLeftPanels(pdfPath ?? baseId);
	const { bookmarkedPages, handleBookmarkPage } = usePageBookmarks(editor);
	return {
		editor,
		bookmarkedPages,
		handleBookmarkPage,
		chrome:
			!outline.length && !editor.canEdit ? null : (
				<>
					<PdfLeftToolbar
						canEditBookmarks={editor.canEdit}
						outline={outline}
						activePanel={activePanel}
						onTogglePanel={togglePanel}
						paperPath={null}
						visible
						plainViewer
					/>
					{activePanel === "outline" && (
						<PdfOutlinePanel
							editor={editor}
							currentPage={currentPage}
							outline={outline}
							onGoToPage={(p) => stage.goToPage(p - 1)}
						/>
					)}
				</>
			),
	};
}

function Reader({
	docId,
	texRootPath,
	syncTexScope,
	cloudSyncBackward,
	savedView,
	pdfPath,
	sourceBytes,
	baseId,
	onDocumentLoad,
	className,
	isActive,
	showBottomBar,
}: Pick<
	PdfViewerProps,
	| "syncTexScope"
	| "texRootPath"
	| "cloudSyncBackward"
	| "onDocumentLoad"
	| "className"
	| "isActive"
	| "showBottomBar"
	| "pdfPath"
	| "sourceBytes"
> & {
	baseId: string;
	docId: string;
	savedView: RefObject<{ baseId: string; view: StageViewState } | null>;
}) {
	const host = useRef<HTMLDivElement>(null);
	const stage = useStage();
	const { currentPageIndex, pageCount, zoomLevel } = useStageState();
	const { pdfTone, setPdfTone } = usePdfPaperTone();
	const tint = PDF_PAPER_TINT[pdfTone];
	const strategy = useSettings((s) => s.pdfScrollStrategy);
	const spread = useSettings((s) => s.pdfSpreadMode);
	const focused = useRef(false);
	const page = currentPageIndex + 1;
	const { editor, bookmarkedPages, handleBookmarkPage, chrome } =
		usePlainOutline({ baseId, currentPage: page, pdfPath, sourceBytes });
	const [field, setField] = useState(String(page));
	useEffect(() => {
		if (!focused.current) setField(String(page));
	}, [page]);
	useEffect(() => {
		markOnce("pdf_first_page", { anchor: "open", ok: true });
		onDocumentLoad?.({ ok: true });
	}, [onDocumentLoad]);
	useEffect(() => {
		stage.updateSettings({
			layout: strategy === "horizontal" ? "horizontal" : "vertical",
			flow: strategy === "paginated" ? "paged" : "continuous",
			spread: strategy === "paginated" ? "none" : spread,
		});
	}, [stage, strategy, spread]);
	const onLayoutReady = useCallback(
		(ready: () => void) => {
			const check = () => {
				const size = stage.getViewportSize();
				if (pageCount > 0 && size.width && size.height) ready();
			};
			const off = stage.onViewportChanged(check);
			check();
			return off;
		},
		[stage, pageCount],
	);
	const documents = useDocuments();
	const [focus, setFocus] = useState<PdfNavigationRegion | null>(null);
	useEffect(() => {
		if (!focus) return;
		const timeout = setTimeout(() => setFocus(null), 1800);
		return () => clearTimeout(timeout);
	}, [focus]);
	const revealRegion = useCallback(
		(region: PdfNavigationRegion) => {
			const { pageIndex, bbox } = region;
			const size = documents.getPage(pageIndex)?.size;
			if (!size) return false;
			stage.reveal(pageIndex, {
				rect: {
					x: bbox.x * size.width,
					y: bbox.y * size.height,
					width: bbox.w * size.width,
					height: bbox.h * size.height,
				},
				align: { y: 0.35 },
			});
			setFocus(region);
			return true;
		},
		[documents, stage],
	);
	useEffect(() => {
		const saved = savedView.current;
		const owner = registerPdfNavigationOwner(baseId, {
			navigate(target) {
				if (
					target.region?.pageIndex === target.page - 1 &&
					revealRegion(target.region)
				)
					return true;
				stage.goToPage(target.page - 1);
				return true;
			},
			restore: () => {
				if (saved?.baseId === baseId && saved.view.pageIndex < pageCount)
					stage.applyViewState(saved.view);
				return true;
			},
		});
		const off = onLayoutReady(() => owner.layoutReady(pageCount));
		const save = stage.onCameraChanged(() => {
			if (stage.getViewportSize().width)
				savedView.current = { baseId, view: stage.getViewState() };
		});
		return () => {
			off();
			save();
			owner.dispose();
		};
	}, [baseId, stage, pageCount, savedView, onLayoutReady, revealRegion]);
	usePdfSyncTex({
		docId,
		tabId: baseId,
		pdfPath,
		rootPath: texRootPath,
		scope: syncTexScope,
		cloudSyncBackward,
		isActive: isActive ?? true,
		hostRef: host,
		onLayoutReady,
		currentPageIndex: () => stage.getCurrentPageIndex(),
		getPage(index) {
			const page = documents.getPage(index);
			// v3 reports degrees. The shared click geometry takes quarter turns.
			return page
				? {
						size: page.size,
						rotation: ((page.rotation + stage.getViewRotation()) % 360) / 90,
					}
				: null;
		},
		navigate: revealRegion,
	});

	const search = useSearch();
	const selection = useSelection();
	usePlainPdfWritingSelection({
		enabled: syncTexScope === "writing" && isActive !== false,
		path: pdfPath,
		host,
		stage,
		selection,
	});
	usePdfVimKeys({
		documentId: docId,
		active: isActive ?? true,
		hostRef: host,
		totalPages: pageCount,
		onFindNext: () => search.nextHit(),
		onFindPrev: () => search.previousHit(),
		navigation: () => ({
			height: stage.getViewportSize().height,
			goToPage: (page) => stage.goToPage(page - 1, { behavior: "instant" }),
			stepPage: (direction) =>
				direction > 0
					? stage.nextPage({ behavior: "instant" })
					: stage.previousPage({ behavior: "instant" }),
			scrollBy: (left, top) => stage.scrollBy({ left, top }),
		}),
	});

	const { activeHitIndex, hitCount } = useSearchState();
	const [query, setQuery] = useState("");
	const [open, setOpen] = useState(false);
	const input = useRef<HTMLInputElement>(null);
	useEffect(() => {
		if (isActive === false) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.defaultPrevented) return;
			if (
				!e.metaKey &&
				!e.ctrlKey &&
				!e.altKey &&
				ownsPdfKeyboard({ host: host.current, target: e.target, active: true })
			) {
				if (e.key === "+" || e.key === "=") stage.zoomIn();
				else if (e.key === "-") stage.zoomOut();
				else if (
					!e.shiftKey &&
					(e.key === "ArrowDown" || e.key === "ArrowUp")
				) {
					const down = e.key === "ArrowDown";
					if (strategy === "horizontal" || strategy === "paginated") {
						if (down) stage.nextPage();
						else stage.previousPage();
					} else stage.scrollBy({ top: down ? 72 : -72 });
				} else return;
				e.preventDefault();
				return;
			}
			if (!isFindShortcut(e) || !pdfSurfaceOwnsFind(host.current)) return;
			e.preventDefault();
			setOpen(true);
			input.current?.focus();
			void selection
				.readText()
				.then((text) => {
					// The bar may be closed again while the selection is read.
					const field = input.current;
					// Multi-line selections cannot seed a single-line query.
					const seed = normalizeFindSeed(text);
					if (!seed || !field) return;
					setQuery(seed);
					field.focus();
					field.select();
				})
				.catch(() => undefined);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [isActive, stage, strategy, selection]);
	useEffect(() => {
		if (open) input.current?.focus();
	}, [open]);
	useEffect(() => {
		const text = query.trim();
		if (!text) {
			search.clear();
			return;
		}
		const controller = new AbortController();
		const timer = setTimeout(() => {
			void search
				.search({ text }, { signal: controller.signal })
				.then(() => {
					if (!controller.signal.aborted) search.revealActiveHit();
				})
				.catch((error) => {
					if (!controller.signal.aborted) notifyError(errorText(error));
				});
		}, 250);
		return () => {
			clearTimeout(timer);
			controller.abort();
		};
	}, [query, search]);
	return (
		<div
			ref={host}
			id="agentero-pdf-host"
			data-pdf-root
			data-pdf-viewport
			className={cn(
				"group/pdf-page relative h-full min-h-0 min-w-0 overflow-hidden",
				className,
			)}
		>
			<Stage
				style={{ height: "100%" }}
				pageChrome={
					editor.canEdit
						? ({ pageIndex }) => (
								<div className="pointer-events-none absolute inset-0 [&>button]:pointer-events-auto">
									<PageBookmarkButton
										pageIndex={pageIndex}
										pageBookmarked={bookmarkedPages.has(pageIndex)}
										onBookmarkPage={handleBookmarkPage}
										bookmarkSaving={editor.draft?.saving}
										pdfDark={pdfTone === "dark"}
									/>
								</div>
							)
						: undefined
				}
			>
				{({ pageIndex }) => (
					<div
						{...{ [EMBED_PAGE_ATTR]: pageIndex }}
						className="absolute inset-0"
					>
						<div
							className={cn(
								"absolute inset-0 isolate bg-white",
								pdfTone === "dark" && PDF_PAGE_RASTER_DARK_CLASS,
							)}
						>
							<RenderLayer />
							{tint && (
								<div
									className="pointer-events-none absolute inset-0 mix-blend-multiply"
									style={{ backgroundColor: tint }}
								/>
							)}
						</div>
						<SearchLayer />
						<SelectionLayer />
						<LinkLayer />
						{focus?.pageIndex === pageIndex && (
							<div
								key={focus.id}
								className="pointer-events-none absolute rounded-sm border citation-focus-flash pdf-mark-citation-flash"
								style={{
									left: `${focus.bbox.x * 100}%`,
									top: `${focus.bbox.y * 100}%`,
									width: `${focus.bbox.w * 100}%`,
									height: `${focus.bbox.h * 100}%`,
								}}
							/>
						)}
					</div>
				)}
			</Stage>
			<SelectionClipboard target={host} />
			{chrome}
			<PdfFindBar
				open={open}
				inputRef={input}
				query={query}
				onQueryChange={setQuery}
				total={hitCount}
				activeResultIndex={activeHitIndex}
				onFindNext={() => search.nextHit()}
				onFindPrev={() => search.previousHit()}
				onClose={() => {
					setOpen(false);
					setQuery("");
				}}
			/>
			{showBottomBar && (
				<PdfBottomBar
					totalPages={pageCount}
					currentPage={page}
					onGoToPage={(p) => stage.goToPage(p - 1)}
					pageField={field}
					onPageFieldChange={setField}
					pageFocusedRef={focused}
					onCommitPageField={() => {
						const n = Number(field);
						if (Number.isInteger(n) && n > 0 && n <= pageCount)
							stage.goToPage(n - 1);
						setField(String(page));
					}}
					pdfTone={pdfTone}
					onSetPdfTone={setPdfTone}
					zoomLevel={zoomLevel}
					onZoomChange={(zoom) => stage.zoomTo(zoom)}
					onFitWidth={() => stage.fitWidth()}
				/>
			)}
		</div>
	);
}
