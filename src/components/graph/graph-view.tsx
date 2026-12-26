import { Crosshair, Expand, Pin, RefreshCw, Share2 } from "lucide-react";
import { AnimatePresence } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { EmptyState } from "@/components/shared/empty-state";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/core/utils";
import {
	computeActiveGraph,
	countNodeRelationships,
	DEFAULT_GRAPH_FILTERS,
	type GraphDepth,
	type GraphFilters,
	type GraphGhostNode,
	type GraphNode,
	type GraphNodeStyle,
	type GraphNoteNode,
	type GraphPaperMetaHints,
	type GraphPaperNode,
	type GraphPaperNoteNode,
	type GraphPartitionMode,
	type GraphScope,
	type GraphSizeBy,
	graphNodeStyleStore,
	hasNonDefaultFilters,
	nodeCanvasLabel,
	type PartitionCustomProperty,
	parsePaperMonth,
	resolvePartitionAssignment,
	setGraphNodeStyle,
	type VaultGraphSnapshot,
} from "@/lib/graph";
import type { PaperMetadata } from "@/lib/paper/types";
import {
	GraphCanvas,
	type GraphCanvasHandle,
	type GraphHoverState,
	type GraphMinimapFrame,
} from "./graph-canvas";
import { GraphFilterPopover } from "./graph-filter-popover";
import { GraphHoverTooltip } from "./graph-hover-tooltip";
import { GraphInspectorCard } from "./graph-inspector-card";
import {
	GraphMinimap,
	type GraphMinimapHandle,
	MINIMAP_HEIGHT,
} from "./graph-minimap";
import { GraphZoom } from "./graph-zoom";

export interface GraphViewProps {
	compact?: boolean;
	vaultPath?: string | null;
	onExpand?: () => void;
	onFocusChange?: (id: string | null) => void;
	/** Snapshot returned by `vault_graph_snapshot` (null while loading or no vault). */
	snapshot: VaultGraphSnapshot | null;
	/** Optional library paper records keyed by vault-relative path for abstract/venue details. */
	papersByPath?: ReadonlyMap<string, PaperMetadata>;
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
	/** Import an unimported ghost paper into the library. */
	onImportGhostPaper?: (node: GraphGhostNode) => void;
	/** Whether a reverse-citation scan is currently running. */
	citingScanBusy?: boolean;
	/** Trigger a background reverse-citation scan for citing ghost nodes. */
	onScanCiting?: () => void;
	/** Manual retry/refresh callback. */
	onRefresh?: () => void;
	initialSelection?: string | null;
	onSelection?: (id: string | null) => void;
	/** Optional custom properties schema for timeline partitioning. */
	customProperties?: readonly PartitionCustomProperty[];
	/** Open the create-custom-property dialog from the partition picker. */
	onAddProperty?: () => void;
	/** Controlled timeline partition mode (defaults to internal state starting at `none`). */
	partitionMode?: GraphPartitionMode;
	onPartitionModeChange?: (mode: GraphPartitionMode) => void;
	scope?: GraphScope;
	onScopeChange?: (scope: GraphScope) => void;
	lineageOrder?: "asc" | "desc";
	className?: string;
}

const DOT_GRID_STYLE: React.CSSProperties = {
	backgroundImage:
		"radial-gradient(color-mix(in oklch, var(--foreground) 9%, transparent) 1px, transparent 1px)",
	backgroundSize: "18px 18px",
};

export function GraphView({
	compact = false,
	vaultPath = null,
	onExpand,
	onFocusChange,
	snapshot,
	papersByPath,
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
	citingScanBusy = false,
	onScanCiting,
	initialSelection = null,
	onSelection,
	onRefresh,
	customProperties,
	onAddProperty,
	partitionMode: controlledPartitionMode,
	onPartitionModeChange,
	scope: controlledScope,
	onScopeChange,
	lineageOrder: controlledLineageOrder,
	className,
}: GraphViewProps) {
	const { t } = useTranslation("app");

	const [internalScope, setInternalScope] = useState<GraphScope>(() =>
		compact || activeNodeId ? "local" : "global",
	);
	const scope = controlledScope ?? internalScope;
	const setScope = useCallback(
		(next: GraphScope) => {
			if (onScopeChange) onScopeChange(next);
			else setInternalScope(next);
		},
		[onScopeChange],
	);
	const [internalPartitionMode, setInternalPartitionMode] =
		useState<GraphPartitionMode>({ kind: "none" });
	const partitionMode = controlledPartitionMode ?? internalPartitionMode;
	const setPartitionMode = useCallback(
		(next: GraphPartitionMode) => {
			if (onPartitionModeChange) onPartitionModeChange(next);
			else setInternalPartitionMode(next);
		},
		[onPartitionModeChange],
	);
	const lineageOrder = controlledLineageOrder ?? "asc";
	const [followActive, setFollowActive] = useState(true);
	const [pinnedFocusId, setPinnedFocusId] = useState<string | null>(null);
	const [depth, setDepth] = useState<GraphDepth>(1);
	const [sizeBy, setSizeBy] = useState<GraphSizeBy>("degree");
	const nodeStyle = useStore(graphNodeStyleStore, (s) => s.nodeStyle);
	const [filters, setFilters] = useState<GraphFilters>(DEFAULT_GRAPH_FILTERS);
	const [searchQuery, setSearchQuery] = useState("");
	const [filterOpen, setFilterOpen] = useState(false);
	const [selectedNodeId, setSelectedNodeId] = useState<string | null>(
		initialSelection,
	);
	useEffect(() => onSelection?.(selectedNodeId), [selectedNodeId, onSelection]);
	const [hoverState, setHoverState] = useState<GraphHoverState>(null);
	const [viewportWidth, setViewportWidth] = useState(440);
	const [viewportHeight, setViewportHeight] = useState(520);
	const [fitTrigger, setFitTrigger] = useState(0);

	const canvasRef = useRef<GraphCanvasHandle>(null);
	const minimapRef = useRef<GraphMinimapHandle>(null);

	const effectiveFocusInput = followActive
		? (activeNodeId ?? pinnedFocusId)
		: (pinnedFocusId ?? activeNodeId);

	useEffect(
		() => onFocusChange?.(effectiveFocusInput),
		[effectiveFocusInput, onFocusChange],
	);
	const allNodeMap = useMemo(() => {
		const map = new Map<string, GraphNode>();
		if (!snapshot) return map;
		for (const node of snapshot.nodes) {
			map.set(node.id, node);
		}
		return map;
	}, [snapshot]);

	const fallbackFocusId = useMemo(() => {
		if (!snapshot || snapshot.nodes.length === 0) return null;
		const allowed = new Set<string>();
		for (const node of snapshot.nodes) {
			if (node.kind === "note" && !filters.showNotes) continue;
			if (node.kind === "paper" && !filters.showPapers) continue;
			if (node.kind === "ghost" && !filters.showGhosts) continue;
			if (node.kind === "paper_note" && !filters.expandPaperNotes) continue;
			allowed.add(node.id);
		}
		if (allowed.size === 0) return null;
		const deg = new Map<string, number>();
		for (const edge of snapshot.edges) {
			if (allowed.has(edge.source) && allowed.has(edge.target)) {
				deg.set(edge.source, (deg.get(edge.source) ?? 0) + 1);
				deg.set(edge.target, (deg.get(edge.target) ?? 0) + 1);
			}
		}
		let bestId: string | null = null;
		let bestDeg = -1;
		for (const id of allowed) {
			const d = deg.get(id) ?? 0;
			if (d > bestDeg) {
				bestDeg = d;
				bestId = id;
			}
		}
		return bestId;
	}, [snapshot, filters]);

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
		const candidateFocus =
			scope === "local"
				? (effectiveFocusInput ?? selectedNodeId ?? fallbackFocusId)
				: effectiveFocusInput;
		const computed = computeActiveGraph(snapshot, {
			filters,
			scope,
			focusNodeId: candidateFocus,
			depth,
			searchQuery,
		});
		if (
			scope === "local" &&
			!computed.resolvedFocusId &&
			(selectedNodeId || fallbackFocusId)
		) {
			return computeActiveGraph(snapshot, {
				filters,
				scope,
				focusNodeId: selectedNodeId ?? fallbackFocusId,
				depth,
				searchQuery,
			});
		}
		return computed;
	}, [
		snapshot,
		filters,
		scope,
		effectiveFocusInput,
		selectedNodeId,
		fallbackFocusId,
		depth,
		searchQuery,
	]);

	const nodeMonths = useMemo(() => {
		const map = new Map<string, number | null>();
		for (const node of activeGraph.nodes) {
			if (node.kind === "paper") {
				const record = papersByPath?.get(node.path);
				map.set(
					node.id,
					parsePaperMonth(record?.date, node.arxivId ?? record?.arxiv_id),
				);
			} else if (node.kind === "ghost") {
				map.set(node.id, parsePaperMonth(node.date, node.arxivId));
			}
		}
		return map;
	}, [activeGraph.nodes, papersByPath]);

	const { nodeMeta, nodeHasCode } = useMemo(() => {
		const metaMap = new Map<string, GraphPaperMetaHints>();
		const codeSet = new Set<string>();
		for (const node of activeGraph.nodes) {
			if (node.kind !== "paper") continue;
			const record = papersByPath?.get(node.path);
			if (!record) continue;
			const cleanTags = record.tags.map((tag) =>
				typeof tag === "string"
					? { name: tag }
					: { name: tag.name, color: tag.color ?? null },
			);
			metaMap.set(node.path, {
				date: record.date ?? null,
				codeRepo: record.code_repo ?? null,
				customProps: record.custom_props ?? null,
				tags: cleanTags,
			});
			if (record.code_repo?.trim()) {
				codeSet.add(node.id);
			}
		}
		return { nodeMeta: metaMap, nodeHasCode: codeSet };
	}, [activeGraph.nodes, papersByPath]);

	const partition = useMemo(
		() =>
			resolvePartitionAssignment(activeGraph.nodes, {
				mode: partitionMode,
				nodeMeta,
				customProperties,
				otherLabel: t("sidebarGraph.partitionOther"),
				unassignedLabel: t("sidebarGraph.partitionUnassigned"),
			}),
		[activeGraph.nodes, partitionMode, nodeMeta, customProperties, t],
	);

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
		if (snapshot && selectedNodeId && !allNodeMap.has(selectedNodeId)) {
			setSelectedNodeId(null);
		}
	}, [selectedNodeId, allNodeMap, snapshot]);

	const selectedNode = selectedNodeId
		? (allNodeMap.get(selectedNodeId) ?? null)
		: null;
	const selectedPaperRecord =
		selectedNode?.kind === "paper"
			? papersByPath?.get(selectedNode.path)
			: undefined;

	const selectedRelationships = useMemo(() => {
		if (!snapshot || !selectedNode) {
			return { citesOut: 0, citedIn: 0, wikis: 0, bridges: 0 };
		}
		return countNodeRelationships(snapshot, selectedNode.id);
	}, [snapshot, selectedNode]);

	const focusNode = activeGraph.resolvedFocusId
		? (allNodeMap.get(activeGraph.resolvedFocusId) ?? null)
		: null;

	const activeFiltersFlag =
		hasNonDefaultFilters(filters, searchQuery) || partitionMode.kind !== "none";

	const handleToggleFilter = useCallback((key: keyof GraphFilters) => {
		setFilters((prev) => ({ ...prev, [key]: !prev[key] }));
		setFitTrigger((n) => n + 1);
	}, []);

	const handleResetFilters = useCallback(() => {
		setFilters(DEFAULT_GRAPH_FILTERS);
		setSearchQuery("");
		setFitTrigger((n) => n + 1);
	}, []);

	const partitionKey =
		partitionMode.kind === "property"
			? `prop:${partitionMode.propertyId}`
			: partitionMode.kind;
	const prevViewControlsRef = useRef({
		scope,
		lineageOrder,
		partitionKey,
		nodeStyle,
	});
	useEffect(() => {
		const prev = prevViewControlsRef.current;
		if (
			prev.scope !== scope ||
			prev.lineageOrder !== lineageOrder ||
			prev.partitionKey !== partitionKey ||
			(partitionMode.kind !== "none" && prev.nodeStyle !== nodeStyle)
		) {
			prevViewControlsRef.current = {
				scope,
				lineageOrder,
				partitionKey,
				nodeStyle,
			};
			setFitTrigger((n) => n + 1);
		} else {
			prevViewControlsRef.current = {
				scope,
				lineageOrder,
				partitionKey,
				nodeStyle,
			};
		}
	}, [scope, lineageOrder, partitionKey, partitionMode.kind, nodeStyle]);

	const handleDepthChange = useCallback(
		(next: GraphDepth) => {
			setDepth(next);
			setScope("local");
			setFitTrigger((n) => n + 1);
		},
		[setScope],
	);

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
						strokeWidth={1.5}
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
	// Top floating control bar occupies y=10..40; reserve 48px at top so bottom-right controls never overlap it
	// Bottom-center unified toolbar occupies up to ~320px centered, so avoid overlapping minimap/legend/zoom
	const availableRightHeight = viewportHeight - 10 - 48;
	const showMinimap =
		hasVisibleNodes &&
		viewportWidth >= 700 &&
		availableRightHeight >= MINIMAP_HEIGHT + 4;
	const liftZoomForBottomDock = !showMinimap && viewportWidth < 520;

	return (
		<div
			className={cn(
				"paper-graph relative flex h-full min-h-0 w-full select-none flex-col overflow-hidden bg-sidebar",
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
					layout="lineage"
					lineageOrder={lineageOrder}
					nodeMonths={nodeMonths}
					partition={partition}
					nodeHasCode={nodeHasCode}
					sizeBy={sizeBy}
					nodeStyle={nodeStyle}
					expandPaperNotes={filters.expandPaperNotes}
					focusNodeId={activeGraph.resolvedFocusId}
					selectedNodeId={selectedNodeId}
					inspectorHeight={0}
					visible={visible}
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
						strokeWidth={1.5}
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
			<TooltipProvider delayDuration={300}>
				<div className="pointer-events-none absolute inset-x-2.5 top-2.5 z-10 flex items-center justify-between gap-1.5">
					{/* Left: Context Status Sub-pill */}
					<div className="pointer-events-none flex min-w-0 items-center gap-1.5">
						{!isSnapshotEmpty &&
						((scope === "local" && focusNode) || loading) ? (
							<>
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
								) : null}
								{loading ? (
									<Spinner className="size-3 text-muted-foreground/70" />
								) : null}
							</>
						) : null}
					</div>

					{/* Right: Expand + Follow Active Pin + Filter Popover Trigger */}
					<div className="pointer-events-auto flex shrink-0 items-center gap-1">
						{onExpand ? (
							<Button
								type="button"
								variant="ghost"
								size="icon-xs"
								title={t("sidebarGraph.expand")}
								aria-label={t("sidebarGraph.expand")}
								onClick={onExpand}
								className="text-muted-foreground hover:text-foreground"
							>
								<Expand aria-hidden />
							</Button>
						) : null}
						{(scope === "local" && activeNodeId) || focusNode ? (
							<Tooltip>
								<TooltipTrigger asChild>
									<Button
										type="button"
										variant="ghost"
										size="icon-xs"
										aria-pressed={followActive}
										aria-label={
											followActive
												? t("sidebarGraph.followActive")
												: t("sidebarGraph.pinFocus")
										}
										onClick={handleToggleFollow}
										className={cn(
											followActive
												? "text-brand hover:text-brand"
												: "text-muted-foreground hover:text-foreground",
										)}
									>
										{followActive ? (
											<Crosshair aria-hidden />
										) : (
											<Pin aria-hidden />
										)}
									</Button>
								</TooltipTrigger>
								<TooltipContent side="bottom">
									{followActive
										? t("sidebarGraph.followActive")
										: t("sidebarGraph.pinFocus")}
								</TooltipContent>
							</Tooltip>
						) : null}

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
							partitionMode={partitionMode}
							onPartitionModeChange={setPartitionMode}
							customProperties={customProperties}
							onAddProperty={onAddProperty}
							citingScanBusy={citingScanBusy}
							citingScanUpdatedAt={snapshot?.citingScanUpdatedAt ?? null}
							citingScanSeeds={snapshot?.citingScanSeeds ?? 0}
							onScanCiting={
								onScanCiting
									? () => {
											if (!filters.showGhosts || !filters.showCitingGhosts) {
												setFilters((prev) => ({
													...prev,
													showGhosts: true,
													showCitingGhosts: true,
												}));
											}
											onScanCiting();
										}
									: undefined
							}
							hasActiveFilters={activeFiltersFlag}
						/>
					</div>
				</div>
			</TooltipProvider>

			{/* Hover Edge / Node Micro Tooltip (smooth fade-in & fade-out) */}
			<GraphHoverTooltip
				hover={activeTooltipHover}
				nodeMap={activeGraph.nodeMap}
				viewportWidth={viewportWidth}
			/>

			{/* Bottom-Left Compact Legend (code link + ghost direction indicators) */}
			{!compact &&
			hasVisibleNodes &&
			(partition || nodeHasCode.size > 0 || filters.showGhosts) ? (
				<div className="apple-glass-dock pointer-events-none absolute bottom-2.5 left-2.5 z-10 hidden items-center gap-2.5 rounded-lg px-2.5 py-1 text-[10.5px] text-muted-foreground sm:flex">
					{nodeHasCode.size > 0 ? (
						<>
							<span className="flex items-center gap-1.5">
								<span
									aria-hidden
									className="inline-block h-2.5 w-3.5 rounded-full bg-brand"
								/>
								{t("sidebarGraph.legendCode")}
							</span>
							<span className="flex items-center gap-1.5">
								<span
									aria-hidden
									className="inline-block h-2.5 w-3.5 rounded-full border border-brand bg-card"
								/>
								{t("sidebarGraph.legendNoCode")}
							</span>
						</>
					) : null}
					{filters.showGhosts && filters.showReferencedGhosts ? (
						<span className="flex items-center gap-1.5">
							<span
								aria-hidden
								className="inline-block h-2.5 w-3.5 rounded-full border border-muted-foreground/75 border-dashed"
							/>
							{t("sidebarGraph.legendGhostReferenced")}
						</span>
					) : null}
					{filters.showGhosts && filters.showCitingGhosts ? (
						<span className="flex items-center gap-1.5">
							<span
								aria-hidden
								className="inline-block h-2.5 w-3.5 rounded-full border border-[#0d9488] border-dashed dark:border-[#2dd4bf]"
							/>
							{t("sidebarGraph.legendGhostCiting")}
						</span>
					) : null}
				</div>
			) : null}

			{/* Bottom-Right Minimap & Vertical Zoom Cluster */}
			{hasVisibleNodes ? (
				<div
					className={cn(
						"pointer-events-none absolute right-2.5 z-10 flex items-end gap-1.5",
						liftZoomForBottomDock ? "bottom-12" : "bottom-2.5",
					)}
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

					<GraphZoom
						canvasRef={canvasRef}
						orientation={showMinimap ? "vertical" : "horizontal"}
					/>
				</div>
			) : null}

			{/* Top-Right Floating Inspector Modal */}
			<AnimatePresence>
				{selectedNode ? (
					<GraphInspectorCard
						key="graph-inspector"
						node={selectedNode}
						vaultPath={vaultPath}
						paperRecord={selectedPaperRecord}
						relationships={selectedRelationships}
						edges={activeGraph.edges}
						allNodeMap={allNodeMap}
						isImportingGhost={importingGhostId === selectedNode.id}
						onClose={() => setSelectedNodeId(null)}
						onSelectNode={setSelectedNodeId}
						onOpenPaperPdf={onOpenPaperPdf}
						onOpenPaperNote={onOpenPaperNote}
						onOpenNote={onOpenNote}
						onImportGhostPaper={onImportGhostPaper}
						hasMinimap={showMinimap}
					/>
				) : null}
			</AnimatePresence>
		</div>
	);
}
