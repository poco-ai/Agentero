import {
	Crosshair,
	GitBranch,
	Maximize2,
	Minus,
	Network,
	Pin,
	Plus,
	RefreshCw,
	Share2,
} from "lucide-react";
import { AnimatePresence } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Spinner } from "@/components/ui/spinner";
import { MOTION_MS } from "@/lib/core/motion";
import { cn } from "@/lib/core/utils";
import {
	computeActiveGraph,
	countNodeRelationships,
	DEFAULT_GRAPH_FILTERS,
	type GraphDepth,
	type GraphFilters,
	type GraphGhostNode,
	type GraphLayoutMode,
	type GraphNode,
	type GraphNodeStyle,
	type GraphNoteNode,
	type GraphPaperNode,
	type GraphPaperNoteNode,
	type GraphScope,
	type GraphSizeBy,
	graphNodeStyleStore,
	hasNonDefaultFilters,
	nodeCanvasLabel,
	nodeShortLabel,
	setGraphNodeStyle,
	type VaultGraphSnapshot,
} from "@/lib/graph";
import {
	GraphCanvas,
	type GraphCanvasHandle,
	type GraphHoverState,
	type GraphMinimapFrame,
} from "./graph-canvas";
import { GraphFilterPopover } from "./graph-filter-popover";
import { GraphInspectorCard } from "./graph-inspector-card";
import {
	GraphMinimap,
	type GraphMinimapHandle,
	MINIMAP_HEIGHT,
} from "./graph-minimap";
import { GraphSegmentedControl } from "./graph-segmented-control";

export interface GraphViewProps {
	/** Snapshot returned by `vault_graph_snapshot` (null while loading or no vault). */
	snapshot: VaultGraphSnapshot | null;
	/** True while fetching the snapshot. */
	loading?: boolean;
	/** True when a vault is currently open. */
	hasVault?: boolean;
	/** Optional error message if loading failed. */
	error?: string | null;
	/** Active main-pane document vault-relative ID (followed when followActive is on). */
	activeNodeId?: string | null;
	/** Ghost node ID currently being imported, if any. */
	importingGhostId?: string | null;
	/** Whether the graph panel is currently visible (pauses rAF when hidden). */
	visible?: boolean;
	/** Open a library paper's PDF in the main workspace. */
	onOpenPaperPdf?: (node: GraphPaperNode) => void;
	/** Open a library paper's notes (or a specific paper sub-note). */
	onOpenPaperNote?: (node: GraphPaperNode | GraphPaperNoteNode) => void;
	/** Open a vault Markdown note in the main workspace. */
	onOpenNote?: (node: GraphNoteNode) => void;
	/** Import an unimported co-cited ghost paper into the library. */
	onImportGhostPaper?: (node: GraphGhostNode) => void;
	/** Called when the user explicitly pins/re-centers on a node. */
	onRecenterNode?: (nodeId: string) => void;
	/** Manual retry/refresh callback. */
	onRefresh?: () => void;
	className?: string;
}

const DOT_GRID_STYLE: React.CSSProperties = {
	backgroundImage:
		"radial-gradient(color-mix(in oklch, var(--foreground) 9%, transparent) 1px, transparent 1px)",
	backgroundSize: "18px 18px",
};

export function GraphView({
	snapshot,
	loading = false,
	hasVault = true,
	error = null,
	activeNodeId = null,
	importingGhostId = null,
	visible = true,
	onOpenPaperPdf,
	onOpenPaperNote,
	onOpenNote,
	onImportGhostPaper,
	onRecenterNode,
	onRefresh,
	className,
}: GraphViewProps) {
	const { t } = useTranslation("app");

	const [scope, setScope] = useState<GraphScope>("local");
	const [layout, setLayout] = useState<GraphLayoutMode>("force");
	const [followActive, setFollowActive] = useState(true);
	const [pinnedFocusId, setPinnedFocusId] = useState<string | null>(null);
	const [depth, setDepth] = useState<GraphDepth>(1);
	const [sizeBy, setSizeBy] = useState<GraphSizeBy>("degree");
	const nodeStyle = useStore(graphNodeStyleStore, (s) => s.nodeStyle);
	const [filters, setFilters] = useState<GraphFilters>(DEFAULT_GRAPH_FILTERS);
	const [searchQuery, setSearchQuery] = useState("");
	const [filterOpen, setFilterOpen] = useState(false);
	const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
	const [hoverState, setHoverState] = useState<GraphHoverState>(null);
	const [inspectorHeight, setInspectorHeight] = useState(0);
	const [viewportWidth, setViewportWidth] = useState(440);
	const [viewportHeight, setViewportHeight] = useState(520);
	const [fitTrigger, setFitTrigger] = useState(0);

	const canvasRef = useRef<GraphCanvasHandle>(null);
	const minimapRef = useRef<GraphMinimapHandle>(null);

	const effectiveFocusInput = followActive
		? (activeNodeId ?? pinnedFocusId)
		: (pinnedFocusId ?? activeNodeId);

	const allNodeMap = useMemo(() => {
		const map = new Map<string, GraphNode>();
		if (!snapshot) return map;
		for (const node of snapshot.nodes) {
			map.set(node.id, node);
		}
		return map;
	}, [snapshot]);

	const activeGraph = useMemo(() => {
		if (!snapshot) {
			return {
				nodes: [],
				edges: [],
				nodeMap: new Map<string, GraphNode>(),
				degreeMap: new Map<string, number>(),
				searchMatches: new Set<string>(),
				resolvedFocusId: null,
			};
		}
		return computeActiveGraph(snapshot, {
			filters,
			scope,
			focusNodeId: effectiveFocusInput,
			depth,
			searchQuery,
		});
	}, [snapshot, filters, scope, effectiveFocusInput, depth, searchQuery]);

	// Keep fit in sync when active document changes while following in Local mode
	const prevResolvedFocusRef = useRef<string | null>(null);
	useEffect(() => {
		if (
			followActive &&
			scope === "local" &&
			activeGraph.resolvedFocusId !== prevResolvedFocusRef.current
		) {
			prevResolvedFocusRef.current = activeGraph.resolvedFocusId;
			setFitTrigger((n) => n + 1);
		} else {
			prevResolvedFocusRef.current = activeGraph.resolvedFocusId;
		}
	}, [activeGraph.resolvedFocusId, followActive, scope]);

	// Clear selected node if it disappears from the snapshot (e.g. deleted or converted)
	useEffect(() => {
		if (selectedNodeId && !allNodeMap.has(selectedNodeId)) {
			setSelectedNodeId(null);
		}
	}, [selectedNodeId, allNodeMap]);

	const selectedNode = selectedNodeId
		? (allNodeMap.get(selectedNodeId) ?? null)
		: null;

	const selectedRelationships = useMemo(() => {
		if (!snapshot || !selectedNode) {
			return { citesOut: 0, citedIn: 0, wikis: 0, bridges: 0 };
		}
		return countNodeRelationships(snapshot, selectedNode.id);
	}, [snapshot, selectedNode]);

	const focusNode = activeGraph.resolvedFocusId
		? (allNodeMap.get(activeGraph.resolvedFocusId) ?? null)
		: null;

	const activeFiltersFlag = hasNonDefaultFilters(filters, searchQuery);
	const isNarrowRail = viewportWidth < 390;

	const handleToggleFilter = useCallback((key: keyof GraphFilters) => {
		setFilters((prev) => ({ ...prev, [key]: !prev[key] }));
		setFitTrigger((n) => n + 1);
	}, []);

	const handleResetFilters = useCallback(() => {
		setFilters(DEFAULT_GRAPH_FILTERS);
		setSearchQuery("");
		setFitTrigger((n) => n + 1);
	}, []);

	const handleScopeChange = useCallback((next: GraphScope) => {
		setScope(next);
		setFitTrigger((n) => n + 1);
	}, []);

	const handleLayoutChange = useCallback((next: GraphLayoutMode) => {
		setLayout(next);
		setFitTrigger((n) => n + 1);
	}, []);

	const handleDepthChange = useCallback((next: GraphDepth) => {
		setDepth(next);
		setScope("local");
		setFitTrigger((n) => n + 1);
	}, []);

	const handleNodeStyleChange = useCallback((next: GraphNodeStyle) => {
		setGraphNodeStyle(next);
	}, []);

	const handleToggleFollow = useCallback(() => {
		setFollowActive((prev) => {
			const next = !prev;
			if (!next) {
				setPinnedFocusId(activeGraph.resolvedFocusId ?? activeNodeId ?? null);
			} else {
				setFitTrigger((n) => n + 1);
			}
			return next;
		});
	}, [activeGraph.resolvedFocusId, activeNodeId]);

	const handleRecenter = useCallback(
		(nodeId: string) => {
			setPinnedFocusId(nodeId);
			setScope("local");
			if (nodeId !== activeNodeId) {
				setFollowActive(false);
			}
			onRecenterNode?.(nodeId);
			setFitTrigger((n) => n + 1);
		},
		[activeNodeId, onRecenterNode],
	);

	const handleDoubleClickNode = useCallback(
		(node: GraphNode) => {
			if (node.kind === "ghost") {
				onImportGhostPaper?.(node);
			} else if (node.kind === "paper") {
				onOpenPaperPdf?.(node);
			} else if (node.kind === "paper_note") {
				onOpenPaperNote?.(node);
			} else {
				onOpenNote?.(node);
			}
		},
		[onImportGhostPaper, onOpenNote, onOpenPaperNote, onOpenPaperPdf],
	);

	const handleViewportResize = useCallback(
		({ width, height }: { width: number; height: number }) => {
			setViewportWidth(width);
			setViewportHeight(height);
		},
		[],
	);

	const handleCanvasInteract = useCallback(() => {
		setFilterOpen(false);
	}, []);

	const handleCanvasFrame = useCallback((frame: GraphMinimapFrame) => {
		minimapRef.current?.renderFrame(frame);
	}, []);

	const handleMinimapNavigate = useCallback(
		(worldX: number, worldY: number, immediate: boolean) => {
			canvasRef.current?.centerOnWorld(worldX, worldY, immediate);
		},
		[],
	);

	const handleMinimapReady = useCallback(() => {
		canvasRef.current?.requestRedraw();
	}, []);

	// Keyboard Escape clears inspector (Radix Popover handles its own Escape)
	useEffect(() => {
		if (!selectedNodeId || filterOpen) return;
		const onKeyDown = (ev: KeyboardEvent) => {
			if (ev.key === "Escape") {
				setSelectedNodeId(null);
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [filterOpen, selectedNodeId]);

	// Counts for global summary pill
	const { paperCount, noteCount } = useMemo(() => {
		let papers = 0;
		let notes = 0;
		for (const node of activeGraph.nodes) {
			if (node.kind === "paper") papers += 1;
			else if (node.kind === "note") notes += 1;
		}
		return { paperCount: papers, noteCount: notes };
	}, [activeGraph.nodes]);

	// Suppress hover tooltip for the already-selected node whose Inspector is open
	const activeTooltipHover =
		hoverState &&
		!(hoverState.kind === "node" && hoverState.node.id === selectedNodeId)
			? hoverState
			: null;

	// Empty / Loading / Error views
	if (!hasVault) {
		return (
			<div
				className={cn(
					"relative flex h-full min-h-0 w-full flex-col overflow-hidden bg-sidebar",
					className,
				)}
				style={DOT_GRID_STYLE}
			>
				<EmptyState className="flex-col gap-2">
					<Share2
						className="size-8 text-muted-foreground/55"
						strokeWidth={1.35}
						aria-hidden
					/>
					<p className="text-muted-foreground text-xs">
						{t("sidebarGraph.emptyNoVault")}
					</p>
				</EmptyState>
			</div>
		);
	}

	if (error && !snapshot) {
		return (
			<div
				className={cn(
					"relative flex h-full min-h-0 w-full flex-col overflow-hidden bg-sidebar",
					className,
				)}
				style={DOT_GRID_STYLE}
			>
				<EmptyState className="flex-col gap-2.5">
					<p className="font-medium text-foreground text-xs">
						{t("sidebarGraph.loadFailed")}
					</p>
					<p className="max-w-[240px] text-muted-foreground text-xs">{error}</p>
					{onRefresh ? (
						<Button
							type="button"
							variant="outline"
							size="sm"
							onClick={onRefresh}
							className="apple-press gap-1.5"
						>
							<RefreshCw className="size-3.5" aria-hidden />
							{t("sidebarGraph.retry")}
						</Button>
					) : null}
				</EmptyState>
			</div>
		);
	}

	if (loading && !snapshot) {
		return (
			<div
				className={cn(
					"relative flex h-full min-h-0 w-full items-center justify-center overflow-hidden bg-sidebar",
					className,
				)}
				style={DOT_GRID_STYLE}
			>
				<Spinner className="size-5 text-muted-foreground" />
			</div>
		);
	}

	const isSnapshotEmpty = !snapshot || snapshot.nodes.length === 0;
	const isFilteredEmpty = !isSnapshotEmpty && activeGraph.nodes.length === 0;
	const hasVisibleNodes = !isSnapshotEmpty && !isFilteredEmpty;
	const rawBottomLift =
		selectedNode && inspectorHeight > 0 ? inspectorHeight + 8 : 0;
	// Top floating control bar occupies y=10..40; reserve 48px at top so bottom-right controls never overlap it
	const zoomClusterHeight = 28;
	const minimapStackGap = 6;
	const maxSafeLift = Math.max(0, viewportHeight - 48 - 10 - zoomClusterHeight);
	const bottomRightLift = Math.min(rawBottomLift, maxSafeLift);
	const availableRightHeight = viewportHeight - (10 + bottomRightLift) - 48;
	const showMinimap =
		hasVisibleNodes &&
		viewportWidth >= 220 &&
		availableRightHeight >=
			zoomClusterHeight + minimapStackGap + MINIMAP_HEIGHT + 4;
	const hideLegendForNarrowBottom =
		hasVisibleNodes && viewportWidth < (filters.showGhosts ? 276 : 224);
	const hideLegend = selectedNode !== null || hideLegendForNarrowBottom;

	return (
		<div
			className={cn(
				"relative flex h-full min-h-0 w-full select-none flex-col overflow-hidden bg-sidebar",
				className,
			)}
			style={DOT_GRID_STYLE}
		>
			{/* Full-bleed Interactive Canvas */}
			{!isSnapshotEmpty && !isFilteredEmpty ? (
				<GraphCanvas
					ref={canvasRef}
					graph={activeGraph}
					scope={scope}
					layout={layout}
					sizeBy={sizeBy}
					nodeStyle={nodeStyle}
					expandPaperNotes={filters.expandPaperNotes}
					focusNodeId={activeGraph.resolvedFocusId}
					selectedNodeId={selectedNodeId}
					inspectorHeight={selectedNode ? inspectorHeight : 0}
					visible={visible}
					lineageDirectionLabel={t("sidebarGraph.lineageDirection")}
					lineageNoteTrackLabel={t("sidebarGraph.lineageNoteTrack")}
					fitTrigger={fitTrigger}
					onSelectNode={setSelectedNodeId}
					onDoubleClickNode={handleDoubleClickNode}
					onHoverChange={setHoverState}
					onCanvasInteract={handleCanvasInteract}
					onViewportResize={handleViewportResize}
					onFrameRendered={handleCanvasFrame}
				/>
			) : isSnapshotEmpty ? (
				<EmptyState className="flex-col gap-2">
					<Share2
						className="size-9 text-muted-foreground/50"
						strokeWidth={1.3}
						aria-hidden
					/>
					<p className="font-medium text-foreground text-sm">
						{t("sidebarGraph.emptyGraph")}
					</p>
					<p className="max-w-[240px] text-muted-foreground text-xs">
						{t("sidebarGraph.emptyGraphHint")}
					</p>
				</EmptyState>
			) : (
				<EmptyState className="flex-col gap-2.5">
					<p className="font-medium text-muted-foreground text-xs">
						{t("sidebarGraph.emptyFiltered")}
					</p>
					<Button
						type="button"
						variant="outline"
						size="sm"
						onClick={handleResetFilters}
						className="apple-press"
					>
						{t("sidebarGraph.resetFilters")}
					</Button>
				</EmptyState>
			)}

			{/* Top Floating Glass Control Strip */}
			<div className="pointer-events-none absolute inset-x-2.5 top-2.5 z-10 flex items-center justify-between gap-1.5">
				{/* Left: Scope + Layout Segmented Pills */}
				<div className="pointer-events-auto flex min-w-0 items-center gap-1.5">
					<GraphSegmentedControl<GraphScope>
						value={scope}
						onChange={handleScopeChange}
						options={[
							{ value: "local", label: t("sidebarGraph.scopeLocal") },
							{ value: "global", label: t("sidebarGraph.scopeGlobal") },
						]}
					/>

					<GraphSegmentedControl<GraphLayoutMode>
						value={layout}
						onChange={handleLayoutChange}
						itemClassName="px-2"
						options={[
							{
								value: "force",
								title: t("sidebarGraph.layoutForce"),
								ariaLabel: t("sidebarGraph.layoutForce"),
								icon: <Network className="size-3.5" aria-hidden />,
								label: !isNarrowRail ? (
									<span>{t("sidebarGraph.layoutForce")}</span>
								) : null,
							},
							{
								value: "lineage",
								title: t("sidebarGraph.layoutLineage"),
								ariaLabel: t("sidebarGraph.layoutLineage"),
								icon: <GitBranch className="size-3.5" aria-hidden />,
								label: !isNarrowRail ? (
									<span>{t("sidebarGraph.layoutLineage")}</span>
								) : null,
							},
						]}
					/>
				</div>

				{/* Right: Follow Active Pin + Filter Popover Trigger */}
				<div className="pointer-events-auto flex shrink-0 items-center gap-1.5">
					<Button
						type="button"
						variant="ghost"
						size="icon-sm"
						aria-pressed={followActive}
						aria-label={
							followActive
								? t("sidebarGraph.followActive")
								: t("sidebarGraph.pinFocus")
						}
						title={
							followActive
								? t("sidebarGraph.followActive")
								: t("sidebarGraph.pinFocus")
						}
						onClick={handleToggleFollow}
						className={cn(
							"apple-glass-dock apple-press size-[30px] cursor-pointer rounded-lg hover:bg-popover/90",
							followActive
								? "text-brand hover:text-brand"
								: "text-muted-foreground hover:text-foreground",
						)}
					>
						{followActive ? (
							<Crosshair className="size-3.5" aria-hidden />
						) : (
							<Pin className="size-3.5" aria-hidden />
						)}
					</Button>

					<GraphFilterPopover
						open={filterOpen}
						onOpenChange={setFilterOpen}
						nodeStyle={nodeStyle}
						onNodeStyleChange={handleNodeStyleChange}
						filters={filters}
						onToggleFilter={handleToggleFilter}
						depth={depth}
						onDepthChange={handleDepthChange}
						sizeBy={sizeBy}
						onSizeByChange={setSizeBy}
						searchQuery={searchQuery}
						onSearchQueryChange={setSearchQuery}
						hasActiveFilters={activeFiltersFlag}
					/>
				</div>
			</div>

			{/* Context Status Sub-pill */}
			{!isSnapshotEmpty ? (
				<div className="pointer-events-none absolute top-12 left-2.5 z-10 flex items-center gap-1.5">
					{scope === "local" && focusNode ? (
						<span className="apple-glass-dock flex items-center gap-1.5 rounded-md px-2 py-0.5 font-medium text-[10.5px] text-muted-foreground transition-opacity duration-(--motion-duration-fast) ease-(--motion-ease-out)">
							<span
								aria-hidden
								className={cn(
									"size-1.5 rounded-full transition-colors duration-(--motion-duration-fast) ease-(--motion-ease-out)",
									followActive
										? "bg-success"
										: "bg-[#d97706] dark:bg-[#f59e0b]",
								)}
							/>
							<span className="max-w-[180px] truncate">
								{followActive
									? t("sidebarGraph.following")
									: t("sidebarGraph.pinned")}{" "}
								· {nodeCanvasLabel(focusNode)}
							</span>
						</span>
					) : (
						<span className="apple-glass-dock rounded-md px-2 py-0.5 font-medium text-[10.5px] text-muted-foreground transition-opacity duration-(--motion-duration-fast) ease-(--motion-ease-out)">
							{t("sidebarGraph.globalSummary", {
								papers: paperCount,
								notes: noteCount,
							})}
						</span>
					)}
					{loading ? (
						<Spinner className="size-3 text-muted-foreground/70" />
					) : null}
				</div>
			) : null}

			{/* Hover Edge / Node Micro Tooltip (smooth fade-in & fade-out) */}
			<GraphHoverTooltip
				hover={activeTooltipHover}
				nodeMap={activeGraph.nodeMap}
				viewportWidth={viewportWidth}
			/>

			{/* Bottom-Left Minimal Legend Pill (fades smoothly aside while Inspector is open or pane is narrow) */}
			{!isSnapshotEmpty ? (
				<div
					aria-hidden={hideLegend}
					className={cn(
						"apple-glass-dock pointer-events-none absolute bottom-2.5 left-2.5 z-10 flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-[11px] text-muted-foreground transition-[opacity,transform] duration-(--motion-duration-fast) ease-(--motion-ease-out) motion-reduce:transition-none",
						hideLegend
							? "translate-y-1.5 opacity-0"
							: "translate-y-0 opacity-100",
					)}
				>
					<span className="flex items-center gap-1.5">
						<GraphLegendSwatch kind="note" nodeStyle={nodeStyle} />
						{t("sidebarGraph.legendNote")}
					</span>
					<span className="flex items-center gap-1.5">
						<GraphLegendSwatch kind="paper" nodeStyle={nodeStyle} />
						{t("sidebarGraph.legendPaper")}
					</span>
					{filters.showGhosts ? (
						<span className="flex items-center gap-1.5">
							<GraphLegendSwatch kind="ghost" nodeStyle={nodeStyle} />
							{t("sidebarGraph.legendGhost")}
						</span>
					) : null}
				</div>
			) : null}

			{/* Bottom-Right Minimap & Zoom Stack (glides smoothly above Inspector Card) */}
			{hasVisibleNodes ? (
				<div
					style={{
						transform: `translateY(${-bottomRightLift}px)`,
					}}
					className="pointer-events-none absolute right-2.5 bottom-2.5 z-10 flex flex-col items-end gap-1.5 transition-[transform,opacity] duration-(--motion-duration-normal) ease-(--motion-ease-out) will-change-transform motion-reduce:transition-none"
				>
					{showMinimap ? (
						<GraphMinimap
							ref={minimapRef}
							onNavigate={handleMinimapNavigate}
							onInteract={handleCanvasInteract}
							onReady={handleMinimapReady}
							className="pointer-events-auto"
						/>
					) : null}

					<div className="apple-glass-dock pointer-events-auto flex items-center gap-0.5 rounded-lg p-0.5">
						<Button
							type="button"
							variant="ghost"
							size="icon-xs"
							aria-label={t("sidebarGraph.zoomOut")}
							title={t("sidebarGraph.zoomOut")}
							onClick={() => canvasRef.current?.zoomOut()}
							className="apple-press cursor-pointer text-foreground/80 hover:text-foreground"
						>
							<Minus className="size-3.5" aria-hidden />
						</Button>
						<Button
							type="button"
							variant="ghost"
							size="icon-xs"
							aria-label={t("sidebarGraph.fitView")}
							title={t("sidebarGraph.fitView")}
							onClick={() => canvasRef.current?.fitView(false)}
							className="apple-press cursor-pointer text-foreground/80 hover:text-foreground"
						>
							<Maximize2 className="size-3.5" aria-hidden />
						</Button>
						<Button
							type="button"
							variant="ghost"
							size="icon-xs"
							aria-label={t("sidebarGraph.zoomIn")}
							title={t("sidebarGraph.zoomIn")}
							onClick={() => canvasRef.current?.zoomIn()}
							className="apple-press cursor-pointer text-foreground/80 hover:text-foreground"
						>
							<Plus className="size-3.5" aria-hidden />
						</Button>
					</div>
				</div>
			) : null}

			{/* Bottom Slide-Up Inspector Glass Card (smooth enter & exit) */}
			<AnimatePresence>
				{selectedNode ? (
					<GraphInspectorCard
						key="graph-inspector"
						node={selectedNode}
						relationships={selectedRelationships}
						allNodeMap={allNodeMap}
						isFocused={activeGraph.resolvedFocusId === selectedNode.id}
						isImportingGhost={importingGhostId === selectedNode.id}
						onClose={() => setSelectedNodeId(null)}
						onRecenter={handleRecenter}
						onOpenPaperPdf={onOpenPaperPdf}
						onOpenPaperNote={onOpenPaperNote}
						onOpenNote={onOpenNote}
						onImportGhostPaper={onImportGhostPaper}
						onHeightChange={setInspectorHeight}
					/>
				) : null}
			</AnimatePresence>
		</div>
	);
}

function GraphLegendSwatch({
	kind,
	nodeStyle,
}: {
	kind: "note" | "paper" | "ghost";
	nodeStyle: GraphNodeStyle;
}) {
	if (nodeStyle === "compact-pill") {
		if (kind === "note") {
			return (
				<span
					aria-hidden
					className="inline-block h-2 w-3.5 rounded-full border border-[#6d5ce7]/65 bg-[#6d5ce7]/18 dark:border-[#a78bfa]/70 dark:bg-[#a78bfa]/22"
				/>
			);
		}
		if (kind === "paper") {
			return (
				<span
					aria-hidden
					className="inline-block h-2 w-3.5 rounded-[3px] bg-[#2563eb] dark:bg-[#60a5fa]"
				/>
			);
		}
		return (
			<span
				aria-hidden
				className="inline-block h-2 w-3.5 rounded-[3px] border border-muted-foreground/80 border-dashed"
			/>
		);
	}

	if (nodeStyle === "year-bubble") {
		if (kind === "note") {
			return (
				<span
					aria-hidden
					className="inline-block size-2 rotate-45 rounded-[1.5px] bg-[#ea580c] dark:bg-[#f59e0b]"
				/>
			);
		}
		if (kind === "paper") {
			return (
				<span
					aria-hidden
					className="inline-block size-2.5 rounded-full bg-linear-to-br from-[#5db4d9] to-[#2054c8] ring-1 ring-card dark:from-[#7ac7e0] dark:to-[#3b7ef6]"
				/>
			);
		}
		return (
			<span
				aria-hidden
				className="inline-block size-2.5 rounded-full border border-muted-foreground/80 border-dashed bg-muted-foreground/15"
			/>
		);
	}

	if (nodeStyle === "editorial-mono") {
		if (kind === "note") {
			return (
				<span
					aria-hidden
					className="inline-block size-2 rounded-full bg-[#525a6b] dark:bg-[#9ca3af]"
				/>
			);
		}
		if (kind === "paper") {
			return (
				<span
					aria-hidden
					className="inline-flex size-2 rotate-45 items-center justify-center rounded-[1.5px] border border-[#2e333e] bg-card dark:border-[#d4d7df]"
				/>
			);
		}
		return (
			<span
				aria-hidden
				className="inline-block size-2 rotate-45 rounded-[1.5px] border border-muted-foreground/80 border-dashed"
			/>
		);
	}

	// dual-ring
	if (kind === "note") {
		return (
			<span
				aria-hidden
				className="inline-block size-2 rounded-full bg-[#6d5ce7] dark:bg-[#a78bfa]"
			/>
		);
	}
	if (kind === "paper") {
		return (
			<span
				aria-hidden
				className="inline-flex size-2.5 items-center justify-center rounded-full border border-[#2563eb]/75 dark:border-[#60a5fa]/80"
			>
				<span className="size-1.5 rounded-full bg-[#2563eb] dark:bg-[#60a5fa]" />
			</span>
		);
	}
	return (
		<span
			aria-hidden
			className="inline-block size-2.5 rounded-full border border-muted-foreground/80 border-dashed"
		/>
	);
}

/**
 * Floating micro-tooltip for hovered canvas nodes and edges.
 * Retains the last tooltip snapshot briefly while fading out so leaving a
 * node or edge dissolves smoothly instead of popping away abruptly.
 */
function GraphHoverTooltip({
	hover,
	nodeMap,
	viewportWidth,
}: {
	hover: GraphHoverState;
	nodeMap: ReadonlyMap<string, GraphNode>;
	viewportWidth: number;
}) {
	const { t } = useTranslation("app");
	const [snapshot, setSnapshot] = useState<NonNullable<GraphHoverState> | null>(
		hover,
	);
	const [shown, setShown] = useState(false);

	useEffect(() => {
		if (hover) {
			setSnapshot(hover);
			// Ensure first mount transitions cleanly from opacity-0 -> opacity-100
			const rafId = requestAnimationFrame(() => setShown(true));
			return () => cancelAnimationFrame(rafId);
		}
		setShown(false);
		const timer = window.setTimeout(() => {
			setSnapshot(null);
		}, MOTION_MS.fast + 20);
		return () => window.clearTimeout(timer);
	}, [hover]);

	if (!snapshot) return null;

	const left = Math.max(122, Math.min(viewportWidth - 122, snapshot.x));
	const top = Math.max(76, snapshot.y - 10);

	return (
		<div
			style={{ left, top, transform: "translate(-50%, -100%)" }}
			className="pointer-events-none absolute z-20"
		>
			<div
				className={cn(
					"apple-glass-popover max-w-[236px] origin-bottom rounded-lg px-2.5 py-1.5 text-xs transition-[opacity,transform] duration-(--motion-duration-fast) ease-(--motion-ease-out) will-change-[transform,opacity]",
					shown
						? "translate-y-0 scale-100 opacity-100"
						: "translate-y-1 scale-[0.96] opacity-0",
				)}
			>
				{snapshot.kind === "node" ? (
					<NodeTooltipBody node={snapshot.node} t={t} />
				) : (
					<EdgeTooltipBody edge={snapshot.edge} nodeMap={nodeMap} t={t} />
				)}
			</div>
		</div>
	);
}

type AppT = ReturnType<typeof useTranslation<"app">>["t"];

function NodeTooltipBody({ node, t }: { node: GraphNode; t: AppT }) {
	let badge: string;
	if (node.kind === "paper") {
		const venue = node.venue ? ` · ${node.venue}` : "";
		badge = `${t("sidebarGraph.kindPaper")}${venue}`;
	} else if (node.kind === "ghost") {
		badge = `${t("sidebarGraph.kindGhost")} · ${t("sidebarGraph.coCitedByCount", { count: node.coCitedBy.length })}`;
	} else if (node.kind === "paper_note") {
		badge = t("sidebarGraph.kindPaperNote");
	} else {
		badge = t("sidebarGraph.kindNote");
	}

	return (
		<>
			<div className="mb-0.5 truncate font-medium text-[10px] text-muted-foreground">
				{badge}
			</div>
			<div className="line-clamp-2 font-semibold text-foreground leading-snug">
				{node.title}
			</div>
			<div className="mt-1 text-[10px] text-muted-foreground/80">
				{node.kind === "ghost"
					? t("sidebarGraph.tooltipGhostHint")
					: t("sidebarGraph.tooltipHint")}
			</div>
		</>
	);
}

function EdgeTooltipBody({
	edge,
	nodeMap,
	t,
}: {
	edge: Extract<NonNullable<GraphHoverState>, { kind: "edge" }>["edge"];
	nodeMap: ReadonlyMap<string, GraphNode>;
	t: AppT;
}) {
	const src = nodeMap.get(edge.source);
	const dst = nodeMap.get(edge.target);
	const srcLabel = src ? nodeShortLabel(src) : edge.source;
	const dstLabel = dst ? nodeShortLabel(dst) : edge.target;

	let relationLabel: string;
	if (edge.kind === "citation") {
		relationLabel = t("sidebarGraph.edgeCites", {
			source: srcLabel,
			target: dstLabel,
		});
	} else if (edge.kind === "bridge") {
		relationLabel = t("sidebarGraph.edgeBridgeTooltip", {
			source: srcLabel,
			target: dstLabel,
		});
	} else if (edge.kind === "paper_note_link") {
		relationLabel = t("sidebarGraph.edgePaperNote");
	} else {
		relationLabel = t("sidebarGraph.edgeWikilink");
	}

	return (
		<>
			<div className="font-semibold text-[10px] text-foreground">
				{relationLabel}
			</div>
			{edge.label ? (
				<div className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">
					{edge.label}
				</div>
			) : null}
		</>
	);
}
