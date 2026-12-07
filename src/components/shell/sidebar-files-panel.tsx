import type { IDockviewPanelProps } from "dockview-react";
import { FolderOpen, PanelRight, PanelRightClose, Search } from "lucide-react";
import {
	Fragment,
	type KeyboardEvent as ReactKeyboardEvent,
	type PointerEvent as ReactPointerEvent,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { SidebarVaultPicker } from "@/components/shell/sidebar-vault-picker";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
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
import { notifyError } from "@/lib/core/notify";
import { basenameOf } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";
import {
	SIDEBAR_FILES_TREE_MIN_PX,
	setSidebarFilesTreeLayout,
} from "@/lib/layout";
import { isPaperDirectory, type PaperMetadata } from "@/lib/paper";
import type { SidebarPanelParams } from "@/lib/shell/sidebar-tabs";
import type { FileNode } from "@/lib/vault";
import { joinVaultPath } from "@/lib/vault/path";
import { getVaultPath, vaultLoadGeneration } from "@/lib/vault/store";
import {
	collectSidebarPickerTree,
	filterSidebarPickerTree,
	type SidebarFileTarget,
	sidebarLauncherFileTarget,
	sidebarPaperPdf,
	sidebarPickerFileTarget,
} from "@/lib/workspace/sidebar-files";
import { createViewId } from "@/lib/workspace/tabs/model";
import { SidebarFilePreview } from "./sidebar-file-view";

type Preview = { id: string; target: SidebarFileTarget };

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
	const [preview, setPreview] = useState<Preview | null>(null);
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

	const previewPath = preview?.target.vaultRelPath ?? null;
	const previewSegments = previewPath ? previewPath.split("/") : [];
	const previewFolders = previewSegments.slice(0, -1);
	const previewFileName = previewSegments[previewSegments.length - 1] ?? "";
	const previewAbsolutePath =
		previewPath && vaultPath ? joinVaultPath(vaultPath, previewPath) : null;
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

	const previewNode = async (node: FileNode) => {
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
				const child = node.children?.find(
					(candidate) =>
						candidate.kind === "file" &&
						Boolean(sidebarLauncherFileTarget(vault, candidate.path)),
				);
				target = child ? sidebarLauncherFileTarget(vault, child.path) : null;
			}
			if (!target) {
				if (canOpen()) notifyError(t("sidebarTabs.unsupportedFile"));
				return;
			}
			if (!canOpen()) return;
			setPreview({ id: createViewId(), target });
		} catch (error) {
			if (canOpen()) notifyError(errorText(error));
		} finally {
			previewBusyRef.current = false;
		}
	};
	const previewFromCrumb = (node: FileNode) => void previewNode(node);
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
			<div className="flex h-9 shrink-0 items-center gap-2 border-border border-b px-2">
				{preview && vaultPath ? (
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
					{preview && vaultPath ? (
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
						<span className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-border transition-colors group-hover:bg-foreground/25" />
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
						<div className="flex shrink-0 items-center px-2 py-2">
							<div className="relative min-w-0 flex-1">
								<Search
									className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
									aria-hidden
								/>
								<Input
									value={query}
									onChange={(event) => setQuery(event.target.value)}
									placeholder={t("sidebarTabs.filterFiles")}
									aria-label={t("sidebarTabs.filterFiles")}
									className="h-8 rounded-full pl-8 text-xs"
								/>
							</div>
						</div>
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
								emptyLabel={t(
									query.trim()
										? "sidebarTabs.noMatchingFiles"
										: "sidebarTabs.noOpenableFiles",
								)}
								onSelectFile={(node) => void previewNode(node)}
							/>
						</div>
					</aside>
				) : null}
			</div>
		</div>
	);
}
