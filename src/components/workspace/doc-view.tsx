import { Loader2 } from "lucide-react";
import { lazy, memo, Suspense, useCallback, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { PapersLibrary } from "@/components/library/papers-library";
import { PlazaTabView } from "@/components/plaza/plaza-tab-view";
import { PageSkeleton, Skeleton } from "@/components/ui/skeleton";
import type { PdfViewerHandle } from "@/components/viewer";
import { HtmlViewer, ImageViewer } from "@/components/viewer";
import { LocalHtmlViewer } from "@/components/viewer/local-html-viewer";
import { RecycleBinView } from "@/components/workspace/recycle-bin-view";
import { TexProjectView } from "@/components/writing/tex-project-view";
import { useSharedWritingEditor } from "@/components/writing/writing-cloud-context";
import type { HtmlPreviewGrant } from "@/generated/bindings";
import { useSettings } from "@/hooks/use-app-stores";
import { errorText } from "@/lib/core/error";
import { boardVaultPath } from "@/lib/experiments/board-vault";
import {
	campaignIdFromVirtualPath,
	isCampaignVirtualPath,
} from "@/lib/experiments/path";
import type { PaperLibraryRow, PaperMetadata } from "@/lib/paper";
import { isRemoteArxivPath } from "@/lib/paper";
import type { PdfVisualSessionTrace } from "@/lib/pdf/agent-trace/types";
import type { PdfAskThread } from "@/lib/pdf/ask/types";
import type { PdfHighlight } from "@/lib/pdf/highlight/types";
import { notifyError } from "@/lib/platform/notify";
import type { LibraryColumnPref } from "@/lib/settings";
import { isMarkdownPath, paperRelFromNotes } from "@/lib/vault";
import type { WikiRenameHeadingRequest } from "@/lib/wiki";
import type { SaveTarget } from "@/lib/workspace/autosave";
import {
	openWritingFile,
	rememberWritingSource,
} from "@/lib/workspace/navigation";
import { updateTab } from "@/lib/workspace/store";
import {
	type DocTab,
	displayedPdfPath,
	tabIsPaperNotes,
} from "@/lib/workspace/tabs";
import {
	isHtmlPath,
	isPlainPdfPath,
	viewerModeSpec,
} from "@/lib/workspace/viewer";
import { isWritingSource } from "@/lib/workspace/writing-focus";
import {
	isWritingPath,
	resolveWritingTarget,
} from "@/lib/writing/project-target";

// Heavyweight viewers are lazy-loaded so the EmbedPDF (PDFium) and Plate
// editor bundles stay out of the initial chunk and are fetched on first use.
const PdfViewer = lazy(() =>
	import("@/components/viewer/pdf/pdf-viewer").then((m) => ({
		default: m.PdfViewer,
	})),
);
const MarkdownEditor = lazy(() =>
	import("@/components/editor").then((m) => ({
		default: m.MarkdownEditor,
	})),
);

const TableViewer = lazy(() =>
	import("@/components/research-table/table-viewer").then((m) => ({
		default: m.TableViewer,
	})),
);
const TextEditor = lazy(() =>
	import("@/components/viewer/text-editor").then((m) => ({
		default: m.TextEditor,
	})),
);
const TexLiveViewer = lazy(() =>
	import("@/components/viewer/texlive/tex-live-viewer").then((m) => ({
		default: m.TexLiveViewer,
	})),
);
// Zen pulls the whole Agent panel (composer, transcript, ACP hooks); keep it
// out of the initial workspace chunk like the right-rail panel does.
const ZenView = lazy(() =>
	import("@/components/agent/zen/zen-view").then((m) => ({
		default: m.ZenView,
	})),
);
// An Agent conversation moved out of the rail; the registry keeps its store
// alive across the move.
const AgentDockView = lazy(() =>
	import("@/components/workspace/agent-dock-view").then((m) => ({
		default: m.AgentDockView,
	})),
);

const ExperimentsPanel = lazy(() =>
	import("@/components/experiments/experiments-panel").then((m) => ({
		default: m.ExperimentsPanel,
	})),
);
const CampaignView = lazy(() =>
	import("@/components/experiments/campaign-view").then((m) => ({
		default: m.CampaignView,
	})),
);

/** Library-tab-only props (ignored by PDF / editor / trash). */
export type DocViewLibraryProps = {
	papers: PaperLibraryRow[];
	loading: boolean;
	query: string;
	onQueryChange: (query: string) => void;
	/** Vault-relative folder scope; null = full library. */
	scopePath: string | null;
	onNavigateFolder?: (path: string | null) => void;
	columns: LibraryColumnPref[];
	onColumnsChange: (columns: LibraryColumnPref[]) => void;
	rescanning: boolean;
	onOpenPaper: (paper: PaperMetadata) => void;
	onRescan: () => void;
};

/** Markdown / NOTES editor props. */
export type DocViewEditorProps = {
	fontSize: number;
	/** CSS font-family stack; omit/undefined keeps app theme font. */
	fontFamily?: string;
	/** Unitless line-height for body text. */
	lineHeight?: number;
	showToolbar: boolean;
	notesPlaceholder: string;
	markdownPlaceholder: string;
	onPersistFile: (
		path: string,
		md: string,
		lastSaved: string,
		tabId: string,
	) => Promise<boolean>;
	onResolveMarkdownConflict?: (
		tabId: string,
		action: "keep" | "load" | "hold",
		disk: string,
	) => void;
	onAssetsChanged: () => void;
	onTabPatch: (id: string, patch: Partial<DocTab>) => void;
	onRenameHeading?: (
		path: string,
		request: Omit<WikiRenameHeadingRequest, "path">,
	) => Promise<void>;
};

/** PDF viewer props. */
export type DocViewPdfProps = {
	plainViewer?: boolean;
	onOpenSettings: () => void;
	registerHandle: (tabId: string, handle: PdfViewerHandle | null) => void;
	onHighlightsChange: (tabId: string, list: PdfHighlight[]) => void;
	onAsksChange: (tabId: string, list: PdfAskThread[]) => void;
	onVisualTracesChange: (tabId: string, list: PdfVisualSessionTrace[]) => void;
};

/** Plain-text (CodeMirror) editor props. */
export type DocViewTextProps = {
	onPersistFile: SaveTarget["onPersist"];
	/** ⌘S manual save: flush landed — TeX compiles here, others no-op. */
	onManualSave: (path: string) => void;
	onTabPatch: (id: string, patch: Partial<DocTab>) => void;
};

type DocumentContentProps = {
	/** Primary tab or split pane (shared fields). */
	tab: DocTab;
	active: boolean;
	/**
	 * Whether this tab should stay mounted even when inactive (LRU of recently
	 * viewed PDFs / Markdown editors, plus every group-visible panel). When
	 * false and inactive, the heavyweight content (PDF viewer or Plate editor)
	 * unmounts — PDF releases its engine document, the editor drops back to a
	 * placeholder. State needed for restore is persisted on the tab.
	 */
	keepMounted: boolean;
	vaultPath: string | null;
	library?: DocViewLibraryProps;
	editor?: DocViewEditorProps;
	pdf?: DocViewPdfProps;
	text?: DocViewTextProps;
	onTrashChanged?: () => void;
	/** Bump to reload recycle bin after Empty Recycle Bin from the sidebar. */
	trashReloadSignal?: number;
	localHtmlGrant?: HtmlPreviewGrant;
};

export type DocViewProps = DocumentContentProps &
	Required<
		Pick<
			DocumentContentProps,
			"library" | "editor" | "pdf" | "text" | "onTrashChanged"
		>
	>;

type TabSkeletonShape = "article" | "page" | "table";

function tabSkeletonShape(tab: DocTab): TabSkeletonShape {
	if (
		tab.kind === "library" ||
		tab.kind === "trash" ||
		tab.kind === "experiments" ||
		tab.mode === "research-table"
	) {
		return "table";
	}
	if (
		tab.mode === "pdf" ||
		tab.mode === "translation" ||
		tab.texLive ||
		tab.texCompiling
	) {
		return "page";
	}
	return "article";
}

function TabLoadingSkeleton({
	shape = "article",
}: {
	shape?: TabSkeletonShape;
}) {
	if (shape === "page") {
		return <PageSkeleton className="bg-muted/20" />;
	}
	if (shape === "table") {
		return (
			<div
				className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden bg-background p-3"
				aria-busy="true"
				role="status"
			>
				<Skeleton className="h-8 w-full" />
				{["one", "two", "three", "four", "five", "six"].map((key) => (
					<div key={key} className="flex h-10 items-center gap-4 px-2">
						<Skeleton className="h-3 w-1/2" />
						<Skeleton className="h-3 w-16" />
						<Skeleton className="h-3 w-12" />
					</div>
				))}
			</div>
		);
	}
	return (
		<div
			className="flex min-h-0 flex-1 flex-col gap-4 overflow-hidden bg-muted/20 p-4"
			aria-busy="true"
			role="status"
		>
			<Skeleton className="h-8 w-2/5" />
			<div className="flex min-h-0 flex-1 flex-col gap-3 rounded-md border bg-background/40 p-4">
				<Skeleton className="h-4 w-3/4" />
				<Skeleton className="h-3 w-full" />
				<Skeleton className="h-3 w-11/12" />
				<Skeleton className="h-3 w-4/5" />
				<div className="mt-4 space-y-3">
					<Skeleton className="h-3 w-full" />
					<Skeleton className="h-3 w-5/6" />
					<Skeleton className="h-3 w-2/3" />
				</div>
			</div>
		</div>
	);
}

/**
 * Compiled-PDF pane while its LaTeX compile is still running: a minimal
 * centered hint (the bytes do not exist on disk yet).
 */
function TexCompilingPlaceholder() {
	const { t } = useTranslation("app");
	return (
		<div className="relative min-h-0 flex-1">
			<PageSkeleton label={t("tabs.texCompiling")} className="bg-muted/20" />
			<p
				aria-hidden="true"
				className="pointer-events-none absolute inset-x-0 bottom-8 text-center text-muted-foreground text-xs"
			>
				{t("tabs.texCompiling")}
			</p>
		</div>
	);
}

function TexCompilingIndicator() {
	const { t } = useTranslation("app");
	return (
		<div
			role="status"
			aria-live="polite"
			className="pointer-events-none absolute bottom-12 left-1/2 z-30 flex -translate-x-1/2 items-center gap-2 rounded-full border bg-background/95 px-3 py-1.5 text-xs shadow-raised"
		>
			<Loader2
				className="size-3.5 animate-spin motion-reduce:animate-none"
				aria-hidden
			/>
			{t("tabs.texCompiling")}
		</div>
	);
}

/**
 * DocView routes by tab kind/mode and only reads the matching domain props.
 * Compare just the fields the active branch consumes so a change in one
 * domain (e.g. library query keystrokes) does not re-render PDF / editor
 * panes. The mode → props-domain mapping comes from the viewer registry
 * (`props` in viewer/index.ts) — a hand-written mirror of the render switch
 * below whose correspondence is pinned by
 * test/workspace-viewer-modes.test.ts, not enforced structurally.
 */
function docViewPropsEqual(
	prev: DocumentContentProps,
	next: DocumentContentProps,
): boolean {
	if (
		prev.tab !== next.tab ||
		prev.active !== next.active ||
		prev.keepMounted !== next.keepMounted ||
		prev.localHtmlGrant !== next.localHtmlGrant ||
		prev.vaultPath !== next.vaultPath
	) {
		return false;
	}
	const tab = next.tab;
	if (!tab.loaded) return true;
	if (tab.kind === "library") return prev.library === next.library;
	if (tab.kind === "trash") {
		return (
			prev.onTrashChanged === next.onTrashChanged &&
			prev.trashReloadSignal === next.trashReloadSignal
		);
	}
	if (tab.kind === "plaza") return true;
	if (tab.kind === "zen") return true;
	if (tab.kind === "experiments") return true;
	// The Agent panel reads its title and session ref straight from the tab.
	if (tab.kind === "agent") return prev.tab === next.tab;
	switch (viewerModeSpec(tab.mode).props) {
		case "editor":
			return prev.editor === next.editor;
		case "text":
			return prev.text === next.text;
		case "pdf":
			return prev.pdf === next.pdf;
		case "none":
			return true;
	}
}

/** Document content router by tab.kind / mode (library, trash, editor, PDF, image, HTML). */
export const DocumentContent = memo(function DocumentContent({
	tab,
	active,
	keepMounted,
	vaultPath,
	library,
	editor,
	pdf,
	text,
	onTrashChanged,
	trashReloadSignal = 0,
	localHtmlGrant,
}: DocumentContentProps) {
	const plazaEnabled = useSettings((s) => s.plazaEnabled);
	const cloud = useSharedWritingEditor(tab.path);
	// Bind tab.id once per tab so PdfViewer's memo bails out when only the tab
	// record changes (highlight / ask patches via updateTab).
	const handlePdfHandle = useCallback(
		(handle: PdfViewerHandle | null) => pdf?.registerHandle(tab.id, handle),
		[pdf, tab.id],
	);
	const handlePdfHighlightsChange = useCallback(
		(list: PdfHighlight[]) => pdf?.onHighlightsChange(tab.id, list),
		[pdf, tab.id],
	);
	const handlePdfAsksChange = useCallback(
		(list: PdfAskThread[]) => pdf?.onAsksChange(tab.id, list),
		[pdf, tab.id],
	);
	const handlePdfVisualTracesChange = useCallback(
		(list: PdfVisualSessionTrace[]) => pdf?.onVisualTracesChange(tab.id, list),
		[pdf, tab.id],
	);
	const isNotes = tabIsPaperNotes(tab);
	const handleEditorPersist = useCallback(
		(path: string, md: string, lastSaved: string) =>
			editor?.onPersistFile(path, md, lastSaved, tab.id) ??
			Promise.resolve(false),
		[editor?.onPersistFile, tab.id],
	);
	// Stable identity: an inline lambda here is a new prop on every DocView
	// render, which defeats the memo boundary around MarkdownEditor.
	const handleEditorDirtyChange = useCallback(
		(dirty: boolean) => {
			editor?.onTabPatch(
				tab.id,
				isNotes ? { notesDirty: dirty } : { markdownDirty: dirty },
			);
		},
		[editor?.onTabPatch, isNotes, tab.id],
	);
	if (tab.texLive) {
		if (!active && !keepMounted) return null;
		const texRoot = tab.texRoot ?? tab.path.replace(/\.pdf$/i, ".tex");
		return (
			<div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
				<Suspense
					fallback={<TabLoadingSkeleton shape={tabSkeletonShape(tab)} />}
				>
					<TexLiveViewer
						rootPath={texRoot}
						vaultPath={vaultPath}
						active={active}
					/>
				</Suspense>
			</div>
		);
	}
	if (tab.texCompiling && !tab.pdfBytes && !tab.pdfUrl) {
		if (!active && !keepMounted) return null;
		return <TexCompilingPlaceholder />;
	}
	if (!tab.loaded) {
		if (!active && !keepMounted) return null;
		return <TabLoadingSkeleton shape={tabSkeletonShape(tab)} />;
	}
	if (tab.loadError) {
		return (
			<p className="text-muted-foreground p-4 text-sm" role="status">
				{tab.loadError}
			</p>
		);
	}
	if (tab.kind === "library") {
		if (!library) return null;
		return (
			<PapersLibrary
				papers={library.papers}
				vaultPath={vaultPath}
				active={active}
				visible={active || keepMounted}
				loading={library.loading}
				query={library.query}
				onQueryChange={library.onQueryChange}
				scopePath={library.scopePath}
				onNavigateFolder={library.onNavigateFolder}
				columns={library.columns}
				onColumnsChange={library.onColumnsChange}
				onOpenPaper={library.onOpenPaper}
				onRescan={library.onRescan}
				rescanning={library.rescanning}
				className="bg-background"
			/>
		);
	}
	if (tab.kind === "trash") {
		if (!onTrashChanged) return null;
		return (
			<RecycleBinView
				vaultPath={vaultPath}
				active={active}
				onChanged={onTrashChanged}
				reloadSignal={trashReloadSignal}
				className="bg-background"
			/>
		);
	}
	if (tab.kind === "plaza") {
		if (!plazaEnabled) return null;
		// The tab owns its embedded page until close, independent of the editor LRU.
		return (
			<Suspense fallback={<TabLoadingSkeleton shape={tabSkeletonShape(tab)} />}>
				<PlazaTabView
					key={`${tab.id}:${tab.path}`}
					path={tab.path}
					active={active}
					className="bg-background"
				/>
			</Suspense>
		);
	}
	if (tab.kind === "agent") {
		return (
			<Suspense fallback={<TabLoadingSkeleton shape={tabSkeletonShape(tab)} />}>
				<AgentDockView tab={tab} />
			</Suspense>
		);
	}
	if (tab.kind === "zen") {
		// Every conversation slot must stay mounted so background turns keep
		// streaming, regardless of the editor/PDF keep-alive LRU.
		return (
			<Suspense fallback={<TabLoadingSkeleton shape={tabSkeletonShape(tab)} />}>
				<ZenView active={active} />
			</Suspense>
		);
	}
	if (tab.kind === "experiments") {
		const campaignId = isCampaignVirtualPath(tab.path)
			? campaignIdFromVirtualPath(tab.path)
			: null;
		return (
			<Suspense fallback={<TabLoadingSkeleton shape={tabSkeletonShape(tab)} />}>
				{campaignId ? (
					<CampaignView
						key={campaignId}
						panelId={tab.id}
						vaultPath={boardVaultPath(vaultPath)}
						campaignId={campaignId}
					/>
				) : (
					<ExperimentsPanel vaultPath={boardVaultPath(vaultPath)} />
				)}
			</Suspense>
		);
	}
	if (tab.mode === "markdown") {
		if (!editor) return null;
		// PERF: same keep-alive gate as PDF. Dockview keeps the panel shell
		// mounted (`renderer: 'always'` in dock-workspace); the workspace host
		// LRU (`keepMounted`) decides whether the heavyweight Plate editor stays
		// alive. Evicted editors unmount (their pending autosave flushes on
		// unmount) and re-deserialize from the seed when shown again.
		if (
			!active &&
			!keepMounted &&
			!(isNotes ? tab.notesDirty : tab.markdownDirty)
		)
			return null;
		return (
			<div
				data-paper-notes={isNotes || undefined}
				className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-muted/30"
			>
				<Suspense
					fallback={<TabLoadingSkeleton shape={tabSkeletonShape(tab)} />}
				>
					<MarkdownEditor
						// Stable per-tab key: external disk changes reload in place via
						// `reloadKey` instead of remounting the whole editor. A source
						// swap inside a writing project bumps `textEpoch` (new file,
						// flushed first) so the file path is re-captured.
						key={
							isNotes
								? `notes-center-${tab.id}`
								: `file-${tab.id}-${tab.textEpoch}`
						}
						className="h-full min-h-0"
						tabId={tab.id}
						active={active}
						initialMarkdown={isNotes ? tab.notesSeed : tab.markdownSeed}
						reloadKey={isNotes ? tab.notesKey : tab.seedKey}
						filePath={
							isNotes
								? tab.notesPath
								: isMarkdownPath(tab.path)
									? tab.path
									: null
						}
						navigationIntent={tab.navigationIntent}
						fontSize={editor.fontSize}
						fontFamily={editor.fontFamily}
						lineHeight={editor.lineHeight}
						showToolbar={editor.showToolbar}
						placeholder={
							isNotes ? editor.notesPlaceholder : editor.markdownPlaceholder
						}
						onPersist={handleEditorPersist}
						saveConflict={tab.markdownConflict}
						onResolveSaveConflict={editor.onResolveMarkdownConflict}
						onAssetsChanged={editor.onAssetsChanged}
						onRenameHeading={editor.onRenameHeading}
						onDirtyChange={handleEditorDirtyChange}
					/>
				</Suspense>
			</div>
		);
	}
	if (tab.mode === "pdf") {
		if (!pdf) return null;
		// PERF: dockview keeps PDF panel shells mounted (`renderer: 'always'` in
		// dock-workspace) so inactive siblings stay in the React tree. We still
		// gate the heavyweight EmbedPDF viewer with App-level PDF LRU
		// (`keepMounted`): only the active tab + a few recently viewed PDFs
		// keep PDFium documents alive (main-thread cost). Older inactive PDFs
		// return null here to release the engine; position / annotations / ask
		// threads are persisted and restore on remount.
		if (!active && !keepMounted) return null;
		return (
			<div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
				<Suspense
					fallback={<TabLoadingSkeleton shape={tabSkeletonShape(tab)} />}
				>
					<PdfViewer
						key={tab.sourcePdfKey}
						readingPositionKey={
							tab.sourcePdfKey?.startsWith("attachments/")
								? displayedPdfPath(tab)
								: undefined
						}
						source={tab.pdfUrl}
						sourceBytes={tab.pdfBytes}
						sourcePdfKey={tab.sourcePdfKey}
						docId={tab.id}
						paperAbsPath={
							tab.notesPath
								? tab.notesPath.replace(/[\\/]NOTES\.md$/i, "")
								: null
						}
						paperRelPath={
							tab.paperMeta?.path ?? paperRelFromNotes(tab.notesPath, vaultPath)
						}
						vaultPath={vaultPath}
						paperMeta={tab.paperMeta}
						isActive={active}
						isRemotePaper={isRemoteArxivPath(tab.path)}
						plainViewer={pdf.plainViewer || isPlainPdfPath(tab.path)}
						texRootPath={tab.texRoot}
						pdfPath={displayedPdfPath(tab)}
						importIdentifier={tab.paperMeta?.source_url ?? undefined}
						onOpenSettings={pdf.onOpenSettings}
						className="h-full w-full"
						onHandle={handlePdfHandle}
						onHighlightsChange={handlePdfHighlightsChange}
						onAsksChange={handlePdfAsksChange}
						onVisualTracesChange={handlePdfVisualTracesChange}
					/>
				</Suspense>
				{tab.texCompiling && <TexCompilingIndicator />}
			</div>
		);
	}
	if (tab.mode === "translation") {
		if (!pdf) return null;
		// Render the same PDF page stack as the source, but keep this pane read-only
		// and chrome-free so it only shows the translation overlay.
		if (!active && !keepMounted) return null;
		return (
			<div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
				<Suspense
					fallback={<TabLoadingSkeleton shape={tabSkeletonShape(tab)} />}
				>
					<PdfViewer
						source={tab.pdfUrl}
						sourceBytes={tab.pdfBytes}
						sourcePdfKey={tab.sourcePdfKey}
						docId={tab.id}
						paperAbsPath={
							tab.notesPath
								? tab.notesPath.replace(/[\\/]NOTES\.md$/i, "")
								: null
						}
						paperRelPath={
							tab.paperMeta?.path ?? paperRelFromNotes(tab.notesPath, vaultPath)
						}
						vaultPath={vaultPath}
						paperMeta={tab.paperMeta}
						isActive={active}
						isRemotePaper={isRemoteArxivPath(tab.path)}
						importIdentifier={tab.paperMeta?.source_url ?? undefined}
						onOpenSettings={pdf.onOpenSettings}
						className="h-full w-full"
						onHandle={handlePdfHandle}
						onHighlightsChange={handlePdfHighlightsChange}
						onAsksChange={handlePdfAsksChange}
						onVisualTracesChange={handlePdfVisualTracesChange}
						translationPane
						translationOnly
					/>
				</Suspense>
			</div>
		);
	}
	if (tab.mode === "image") {
		return (
			<div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
				<ImageViewer
					source={tab.imageUrl}
					alt={tab.title}
					className="h-full w-full"
				/>
			</div>
		);
	}
	if (tab.mode === "research-table") {
		if (!text) return null;
		if (!active && !keepMounted && !tab.textDirty)
			return <TabLoadingSkeleton shape={tabSkeletonShape(tab)} />;
		return (
			<div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
				<Suspense
					fallback={<TabLoadingSkeleton shape={tabSkeletonShape(tab)} />}
				>
					<TableViewer
						key={tab.id}
						panelId={tab.id}
						path={tab.path}
						seed={tab.textSeed}
						reloadKey={tab.textKey}
						vaultPath={vaultPath}
						onReload={(textSeed) =>
							text.onTabPatch(tab.id, { textSeed, textKey: tab.textKey + 1 })
						}
						onPersist={text.onPersistFile}
						onDirtyChange={(dirty) =>
							text.onTabPatch(tab.id, { textDirty: dirty })
						}
					/>
				</Suspense>
			</div>
		);
	}
	if (tab.mode === "text") {
		if (!text) return null;
		if (cloud.pending || (cloud.session && !cloud.shared))
			return <TabLoadingSkeleton shape={tabSkeletonShape(tab)} />;
		// A failed save leaves the only draft in the mounted editor.
		if (!active && !keepMounted && !tab.textDirty)
			return <TabLoadingSkeleton shape={tabSkeletonShape(tab)} />;
		const source = (
			<div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
				<Suspense
					fallback={<TabLoadingSkeleton shape={tabSkeletonShape(tab)} />}
				>
					<TextEditor
						// Stable per-tab key: external disk changes swap the document
						// in place via `reloadKey` (view state, scroll and undo
						// survive). A writing source swap bumps `textEpoch` instead —
						// the new file must not inherit the old file's undo history.
						key={`text-${tab.id}-${tab.textEpoch}-${cloud.shared ? (cloud.shared.readOnly ? "cloud-view" : "cloud-edit") : "local"}`}
						shared={cloud.shared ?? undefined}
						panelId={tab.id}
						hideLintFooter={isWritingSource(tab, vaultPath)}
						seed={tab.textSeed}
						path={tab.path}
						reloadKey={tab.textKey}
						active={active}
						onReload={(textSeed) =>
							text.onTabPatch(tab.id, { textSeed, textKey: tab.textKey + 1 })
						}
						onPersist={text.onPersistFile}
						onManualSave={text.onManualSave}
						onDirtyChange={(d) => text.onTabPatch(tab.id, { textDirty: d })}
						className="h-full w-full"
					/>
				</Suspense>
			</div>
		);
		return source;
	}
	// HTML pages. Do not create their iframe (and therefore do not start a
	// request) until the panel is actually activated. A `.html` file in the
	// vault is a local preview; a paper body with `htmlUrl` stays remote (an
	// imported webpage falls back to its offline snapshot when it has no URL).
	if (!active && !localHtmlGrant) return null;
	if (isHtmlPath(tab.path)) {
		return (
			<div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
				<LocalHtmlViewer
					path={tab.path}
					initialGrant={localHtmlGrant}
					reloadKey={tab.htmlKey}
					title={tab.title}
					className="h-full w-full"
				/>
			</div>
		);
	}
	// An imported webpage shows the live page like a paper's HTML view. Its
	// offline snapshot (`webpage.html`, refreshed through Recapture) only stands
	// in when the entry has no remote address; the file itself is also a child
	// row of the paper for reading the saved copy.
	if (!tab.htmlUrl && tab.htmlArchivePath) {
		return (
			<div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
				<LocalHtmlViewer
					path={tab.htmlArchivePath}
					reloadKey={tab.htmlKey}
					title={tab.title}
					className="h-full w-full"
				/>
			</div>
		);
	}
	return (
		<div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
			<HtmlViewer
				srcUrl={tab.htmlUrl}
				title={tab.title}
				className="h-full w-full"
				onShowPdf={
					tab.paperMeta?.type === "html"
						? undefined
						: () => updateTab(tab.id, { mode: "pdf" })
				}
			/>
		</div>
	);
}, docViewPropsEqual);

/** The project frame belongs to every project file, independent of viewer mode. */
export function DocView(props: DocViewProps) {
	const { tab, vaultPath, active, keepMounted } = props;
	useEffect(() => {
		if (active && tab.writingRoot)
			rememberWritingSource(tab.path, tab.writingRoot);
	}, [active, tab.path, tab.writingRoot]);
	useEffect(() => {
		if (
			!active ||
			!vaultPath ||
			tab.writingRoot ||
			!isWritingPath(vaultPath, tab.path)
		)
			return;
		let cancelled = false;
		void resolveWritingTarget(vaultPath, tab.path)
			.then((project) => {
				if (cancelled || !project) return;
				if (project.compiledPdf) openWritingFile(tab.path, project.root, true);
				else updateTab(tab.id, { writingRoot: project.root });
			})
			.catch((error) => {
				if (!cancelled) notifyError(errorText(error));
			});
		return () => {
			cancelled = true;
		};
	}, [active, vaultPath, tab.id, tab.path, tab.writingRoot]);
	const content = <DocumentContent {...props} />;
	// Removing the project wrapper remounts its editor, even if the inner
	// content itself opts out of LRU eviction while a save is pending.
	const dirty = tab.textDirty || tab.markdownDirty || tab.notesDirty;
	if (vaultPath && tab.writingRoot && (active || keepMounted || dirty)) {
		return (
			<TexProjectView
				panelId={tab.id}
				sourcePath={tab.path}
				projectRoot={tab.writingRoot}
				vaultPath={vaultPath}
				active={active}
			>
				{content}
			</TexProjectView>
		);
	}
	return content;
}
