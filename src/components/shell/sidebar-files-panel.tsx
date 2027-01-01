import type { IDockviewPanelProps } from "dockview-react";
import {
	Eye,
	FileDiff,
	FolderOpen,
	PanelRight,
	PanelRightClose,
	Search,
} from "lucide-react";
import {
	Fragment,
	type KeyboardEvent as ReactKeyboardEvent,
	type PointerEvent as ReactPointerEvent,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { SidebarChangesList } from "@/components/shell/sidebar-changes-list";
import { SidebarDiffView } from "@/components/shell/sidebar-diff-view";
import { SidebarVaultPicker } from "@/components/shell/sidebar-vault-picker";
import { Button } from "@/components/ui/button";
import {
	InputGroup,
	InputGroupAddon,
	InputGroupInput,
} from "@/components/ui/input-group";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import {
	useChromeLayoutStore,
	useLibraryStore,
	useUiStore,
	useVaultStore,
} from "@/hooks/use-app-stores";
import { errorText } from "@/lib/core/error";
import { basenameOf } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";
import {
	SIDEBAR_FILES_TREE_MIN_PX,
	setSidebarFilesTreeLayout,
} from "@/lib/layout";
import { isPaperDirectory, type PaperMetadata } from "@/lib/paper";
import { notifyError } from "@/lib/platform/notify";
import type {
	ConfirmedReviewChange,
	ReviewChangeStatus,
	ReviewFileChange,
} from "@/lib/review/api";
import {
	clearPendingDiffRequest,
	pendingStatusByAbsPath,
	refreshVaultReview,
	reviewStore,
} from "@/lib/review/store";
import type { FileNode } from "@/lib/vault";
import { joinVaultPath } from "@/lib/vault/path";
import {
	getVaultPath,
	loadDirChildren,
	vaultLoadGeneration,
} from "@/lib/vault/store";
import {
	collectSidebarPickerTree,
	filterSidebarPickerTree,
	type SidebarFileTarget,
	sidebarLauncherFileTarget,
	sidebarPaperPdf,
	sidebarPickerFileTarget,
	sidebarVaultRelative,
} from "@/lib/workspace/sidebar-files";
import {
	clearSidebarFilesFocus,
	type SidebarPanelParams,
	sidebarFilesFocusState,
} from "@/lib/workspace/sidebar-tabs";
import { createViewId } from "@/lib/workspace/tabs/model";
import { SidebarFilePreview } from "./sidebar-file-view";

type Preview = { id: string; target: SidebarFileTarget };
type AsideView = "files" | "changes";
type DiffSelection = {
	relPath: string;
	beforeSnapshotId?: string | null;
	afterSnapshotId?: string | null;
	confirmedId?: string | null;
};

const TREE_MIN_PX = SIDEBAR_FILES_TREE_MIN_PX;
const PREVIEW_MIN_PX = 100;
const SPLITTER_PX = 5;
const CRUMB_ROW_PX = 28;
const CRUMB_MIN_HEIGHT_PX = 116;
const CRUMB_MAX_HEIGHT_PX = 384;

function EmptyPreview() {
	const { t } = useTranslation("app");
	return (
		<div className="flex h-full flex-col items-center px-6 text-center">
			{/* Slightly above center: 40% of the pane above, 60% below. */}
			<div className="flex-[2_0_0px]" aria-hidden />
			<div className="flex flex-col items-center gap-2">
				<FolderOpen
					className="size-10 text-muted-foreground/70"
					strokeWidth={1.25}
					aria-hidden
				/>
				<p className="font-medium text-sm">{t("sidebarTabs.pickFileTitle")}</p>
				<p className="text-muted-foreground text-xs">
					{t("sidebarTabs.pickFileHint")}
				</p>
			</div>
			<div className="flex-[3_0_0px]" aria-hidden />
		</div>
	);
}

function indexPickerNodes(nodes: FileNode[]): Map<string, FileNode> {
	const index = new Map<string, FileNode>();
	const visit = (list: FileNode[]) => {
		for (const node of list) {
			index.set(node.path, node);
			if (node.children?.length) visit(node.children);
		}
	};
	visit(nodes);
	return index;
}

/** First openable file in a folder tree (breadth-first through nested folders). */
function firstOpenableFileTarget(
	vault: string,
	node: FileNode,
): SidebarFileTarget | null {
	const queue = [...(node.children ?? [])];
	for (let index = 0; index < queue.length; index++) {
		const child = queue[index];
		if (child.kind === "file") {
			const target = sidebarLauncherFileTarget(vault, child.path);
			if (target) return target;
		} else if (child.children?.length) {
			queue.push(...child.children);
		}
	}
	return null;
}

function CrumbMenu({
	label,
	nodes,
	vaultPath,
	loading,
	selectedPath,
	expandedPaths,
	papers,
	onPick,
}: {
	label: string;
	nodes: FileNode[];
	vaultPath: string;
	loading: boolean;
	selectedPath: string | null;
	expandedPaths: readonly string[];
	papers: ReadonlyMap<string, PaperMetadata>;
	onPick: (node: FileNode) => void;
}) {
	const { t } = useTranslation("app");
	const [open, setOpen] = useState(false);
	const [visibleRows, setVisibleRows] = useState(nodes.length);
	const height = Math.min(
		CRUMB_MAX_HEIGHT_PX,
		Math.max(CRUMB_MIN_HEIGHT_PX, visibleRows * CRUMB_ROW_PX + 16),
	);
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger asChild>
				<button
					type="button"
					className="max-w-44 shrink-0 truncate rounded px-1 text-muted-foreground text-xs hover:bg-foreground/[0.06] hover:text-foreground"
				>
					{label}
				</button>
			</PopoverTrigger>
			<PopoverContent
				align="start"
				sideOffset={6}
				className="w-[min(20rem,85vw)] p-1"
			>
				<div
					style={{ height }}
					className="max-h-[min(24rem,55dvh)] overflow-hidden"
				>
					<SidebarVaultPicker
						nodes={nodes}
						vaultPath={vaultPath}
						loading={loading}
						selectedPath={selectedPath}
						expandedPaths={expandedPaths}
						onVisibleRowCountChange={setVisibleRows}
						paperMetaByRelPath={papers}
						emptyLabel={t("sidebarTabs.noOpenableFiles")}
						onSelectFile={(node) => {
							setOpen(false);
							onPick(node);
						}}
					/>
				</div>
			</PopoverContent>
		</Popover>
	);
}

export function SidebarFilesPanel({
	api,
}: IDockviewPanelProps<SidebarPanelParams>) {
	const { t } = useTranslation("app");
	const vaultPath = useVaultStore((store) => store.vaultPath);
	const tree = useVaultStore((store) => store.tree);
	const treeLoading = useVaultStore((store) => store.treeLoading);
	const papers = useLibraryStore((store) => store.paperMetaByRelPath);
	const railOpen = useUiStore(
		(store) => store.rightSidebarOpen || store.rightRailSlidingOut,
	);
	const persistedTree = useChromeLayoutStore(
		(s) => s.chrome.panels.sidebarFilesTree,
	);
	const treeOpen = persistedTree.open;
	const [dragTreeWidth, setDragTreeWidth] = useState<number | null>(null);
	const treeWidth = dragTreeWidth ?? persistedTree.widthPx;
	const [visible, setVisible] = useState(api.isVisible);
	const [containerWidth, setContainerWidth] = useState(0);
	const [resizingTree, setResizingTree] = useState(false);
	const [query, setQuery] = useState("");
	const [asideView, setAsideView] = useState<AsideView>("files");
	const [preview, setPreview] = useState<Preview | null>(null);
	const [diffSelection, setDiffSelection] = useState<DiffSelection | null>(
		null,
	);
	const [viewMode, setViewMode] = useState<"preview" | "diff">("preview");
	const pendingChanges = useStore(reviewStore, (s) => s.pending);
	const confirmedChanges = useStore(reviewStore, (s) => s.confirmed);
	const reviewRevision = useStore(reviewStore, (s) => s.revision);
	const pendingDiffRequest = useStore(reviewStore, (s) => s.pendingDiffRequest);
	const filesFocusRequest = useStore(sidebarFilesFocusState, (s) => s.request);
	const previewBusyRef = useRef(false);
	const splitRef = useRef<HTMLDivElement>(null);
	const dragRef = useRef<{
		startX: number;
		startWidth: number;
		currentWidth: number;
	} | null>(null);

	useEffect(() => {
		const subscription = api.onDidVisibilityChange(({ isVisible }) =>
			setVisible(isVisible),
		);
		return () => subscription.dispose();
	}, [api]);

	useEffect(() => {
		if (visible && railOpen && vaultPath) {
			void refreshVaultReview(vaultPath);
		}
	}, [visible, railOpen, vaultPath]);

	const openDiffForRelPath = useCallback(
		(
			relPath: string,
			opts?: {
				status?: ReviewChangeStatus | null;
				beforeSnapshotId?: string | null;
				afterSnapshotId?: string | null;
				confirmedId?: string | null;
				focusChangesTab?: boolean;
			},
		) => {
			const vault = getVaultPath();
			if (!vault) return;
			const effectiveStatus =
				opts?.status ??
				reviewStore.getState().pending.find((c) => c.relPath === relPath)
					?.status ??
				null;
			// A deleted file does not exist on disk; keep `preview` null so the
			// Preview toggle stays disabled instead of trying to load a missing file.
			const target =
				effectiveStatus === "deleted"
					? null
					: sidebarLauncherFileTarget(vault, joinVaultPath(vault, relPath));
			setPreview(target ? { id: createViewId(), target } : null);
			setDiffSelection({
				relPath,
				beforeSnapshotId: opts?.beforeSnapshotId ?? null,
				afterSnapshotId: opts?.afterSnapshotId ?? null,
				confirmedId: opts?.confirmedId ?? null,
			});
			setViewMode("diff");
			if (opts?.focusChangesTab) {
				setAsideView("changes");
				if (!treeOpen) setSidebarFilesTreeLayout({ open: true });
			}
		},
		[treeOpen],
	);

	// Consume cross-surface navigation requests (e.g. clicking a file in TurnChangesCard).
	useEffect(() => {
		if (!pendingDiffRequest || !vaultPath) return;
		openDiffForRelPath(pendingDiffRequest.relPath, {
			status: pendingDiffRequest.status,
			beforeSnapshotId: pendingDiffRequest.beforeSnapshotId,
			afterSnapshotId: pendingDiffRequest.afterSnapshotId,
			focusChangesTab: pendingDiffRequest.focusChangesTab,
		});
		clearPendingDiffRequest(pendingDiffRequest.nonce);
	}, [openDiffForRelPath, pendingDiffRequest, vaultPath]);

	useLayoutEffect(() => {
		const element = splitRef.current;
		if (!element || typeof ResizeObserver === "undefined") return;
		const measure = () =>
			setContainerWidth(element.getBoundingClientRect().width);
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		return () => observer.disconnect();
	}, []);

	const pickerNodes = useMemo(
		() => (vaultPath ? collectSidebarPickerTree(tree, vaultPath) : []),
		[tree, vaultPath],
	);
	const filteredTree = useMemo(
		() =>
			vaultPath && query.trim()
				? filterSidebarPickerTree(pickerNodes, vaultPath, query, papers)
				: pickerNodes,
		[pickerNodes, papers, query, vaultPath],
	);
	const pickerIndex = useMemo(
		() => indexPickerNodes(pickerNodes),
		[pickerNodes],
	);
	const changeStatusByPath = useMemo(
		() => pendingStatusByAbsPath(vaultPath, pendingChanges),
		[vaultPath, pendingChanges],
	);

	const activeRelPath =
		viewMode === "diff"
			? (diffSelection?.relPath ?? preview?.target.vaultRelPath ?? null)
			: (preview?.target.vaultRelPath ?? diffSelection?.relPath ?? null);
	const previewPath = activeRelPath;
	const previewSegments = previewPath ? previewPath.split("/") : [];
	const previewFolders = previewSegments.slice(0, -1);
	const previewFileName = previewSegments[previewSegments.length - 1] ?? "";
	const previewAbsolutePath =
		previewPath && vaultPath ? joinVaultPath(vaultPath, previewPath) : null;
	const activeHasPendingDiff = Boolean(
		previewPath && pendingChanges.some((c) => c.relPath === previewPath),
	);
	const canShowDiffToggle = Boolean(
		previewPath &&
			(activeHasPendingDiff ||
				diffSelection?.relPath === previewPath ||
				(preview &&
					(preview.target.kind === "notes" || preview.target.kind === "text"))),
	);
	const crumbNodes = (depth: number): FileNode[] => {
		if (!vaultPath || depth === 0) return pickerNodes;
		const rel = previewFolders.slice(0, depth).join("/");
		const node = pickerIndex.get(joinVaultPath(vaultPath, rel));
		if (!node?.children) return [];
		// A paper folder is a leaf in the main tree; its popover lists the
		// documents/PDF it can actually open instead of internal sidecars.
		return isPaperDirectory(node.path, node.children)
			? node.children.filter(
					(child) =>
						child.kind === "file" &&
						Boolean(sidebarPickerFileTarget(vaultPath, child.path)),
				)
			: node.children;
	};
	/** Folder (or the file) the crumb at `depth` should expand and highlight. */
	const crumbTargetPath = (depth: number): string | null => {
		if (!vaultPath || !previewPath) return null;
		const rel =
			depth < previewFolders.length
				? previewFolders.slice(0, depth + 1).join("/")
				: previewPath;
		return joinVaultPath(vaultPath, rel);
	};

	const previewNode = useCallback(
		async (node: FileNode) => {
			if (previewBusyRef.current) return;
			const vault = getVaultPath();
			if (!vault) return;
			const generation = vaultLoadGeneration();
			const canOpen = () =>
				getVaultPath() === vault &&
				vaultLoadGeneration() === generation &&
				api.isVisible;
			previewBusyRef.current = true;
			try {
				// A paper row opens its PDF; papers without one fall back to their
				// first openable document (e.g. NOTES.md).
				let target =
					node.kind === "directory"
						? await sidebarPaperPdf(vault, node.path)
						: sidebarLauncherFileTarget(vault, node.path);
				if (!target && node.kind === "directory") {
					target = firstOpenableFileTarget(vault, node);
				}
				if (!target) {
					if (canOpen()) notifyError(t("sidebarTabs.unsupportedFile"));
					return;
				}
				if (!canOpen()) return;
				setPreview({ id: createViewId(), target });
				setDiffSelection(null);
				setViewMode("preview");
			} catch (error) {
				if (canOpen()) notifyError(errorText(error));
			} finally {
				previewBusyRef.current = false;
			}
		},
		[api, t],
	);
	const previewFromCrumb = (node: FileNode) => void previewNode(node);

	// External navigation (mention chips) reveals the requested folder and
	// previews its paper PDF or first openable file, matching a tree click.
	useEffect(() => {
		const request = filesFocusRequest;
		if (!request || !vaultPath || !visible || !railOpen) return;
		if (previewBusyRef.current) return;
		const rel = sidebarVaultRelative(vaultPath, request.relPath);
		if (!rel) return;
		const node = pickerIndex.get(joinVaultPath(vaultPath, rel));
		if (!node) {
			if (!treeLoading) clearSidebarFilesFocus(request.nonce);
			return;
		}
		if (node.kind === "directory" && node.childrenPending) {
			void loadDirChildren(node.path);
			return;
		}
		clearSidebarFilesFocus(request.nonce);
		void previewNode(node);
	}, [
		filesFocusRequest,
		pickerIndex,
		previewNode,
		railOpen,
		treeLoading,
		vaultPath,
		visible,
	]);

	// A crumb opens its parent's child list with that folder expanded/selected.
	const renderCrumb = (label: string, depth: number) => {
		if (!vaultPath) return null;
		const target = crumbTargetPath(depth);
		return (
			<CrumbMenu
				label={label}
				nodes={crumbNodes(depth)}
				vaultPath={vaultPath}
				loading={treeLoading}
				selectedPath={target}
				expandedPaths={target ? [target] : []}
				papers={papers}
				onPick={previewFromCrumb}
			/>
		);
	};

	const maxTreeWidth = (width: number) =>
		Math.max(TREE_MIN_PX, width - PREVIEW_MIN_PX - SPLITTER_PX);
	const treeVisible =
		treeOpen && containerWidth >= TREE_MIN_PX + PREVIEW_MIN_PX + SPLITTER_PX;
	const renderedTreeWidth = treeVisible
		? Math.min(Math.max(treeWidth, TREE_MIN_PX), maxTreeWidth(containerWidth))
		: 0;

	// Losing the separator mid-drag (tab hidden, rail collapsed, tree closed)
	// must not leave the drag flag armed.
	useEffect(() => {
		if (treeVisible) return;
		dragRef.current = null;
		setResizingTree(false);
	}, [treeVisible]);

	const startTreeResize = (event: ReactPointerEvent<HTMLDivElement>) => {
		if (event.button !== 0) return;
		event.preventDefault();
		event.currentTarget.setPointerCapture(event.pointerId);
		dragRef.current = {
			startX: event.clientX,
			startWidth: renderedTreeWidth,
			currentWidth: renderedTreeWidth,
		};
		setResizingTree(true);
	};
	const moveTreeResize = (event: ReactPointerEvent<HTMLDivElement>) => {
		const drag = dragRef.current;
		if (!drag) return;
		const next = Math.min(
			Math.max(drag.startWidth - (event.clientX - drag.startX), TREE_MIN_PX),
			maxTreeWidth(containerWidth),
		);
		drag.currentWidth = next;
		setDragTreeWidth(next);
	};
	const endTreeResize = (event: ReactPointerEvent<HTMLDivElement>) => {
		const drag = dragRef.current;
		if (!drag) return;
		dragRef.current = null;
		setResizingTree(false);
		setDragTreeWidth(null);
		if (event.currentTarget.hasPointerCapture(event.pointerId))
			event.currentTarget.releasePointerCapture(event.pointerId);
		setSidebarFilesTreeLayout({ widthPx: Math.round(drag.currentWidth) });
	};
	const nudgeTreeWidth = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
		event.preventDefault();
		const delta = event.key === "ArrowLeft" ? 16 : -16;
		const next = Math.min(
			Math.max(renderedTreeWidth + delta, TREE_MIN_PX),
			maxTreeWidth(containerWidth),
		);
		setSidebarFilesTreeLayout({ widthPx: Math.round(next) });
	};

	const toggleTree = () => setSidebarFilesTreeLayout({ open: !treeOpen });
	const handleSelectPendingChange = (change: ReviewFileChange) => {
		openDiffForRelPath(change.relPath, {
			status: change.status,
			focusChangesTab: false,
		});
	};
	const handleSelectConfirmedChange = (change: ConfirmedReviewChange) => {
		openDiffForRelPath(change.relPath, {
			status: change.status,
			beforeSnapshotId: change.beforeSnapshotId,
			afterSnapshotId: change.afterSnapshotId,
			confirmedId: change.id,
			focusChangesTab: false,
		});
	};
	const diffToggle = canShowDiffToggle ? (
		<Button
			type="button"
			variant={viewMode === "diff" ? "secondary" : "ghost"}
			size="icon-xs"
			aria-pressed={viewMode === "diff"}
			aria-label={t(
				viewMode === "diff" ? "reviewDiff.previewMode" : "reviewDiff.diffMode",
			)}
			title={t(
				viewMode === "diff" ? "reviewDiff.previewMode" : "reviewDiff.diffMode",
			)}
			disabled={viewMode === "diff" && !preview}
			onClick={() => {
				if (viewMode === "diff") {
					setViewMode("preview");
				} else if (previewPath) {
					setDiffSelection({ relPath: previewPath });
					setViewMode("diff");
				}
			}}
		>
			{viewMode === "diff" ? (
				<Eye className="size-3.5" aria-hidden />
			) : (
				<FileDiff className="size-3.5" aria-hidden />
			)}
		</Button>
	) : null;
	const treeToggle = (
		<Button
			type="button"
			variant="ghost"
			size="icon-xs"
			aria-label={t(
				treeOpen ? "sidebarTabs.hideFileTree" : "sidebarTabs.showFileTree",
			)}
			title={t(
				treeOpen ? "sidebarTabs.hideFileTree" : "sidebarTabs.showFileTree",
			)}
			onClick={toggleTree}
		>
			{treeOpen ? (
				<PanelRightClose className="size-4" aria-hidden />
			) : (
				<PanelRight className="size-4" aria-hidden />
			)}
		</Button>
	);

	return (
		<div
			data-sidebar-view={api.id}
			className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-sidebar"
		>
			<div className="flex h-9 shrink-0 items-center gap-1.5 border-(--hairline) border-b px-2">
				{previewPath && vaultPath ? (
					<div className="flex min-w-0 flex-1 items-center">
						<div className="flex min-w-0 items-center gap-0.5 overflow-x-auto rounded-full bg-muted/60 px-2 py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
							{renderCrumb(basenameOf(vaultPath), 0)}
							{previewFolders.map((part, index) => (
								<Fragment key={previewFolders.slice(0, index + 1).join("/")}>
									<span className="shrink-0 text-muted-foreground/60 text-xs">
										/
									</span>
									{renderCrumb(part, index)}
								</Fragment>
							))}
							<span className="shrink-0 text-muted-foreground/60 text-xs">
								/
							</span>
							<span className="min-w-0 truncate font-semibold text-xs">
								{previewFileName}
							</span>
						</div>
					</div>
				) : (
					<div className="min-w-0 flex-1" />
				)}
				{diffToggle}
				{treeToggle}
			</div>
			<div
				ref={splitRef}
				className={cn(
					"flex min-h-0 min-w-0 flex-1",
					resizingTree && "select-none",
				)}
			>
				<div className="flex min-h-0 min-w-0 flex-1 flex-col">
					{viewMode === "diff" && diffSelection && vaultPath ? (
						<SidebarDiffView
							key={`${diffSelection.confirmedId ?? ""}:${diffSelection.relPath}:${diffSelection.beforeSnapshotId ?? "live"}:${diffSelection.afterSnapshotId ?? "live"}`}
							vaultPath={vaultPath}
							relPath={diffSelection.relPath}
							beforeSnapshotId={diffSelection.beforeSnapshotId}
							afterSnapshotId={diffSelection.afterSnapshotId}
							confirmed={Boolean(diffSelection.confirmedId)}
							revision={reviewRevision}
							onAccepted={(status) => {
								if (status === "deleted") {
									setPreview(null);
									setDiffSelection(null);
									setViewMode("preview");
								} else if (preview) {
									setDiffSelection(null);
									setViewMode("preview");
								}
							}}
							onReverted={(status) => {
								if (status === "added") {
									setPreview(null);
									setDiffSelection(null);
									setViewMode("preview");
								} else if (status === "deleted") {
									const restored = sidebarLauncherFileTarget(
										vaultPath,
										joinVaultPath(vaultPath, diffSelection.relPath),
									);
									setPreview(
										restored ? { id: createViewId(), target: restored } : null,
									);
									setDiffSelection(null);
									setViewMode("preview");
								} else if (preview) {
									setPreview({ id: createViewId(), target: preview.target });
									setDiffSelection(null);
									setViewMode("preview");
								}
							}}
						/>
					) : preview && vaultPath ? (
						<SidebarFilePreview
							key={preview.id}
							id={preview.id}
							target={preview.target}
							active={visible && railOpen}
						/>
					) : (
						<EmptyPreview />
					)}
				</div>
				{treeVisible ? (
					// biome-ignore lint/a11y/useSemanticElements: a draggable splitter needs pointer capture and keyboard resize, not <hr>.
					<div
						role="separator"
						aria-orientation="vertical"
						aria-label={t("sidebarTabs.resizeFileTree")}
						aria-valuemin={TREE_MIN_PX}
						aria-valuemax={maxTreeWidth(containerWidth)}
						aria-valuenow={Math.round(renderedTreeWidth)}
						tabIndex={0}
						className="group relative z-10 w-[5px] shrink-0 cursor-col-resize touch-none outline-none focus-visible:bg-foreground/5"
						onPointerDown={startTreeResize}
						onPointerMove={moveTreeResize}
						onPointerUp={endTreeResize}
						onPointerCancel={endTreeResize}
						onKeyDown={nudgeTreeWidth}
					>
						<span className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-(--hairline) transition-colors group-hover:bg-foreground/25" />
					</div>
				) : null}
				{vaultPath ? (
					<aside
						style={{ width: renderedTreeWidth }}
						className={cn(
							"flex min-h-0 min-w-0 shrink-0 flex-col overflow-hidden bg-sidebar",
							!treeVisible && "hidden",
						)}
					>
						<div className="flex shrink-0 items-center gap-1 px-2 pt-2 pb-1">
							<div
								role="tablist"
								aria-label={t("sidebarTabs.filesTab")}
								className="flex w-full items-center rounded-lg bg-muted/70 p-0.5"
							>
								<button
									type="button"
									role="tab"
									aria-selected={asideView === "files"}
									onClick={() => setAsideView("files")}
									className={cn(
										"flex h-6 min-w-fit flex-1 items-center justify-center whitespace-nowrap rounded-md px-1.5 text-xs transition-colors",
										asideView === "files"
											? "bg-background font-medium text-foreground shadow-2xs"
											: "text-muted-foreground hover:text-foreground",
									)}
								>
									<span className="whitespace-nowrap">
										{t("sidebarTabs.filesView")}
									</span>
								</button>
								<button
									type="button"
									role="tab"
									aria-selected={asideView === "changes"}
									onClick={() => setAsideView("changes")}
									className={cn(
										"flex h-6 min-w-fit flex-1 items-center justify-center gap-1 whitespace-nowrap rounded-md px-1.5 text-xs transition-colors",
										asideView === "changes"
											? "bg-background font-medium text-foreground shadow-2xs"
											: "text-muted-foreground hover:text-foreground",
									)}
								>
									<span className="whitespace-nowrap">
										{t("sidebarTabs.changesTab")}
									</span>
									{pendingChanges.length > 0 ? (
										<span className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-warning-surface px-1 font-medium font-sans text-micro text-warning-ink leading-none tabular-nums">
											{pendingChanges.length}
										</span>
									) : null}
								</button>
							</div>
						</div>
						<div className="flex shrink-0 items-center px-2 py-1.5">
							<InputGroup className="flex-1 border-(--hairline) bg-card shadow-xs">
								<InputGroupAddon className="pl-2.5">
									<Search
										className="size-3.5 text-muted-foreground"
										aria-hidden
									/>
								</InputGroupAddon>
								<InputGroupInput
									value={query}
									onChange={(event) => setQuery(event.target.value)}
									placeholder={t("sidebarTabs.filterFiles")}
									aria-label={t("sidebarTabs.filterFiles")}
									className="h-full pr-2 text-xs"
								/>
							</InputGroup>
						</div>
						{asideView === "files" ? (
							<>
								<div className="flex shrink-0 items-center px-3 pb-1 font-medium text-muted-foreground text-xs">
									{t("sidebarTabs.allFiles")}
								</div>
								<div className="min-h-0 flex-1">
									<SidebarVaultPicker
										nodes={filteredTree}
										vaultPath={vaultPath}
										loading={treeLoading}
										selectedPath={previewAbsolutePath}
										paperMetaByRelPath={papers}
										changeStatusByPath={changeStatusByPath}
										emptyLabel={t(
											query.trim()
												? "sidebarTabs.noMatchingFiles"
												: "sidebarTabs.noOpenableFiles",
										)}
										onSelectFile={(node) => void previewNode(node)}
									/>
								</div>
							</>
						) : (
							<div className="min-h-0 flex-1">
								<SidebarChangesList
									vaultPath={vaultPath}
									pending={pendingChanges}
									confirmed={confirmedChanges}
									query={query}
									selectedRelPath={
										viewMode === "diff"
											? (diffSelection?.relPath ?? null)
											: null
									}
									selectedConfirmedId={
										viewMode === "diff"
											? (diffSelection?.confirmedId ?? null)
											: null
									}
									onSelectPending={handleSelectPendingChange}
									onSelectConfirmed={handleSelectConfirmedChange}
								/>
							</div>
						)}
					</aside>
				) : null}
			</div>
		</div>
	);
}
