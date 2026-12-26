import {
	forwardRef,
	useCallback,
	useEffect,
	useImperativeHandle,
	useRef,
} from "react";
import {
	type ActiveGraph,
	computeFitCamera,
	computeLineageLayout,
	computeYearBubbleColor,
	computeYearSpan,
	createGraphVisualState,
	EDGE_CITATION_ALPHA,
	EDGE_DEFAULT_ALPHA,
	edgeVisualKey,
	type GraphEdge,
	type GraphLayoutMode,
	type GraphNode,
	type GraphNodeStyle,
	type GraphPartitionAssignment,
	type GraphScope,
	type GraphSizeBy,
	type GraphVisualState,
	hitTestNodeShape,
	type LineageLayoutResult,
	type NodeScreenShape,
	nodeLabelParts,
	type PillMetrics,
	type Point2D,
	resolveNodeScreenShape,
	type SimNodeState,
	solveEdgeArrowEndpoint,
	stepForceLayout,
	stepGraphVisualState,
	stepLineageSpring,
	syncSimNodes,
} from "@/lib/graph";
import { prefersReducedMotion } from "@/lib/platform/motion";
import { observeUiTheme } from "@/lib/ui/theme";
import {
	type GraphCanvasPalette,
	resolveGraphCanvasPalette,
} from "./canvas-theme";

const MONTH_ABBR = [
	"Jan",
	"Feb",
	"Mar",
	"Apr",
	"May",
	"Jun",
	"Jul",
	"Aug",
	"Sep",
	"Oct",
	"Nov",
	"Dec",
] as const;

export type GraphHoverState =
	| { kind: "node"; node: GraphNode; x: number; y: number }
	| { kind: "edge"; edge: GraphEdge; x: number; y: number }
	| null;

export interface GraphMinimapFrame {
	graph: ActiveGraph;
	positions: ReadonlyMap<string, Point2D>;
	camera: { x: number; y: number; zoom: number };
	viewport: { width: number; height: number };
	focusNodeId: string | null;
	selectedNodeId: string | null;
	nodeStyle: GraphNodeStyle;
	palette: GraphCanvasPalette;
}

export interface GraphCanvasHandle {
	zoomIn: () => void;
	zoomOut: () => void;
	fitView: (immediate?: boolean) => void;
	centerOnWorld: (x: number, y: number, immediate?: boolean) => void;
	requestRedraw: () => void;
}

export interface GraphCanvasProps {
	graph: ActiveGraph;
	path?: readonly string[];
	scope: GraphScope;
	layout: GraphLayoutMode;
	lineageOrder?: "asc" | "desc";
	nodeMonths?: ReadonlyMap<string, number | null>;
	partition?: GraphPartitionAssignment | null;
	/** Paper node IDs that have an associated `code_repo` URL. */
	nodeHasCode?: ReadonlySet<string>;
	sizeBy: GraphSizeBy;
	nodeStyle: GraphNodeStyle;
	expandPaperNotes: boolean;
	focusNodeId: string | null;
	selectedNodeId: string | null;
	inspectorHeight: number;
	visible: boolean;
	lineageNoteTrackLabel: string;
	fitTrigger: number;
	onSelectNode: (nodeId: string | null) => void;
	onDoubleClickNode: (node: GraphNode) => void;
	onHoverChange: (hover: GraphHoverState) => void;
	onCanvasInteract?: () => void;
	onViewportResize?: (size: { width: number; height: number }) => void;
	onFrameRendered?: (frame: GraphMinimapFrame) => void;
}

interface CameraState {
	x: number;
	y: number;
	zoom: number;
	targetX: number;
	targetY: number;
	targetZoom: number;
}

function drawRoundedRect(
	ctx: CanvasRenderingContext2D,
	x: number,
	y: number,
	w: number,
	h: number,
	r: number,
) {
	const rr = Math.min(r, w / 2, h / 2);
	ctx.beginPath();
	ctx.moveTo(x + rr, y);
	ctx.arcTo(x + w, y, x + w, y + h, rr);
	ctx.arcTo(x + w, y + h, x, y + h, rr);
	ctx.arcTo(x, y + h, x, y, rr);
	ctx.arcTo(x, y, x + w, y, rr);
	ctx.closePath();
}

function drawDiamondPath(
	ctx: CanvasRenderingContext2D,
	cx: number,
	cy: number,
	r: number,
) {
	ctx.beginPath();
	ctx.moveTo(cx, cy - r);
	ctx.quadraticCurveTo(cx + r * 0.16, cy - r * 0.84, cx + r, cy);
	ctx.quadraticCurveTo(cx + r * 0.84, cy + r * 0.16, cx, cy + r);
	ctx.quadraticCurveTo(cx - r * 0.16, cy + r * 0.84, cx - r, cy);
	ctx.quadraticCurveTo(cx - r * 0.84, cy - r * 0.16, cx, cy - r);
	ctx.closePath();
}

interface WatermarkSprite {
	canvas: HTMLCanvasElement;
	cssW: number;
	cssH: number;
	pad: number;
}

/**
 * Rasterize a hollow glyph outline cleanly by double-stroking and punching out
 * the filled interior (`destination-out`), eliminating internal contour seams
 * produced by variable fonts under direct `strokeText()`.
 */
function getHollowWatermarkSprite(
	cache: Map<string, WatermarkSprite>,
	label: string,
	fontSize: number,
	fontSans: string,
	strokeColor: string,
	outerStrokeW: number,
	dpr: number,
): WatermarkSprite | null {
	if (typeof document === "undefined") return null;
	const key = `${label}|${fontSize}|${fontSans}|${strokeColor}|${outerStrokeW}|${dpr}`;
	const cached = cache.get(key);
	if (cached) return cached;

	const offscreen = document.createElement("canvas");
	const octx = offscreen.getContext("2d");
	if (!octx) return null;

	const font = `700 ${fontSize}px ${fontSans}`;
	octx.font = font;
	const textW = octx.measureText(label).width;
	const pad = Math.ceil(outerStrokeW * 2 + 4);
	const cssW = Math.max(1, Math.ceil(textW) + pad * 2);
	const cssH = Math.max(1, Math.ceil(fontSize * 1.35) + pad * 2);

	offscreen.width = Math.max(1, Math.round(cssW * dpr));
	offscreen.height = Math.max(1, Math.round(cssH * dpr));
	octx.scale(dpr, dpr);

	octx.font = font;
	octx.textAlign = "right";
	octx.textBaseline = "middle";
	octx.lineJoin = "round";
	octx.miterLimit = 2;

	// Outer stroke (doubled width so half remains outside after fill knockout)
	octx.strokeStyle = strokeColor;
	octx.lineWidth = outerStrokeW * 2;
	octx.strokeText(label, cssW - pad, cssH / 2);

	// Knock out glyph interior so internal variable-font overlaps disappear
	octx.globalCompositeOperation = "destination-out";
	octx.fillStyle = "#000000";
	octx.fillText(label, cssW - pad, cssH / 2);

	if (cache.size > 48) cache.clear();
	const sprite = { canvas: offscreen, cssW, cssH, pad };
	cache.set(key, sprite);
	return sprite;
}

function drawPaperMicroIcon(
	ctx: CanvasRenderingContext2D,
	cx: number,
	cy: number,
	size: number,
	color: string,
) {
	const w = size * 0.92;
	const h = size * 1.1;
	const x = cx - w / 2;
	const y = cy - h / 2;
	ctx.save();
	ctx.strokeStyle = color;
	ctx.lineWidth = 1.25;
	ctx.lineCap = "round";
	ctx.lineJoin = "round";
	drawRoundedRect(ctx, x, y, w, h, 2);
	ctx.stroke();
	ctx.beginPath();
	ctx.moveTo(x + w * 0.24, y + h * 0.36);
	ctx.lineTo(x + w * 0.76, y + h * 0.36);
	ctx.moveTo(x + w * 0.24, y + h * 0.62);
	ctx.lineTo(x + w * 0.64, y + h * 0.62);
	ctx.stroke();
	ctx.restore();
}

function drawPlusMicroIcon(
	ctx: CanvasRenderingContext2D,
	cx: number,
	cy: number,
	size: number,
	color: string,
) {
	const r = size * 0.44;
	ctx.save();
	ctx.strokeStyle = color;
	ctx.lineWidth = 1.3;
	ctx.lineCap = "round";
	ctx.beginPath();
	ctx.moveTo(cx - r, cy);
	ctx.lineTo(cx + r, cy);
	ctx.moveTo(cx, cy - r);
	ctx.lineTo(cx, cy + r);
	ctx.stroke();
	ctx.restore();
}

function drawLabelPill(
	ctx: CanvasRenderingContext2D,
	x: number,
	y: number,
	text: string,
	subtext: string | null,
	palette: GraphCanvasPalette,
	bold: boolean,
	alpha: number,
	dimmedText: boolean,
	measureTextWidth: (font: string, value: string) => number,
) {
	if (alpha <= 0.01) return;
	ctx.save();
	ctx.globalAlpha *= alpha;
	const labelFont = `${bold ? 600 : 500} 10.5px ${palette.fontSans}`;
	const subFont = `500 9.5px ${palette.fontMono}`;

	const tw = measureTextWidth(labelFont, text);
	let fullW = tw;
	if (subtext) {
		fullW += measureTextWidth(subFont, ` ${subtext}`);
	}

	ctx.fillStyle = palette.labelBg;
	drawRoundedRect(ctx, x - fullW / 2 - 4, y - 7.5, fullW + 8, 15, 4);
	ctx.fill();

	ctx.textBaseline = "middle";
	ctx.textAlign = "left";
	const startX = x - fullW / 2;
	ctx.font = labelFont;
	ctx.fillStyle = dimmedText ? palette.mutedFg : palette.fg;
	ctx.fillText(text, startX, y);
	if (subtext) {
		ctx.font = subFont;
		ctx.fillStyle = palette.mutedFg;
		ctx.fillText(` ${subtext}`, startX + tw, y + 0.3);
	}
	ctx.restore();
}

function renderCompactPillNode(
	ctx: CanvasRenderingContext2D,
	node: GraphNode,
	x: number,
	y: number,
	pill: PillMetrics,
	scale: number,
	opts: {
		isFocus: boolean;
		isSelected: boolean;
		hoverAmount: number;
		haloAmount: number;
		displayAlpha: number;
		expandedNotes: boolean;
		accentOverride?: string;
		hasCode?: boolean;
		codeTracking?: boolean;
	},
	palette: GraphCanvasPalette,
) {
	const {
		isFocus,
		isSelected,
		hoverAmount,
		haloAmount,
		displayAlpha,
		expandedNotes,
		accentOverride,
		hasCode = false,
		codeTracking = false,
	} = opts;
	const active = isFocus || isSelected;
	const activeEmphasis = Math.max(hoverAmount, isSelected ? 1 : 0);
	const isPaper = node.kind === "paper" || node.kind === "ghost";
	const defaultAccent =
		node.kind === "paper" || node.kind === "paper_note"
			? palette.paper
			: node.kind === "ghost"
				? palette.brand
				: palette.note;
	const accentColor = accentOverride ?? defaultAccent;
	const solidPaperFill =
		node.kind === "paper" && (active || (codeTracking && hasCode));

	const rx = x - pill.halfW;
	const ry = y - pill.halfH;

	ctx.save();
	if (Math.abs(scale - 1) > 0.002) {
		ctx.translate(x, y);
		ctx.scale(scale, scale);
		ctx.translate(-x, -y);
	}

	// Subtle outer halo ring for focus / selection / search hits
	if (haloAmount > 0.02) {
		ctx.save();
		const haloPad = 2.6 + haloAmount * 1.2;
		drawRoundedRect(
			ctx,
			rx - haloPad,
			ry - haloPad,
			pill.width + haloPad * 2,
			pill.height + haloPad * 2,
			isPaper ? pill.radius + haloPad : 999,
		);
		ctx.strokeStyle = accentColor;
		ctx.lineWidth = 1.4;
		ctx.globalAlpha =
			displayAlpha * haloAmount * (active ? 0.34 : 0.28 + hoverAmount * 0.12);
		ctx.stroke();
		ctx.restore();
	}

	// Pill surface
	drawRoundedRect(ctx, rx, ry, pill.width, pill.height, pill.radius);
	if (node.kind === "ghost") {
		const isCitingGhost =
			node.direction === "citing" || node.direction === "both";
		ctx.fillStyle = isCitingGhost
			? palette.pillGhostCitingFill
			: palette.pillGhostFill;
		ctx.fill();
		ctx.strokeStyle =
			active || activeEmphasis > 0.35
				? isCitingGhost
					? palette.ghostCitingStroke
					: accentColor
				: isCitingGhost
					? palette.ghostCitingStroke
					: (accentOverride ?? palette.ghostStroke);
		ctx.lineWidth = active || activeEmphasis > 0.35 ? 1.35 : 1.1;
		ctx.setLineDash([3, 2.5]);
		ctx.stroke();
		ctx.setLineDash([]);
	} else {
		const useSolidFill = node.kind === "paper" ? solidPaperFill : active;
		ctx.fillStyle = useSolidFill ? accentColor : palette.card;
		ctx.shadowColor = palette.pillShadow;
		ctx.shadowBlur = active || hoverAmount > 0.3 ? 10 : 4;
		ctx.shadowOffsetY = 1.5;
		ctx.fill();
		ctx.shadowColor = "transparent";
		ctx.shadowBlur = 0;
		ctx.shadowOffsetY = 0;
		ctx.strokeStyle =
			useSolidFill ||
			active ||
			hoverAmount > 0.3 ||
			(codeTracking && node.kind === "paper")
				? accentColor
				: palette.border;
		ctx.lineWidth =
			active || hoverAmount > 0.3
				? 1.5
				: codeTracking && node.kind === "paper" && !hasCode
					? 1.25
					: 1;
		ctx.stroke();
	}

	// Left micro-indicator
	const ix = rx + pill.padX + 3.5;
	const filledActive =
		(node.kind === "paper" ? solidPaperFill : active) && node.kind !== "ghost";
	if (node.kind === "paper") {
		drawPaperMicroIcon(ctx, ix, y, 7.2, filledActive ? "#ffffff" : accentColor);
	} else if (node.kind === "ghost") {
		drawPlusMicroIcon(
			ctx,
			ix,
			y,
			7.2,
			active || activeEmphasis > 0.35
				? accentColor
				: (accentOverride ?? palette.ghostStroke),
		);
	} else {
		ctx.beginPath();
		ctx.arc(ix, y, 3.1, 0, Math.PI * 2);
		ctx.fillStyle = filledActive
			? "#ffffff"
			: node.kind === "paper_note"
				? palette.paper
				: palette.note;
		ctx.fill();
	}

	// Label + monospace year suffix (ghost pills stay translucent when active,
	// so only filled non-ghost pills switch to white-on-accent text)
	const labelWeight = active || hoverAmount > 0.4 || filledActive ? 600 : 500;
	ctx.textBaseline = "middle";
	ctx.textAlign = "left";
	ctx.font = `${labelWeight} 10.5px ${palette.fontSans}`;
	ctx.fillStyle = filledActive
		? "#ffffff"
		: node.kind === "ghost"
			? active
				? palette.fg
				: palette.mutedFg
			: palette.fg;
	ctx.fillText(pill.label, rx + pill.padX + pill.iconWidth, y + 0.3);

	if (pill.yearSuffix) {
		ctx.font = `500 9.5px ${palette.fontMono}`;
		ctx.fillStyle = filledActive ? "rgba(255,255,255,0.82)" : palette.mutedFg;
		ctx.fillText(
			pill.yearSuffix,
			rx + pill.padX + pill.iconWidth + pill.labelWidth + pill.yearGap,
			y + 0.4,
		);
	}

	// Top-right amber dot when paper has folded notes
	if (node.kind === "paper" && node.paperNotesCount > 0 && !expandedNotes) {
		ctx.beginPath();
		ctx.arc(rx + pill.width - 2, ry + 2, 2.8, 0, Math.PI * 2);
		ctx.fillStyle = palette.bridge;
		ctx.fill();
		ctx.strokeStyle = palette.sidebar;
		ctx.lineWidth = 1.2;
		ctx.stroke();
	}

	ctx.restore();
}

function getEdgeCurve(
	a: Point2D,
	b: Point2D,
	edge: GraphEdge,
	layout: GraphLayoutMode,
): { cx: number; cy: number } {
	const dx = b.x - a.x;
	const dy = b.y - a.y;
	let bend =
		edge.kind === "citation" ? 0.16 : edge.kind === "bridge" ? -0.12 : 0.08;
	if (layout === "lineage" && edge.kind === "citation") {
		bend = Math.abs(dx) < 18 ? 0.24 : 0.14;
	}
	return {
		cx: (a.x + b.x) / 2 - dy * bend,
		cy: (a.y + b.y) / 2 + dx * bend,
	};
}

export const GraphCanvas = forwardRef<GraphCanvasHandle, GraphCanvasProps>(
	function GraphCanvas(props, ref) {
		const {
			graph,
			scope,
			layout,
			lineageOrder = "asc",
			nodeMonths,
			partition,
			nodeHasCode,
			sizeBy,
			nodeStyle,
			expandPaperNotes,
			focusNodeId,
			selectedNodeId,
			inspectorHeight,
			visible,
			lineageNoteTrackLabel,
			fitTrigger,
			onSelectNode,
			onDoubleClickNode,
			onHoverChange,
			onCanvasInteract,
			onViewportResize,
		} = props;

		const containerRef = useRef<HTMLDivElement>(null);
		const canvasRef = useRef<HTMLCanvasElement>(null);

		// Mutable engine refs kept outside React state for 60fps Canvas rendering
		const simNodesRef = useRef<Map<string, SimNodeState>>(new Map());
		const visualStateRef = useRef<GraphVisualState>(createGraphVisualState());
		const nodeShapesRef = useRef<Map<string, NodeScreenShape>>(new Map());
		const textWidthCacheRef = useRef<Map<string, number>>(new Map());
		const watermarkCacheRef = useRef<Map<string, WatermarkSprite>>(new Map());
		const lineageRef = useRef<LineageLayoutResult>({
			targets: new Map(),
			yearBands: [],
			bandCounts: [],
			columns: [],
			noteTrackX: 110,
			spineX: -55,
			hasNotes: false,
			hasPapers: false,
		});
		const cameraRef = useRef<CameraState>({
			x: 0,
			y: 0,
			zoom: 1,
			targetX: 0,
			targetY: 0,
			targetZoom: 1,
		});
		const viewportRef = useRef({ width: 420, height: 520, dpr: 1 });
		const paletteRef = useRef<GraphCanvasPalette | null>(null);
		const hoveredNodeIdRef = useRef<string | null>(null);
		const hoveredEdgeRef = useRef<GraphEdge | null>(null);
		const draggingNodeIdRef = useRef<string | null>(null);
		const grabOffsetRef = useRef<Point2D>({ x: 0, y: 0 });
		const panningRef = useRef(false);
		const lastPanPointRef = useRef<Point2D | null>(null);
		const pointerDownPosRef = useRef<Point2D | null>(null);
		const pointerMovedRef = useRef(false);
		const rafIdRef = useRef<number | null>(null);
		const lastTickTimeRef = useRef<number | null>(null);
		const awakeFramesRef = useRef(0);
		const hasInitialFitRef = useRef(false);

		// Latest props ref so rAF loop & listeners never capture stale closures
		const latestRef = useRef(props);
		latestRef.current = props;

		const worldToScreen = useCallback((wx: number, wy: number): Point2D => {
			const cam = cameraRef.current;
			const vp = viewportRef.current;
			return {
				x: vp.width / 2 + (wx - cam.x) * cam.zoom,
				y: vp.height / 2 + (wy - cam.y) * cam.zoom,
			};
		}, []);

		const screenToWorld = useCallback((sx: number, sy: number): Point2D => {
			const cam = cameraRef.current;
			const vp = viewportRef.current;
			return {
				x: (sx - vp.width / 2) / cam.zoom + cam.x,
				y: (sy - vp.height / 2) / cam.zoom + cam.y,
			};
		}, []);

		const drawFrame = useCallback(() => {
			const canvas = canvasRef.current;
			if (!canvas) return;
			const ctx = canvas.getContext("2d");
			if (!ctx) return;

			const palette =
				paletteRef.current ?? resolveGraphCanvasPalette(containerRef.current);
			paletteRef.current = palette;

			const {
				graph: activeGraph,
				layout: layoutMode,
				sizeBy: nodeSizeBy,
				nodeStyle: activeNodeStyle,
				expandPaperNotes: expandedNotes,
				focusNodeId: focusId,
				selectedNodeId: selectedId,
				lineageNoteTrackLabel: trackLabel,
				partition: activePartition,
				nodeHasCode: codeSet,
			} = latestRef.current;

			const codeTracking = Boolean(codeSet && codeSet.size > 0);
			const lineage = lineageRef.current;
			const hasPartitions =
				layoutMode === "lineage" && lineage.columns.length > 0;
			const columnTones = new Map<string, { tone: string; ink: string }>();
			const nodeAccentMap = new Map<string, string>();
			if (hasPartitions) {
				let colorIdx = 0;
				for (const col of lineage.columns) {
					if (col.isUnassigned) {
						columnTones.set(col.id, {
							tone: palette.mutedFg,
							ink: palette.mutedFg,
						});
					} else {
						const entry = palette.partitions[
							colorIdx % palette.partitions.length
						] ?? {
							tone: palette.paper,
							ink: palette.mutedFg,
						};
						columnTones.set(col.id, entry);
						colorIdx += 1;
					}
				}
				if (activePartition) {
					for (const [nid, colId] of activePartition.nodeColumn) {
						const entry = columnTones.get(colId);
						if (entry) nodeAccentMap.set(nid, entry.tone);
					}
				}
			}

			const path = latestRef.current.path;
			const { width: canvasW, height: canvasH, dpr } = viewportRef.current;
			const cam = cameraRef.current;
			const simNodes = simNodesRef.current;
			const visualState = visualStateRef.current;
			const nodeShapes = nodeShapesRef.current;
			const textCache = textWidthCacheRef.current;
			const measureTextWidth = (font: string, value: string): number => {
				const key = `${font}\0${value}`;
				const cached = textCache.get(key);
				if (cached !== undefined) return cached;
				ctx.font = font;
				const width = ctx.measureText(value).width;
				if (textCache.size > 4000) textCache.clear();
				textCache.set(key, width);
				return width;
			};

			ctx.save();
			ctx.scale(dpr, dpr);
			ctx.clearRect(0, 0, canvasW, canvasH);

			const { nodes, edges, nodeMap, degreeMap } = activeGraph;
			const hoveredNodeId = hoveredNodeIdRef.current;
			const highlightNodeId = hoveredNodeId ?? selectedId;
			const highlightedColumns = new Set<string>();
			if (hasPartitions && highlightNodeId && activePartition) {
				const primary = activePartition.nodeColumn.get(highlightNodeId);
				if (primary) highlightedColumns.add(primary);
				for (const sec of activePartition.secondaryColumns?.get(
					highlightNodeId,
				) ?? []) {
					highlightedColumns.add(sec);
				}
			}
			const yearSpan =
				activeNodeStyle === "year-bubble" ? computeYearSpan(nodes) : null;

			// Precompute exact screen-space shapes for all visible nodes once per frame
			// so edges (arrowheads), node painting, and hit testing stay 1:1 aligned.
			nodeShapes.clear();
			for (const node of nodes) {
				const nv = visualState.nodes.get(node.id);
				const hoverAmount = nv?.hoverAmount ?? 0;
				const isFocus = node.id === focusId;
				const isSelected = node.id === selectedId;
				const active = isFocus || isSelected;
				const deg = degreeMap.get(node.id) ?? 1;
				const labelWeight = active || hoverAmount > 0.4 ? 600 : 500;
				const shape = resolveNodeScreenShape(node, {
					nodeStyle: activeNodeStyle,
					degree: deg,
					sizeBy: nodeSizeBy,
					zoom: cam.zoom,
					hoverAmount,
					isSelected,
					measureText: (text, role) =>
						measureTextWidth(
							role === "year"
								? `500 9.5px ${palette.fontMono}`
								: `${labelWeight} 10.5px ${palette.fontSans}`,
							text,
						),
				});
				nodeShapes.set(node.id, shape);
			}

			// ---- Lineage Background Guides (Partition Lanes + Year Bands + Note Semantic Track) ----
			if (
				layoutMode === "lineage" &&
				lineage.hasPapers &&
				lineage.yearBands.length > 0
			) {
				ctx.save();
				const noteTrackLeft = lineage.hasNotes
					? worldToScreen(lineage.noteTrackX - 54, 0).x
					: canvasW;

				// 0. Partition swimlane columns (low-chroma theme-harmonized washes)
				if (hasPartitions) {
					const laneTop = 48;
					const laneBottom = Math.max(laneTop + 40, canvasH - 46);
					const laneH = laneBottom - laneTop;
					const laneMinLeft = 78;
					for (const col of lineage.columns) {
						const entry = columnTones.get(col.id);
						if (!entry) continue;
						const colLeft = worldToScreen(col.x - col.width / 2, 0).x;
						const colRight = worldToScreen(col.x + col.width / 2, 0).x;
						if (colRight < laneMinLeft || colLeft > canvasW - 6) continue;
						const drawLeft = Math.max(laneMinLeft, colLeft);
						const drawRight = Math.min(
							lineage.hasNotes
								? Math.max(laneMinLeft, noteTrackLeft - 10)
								: canvasW - 10,
							colRight,
						);
						if (drawRight <= drawLeft + 10) continue;
						const colActive = highlightedColumns.has(col.id);
						drawRoundedRect(
							ctx,
							drawLeft,
							laneTop,
							drawRight - drawLeft,
							laneH,
							12,
						);
						ctx.fillStyle = entry.tone;
						ctx.globalAlpha = colActive
							? palette.isDark
								? 0.1
								: 0.075
							: palette.isDark
								? 0.052
								: 0.04;
						ctx.fill();
						ctx.strokeStyle = entry.tone;
						ctx.globalAlpha = colActive
							? palette.isDark
								? 0.45
								: 0.36
							: palette.isDark
								? 0.2
								: 0.17;
						ctx.lineWidth = colActive ? 1.15 : 1;
						ctx.setLineDash(col.isUnassigned ? [4, 4] : [3, 3]);
						ctx.stroke();
						ctx.setLineDash([]);
						ctx.globalAlpha = 1;
					}
				}

				if (lineage.hasNotes) {
					const trackRight = Math.min(
						canvasW - 10,
						worldToScreen(lineage.noteTrackX + 74, 0).x,
					);
					if (trackRight > noteTrackLeft + 34) {
						ctx.fillStyle = palette.trackBg;
						drawRoundedRect(
							ctx,
							noteTrackLeft,
							54,
							trackRight - noteTrackLeft,
							Math.max(40, canvasH - 102),
							12,
						);
						ctx.fill();
						ctx.strokeStyle = palette.trackBorder;
						ctx.lineWidth = 1;
						ctx.setLineDash([3, 3]);
						ctx.stroke();
						ctx.setLineDash([]);

						ctx.fillStyle = palette.note;
						ctx.globalAlpha = 0.72;
						ctx.font = `600 10px ${palette.fontSans}`;
						ctx.textAlign = "center";
						ctx.textBaseline = "middle";
						ctx.fillText(trackLabel, (noteTrackLeft + trackRight) / 2, 68);
						ctx.globalAlpha = 1;
					}
				}

				const sections: Array<{
					year: number | null;
					label: string;
					firstSy: number;
					lastSy: number;
					bandCount: number;
				}> = [];
				const visibleBands: Array<{
					band: (typeof lineage.yearBands)[number];
					count: number;
					sy: number;
				}> = [];

				lineage.yearBands.forEach((band, bandIdx) => {
					const sy = worldToScreen(0, band.y).y;
					const lastSection = sections[sections.length - 1];
					if (band.isYearStart !== false || !lastSection) {
						sections.push({
							year: band.year,
							label: band.year !== null ? String(band.year) : "—",
							firstSy: sy,
							lastSy: sy,
							bandCount: 1,
						});
					} else {
						lastSection.lastSy = sy;
						lastSection.bandCount += 1;
					}
					if (sy >= 50 && sy <= canvasH - 44) {
						visibleBands.push({
							band,
							count: lineage.bandCounts[bandIdx] ?? 0,
							sy,
						});
					}
				});

				// 1. Whisper-subtle gradient horizontal dividers in open gaps between years
				const divLeft = 18;
				const divRight = lineage.hasNotes
					? Math.max(120, noteTrackLeft - 14)
					: canvasW - 20;
				if (divRight > divLeft + 24) {
					ctx.lineWidth = 1;
					ctx.setLineDash([]);
					ctx.globalAlpha = 1;
					for (let i = 1; i < sections.length; i++) {
						const prev = sections[i - 1];
						const curr = sections[i];
						if (!prev || !curr) continue;
						const divY = (prev.lastSy + curr.firstSy) / 2;
						if (divY < 50 || divY > canvasH - 40) continue;
						const grad = ctx.createLinearGradient(
							divLeft,
							divY,
							divRight,
							divY,
						);
						grad.addColorStop(0, "transparent");
						grad.addColorStop(0.08, palette.yearLine);
						grad.addColorStop(0.92, palette.yearLine);
						grad.addColorStop(1, "transparent");
						ctx.beginPath();
						ctx.moveTo(divLeft, divY);
						ctx.lineTo(divRight, divY);
						ctx.strokeStyle = grad;
						ctx.stroke();
					}
				}

				// 2. Right-side editorial hollow-stroke year watermarks (hidden when partitioned; left rail carries time & density)
				if (!hasPartitions) {
					const watermarkX =
						lineage.hasNotes && noteTrackLeft > 160
							? Math.min(canvasW - 24, noteTrackLeft - 18)
							: canvasW - 24;
					const baseWatermarkSize = Math.max(38, Math.min(76, canvasW * 0.068));
					const bottomLimit = canvasW >= 520 ? canvasH - 108 : canvasH - 52;

					for (let i = 0; i < sections.length; i++) {
						const section = sections[i];
						if (!section) continue;
						const nextSection = sections[i + 1];
						const nextSy = nextSection
							? nextSection.firstSy
							: section.lastSy + 120 * cam.zoom;
						const sectionSpan = Math.max(38, nextSy - section.firstSy);
						const fontSize = Math.round(
							Math.max(28, Math.min(baseWatermarkSize, sectionSpan * 0.68)),
						);

						let baseline: CanvasTextBaseline;
						let watermarkY: number;
						if (section.bandCount > 1) {
							baseline = "top";
							const naturalY = section.firstSy - fontSize * 0.14;
							const maxStickyY = section.lastSy + 18 * cam.zoom - fontSize;
							watermarkY =
								naturalY < 56 && maxStickyY > 56
									? 56
									: naturalY < 56
										? maxStickyY
										: naturalY;
						} else {
							baseline = "middle";
							watermarkY = section.firstSy;
						}

						const topEdge =
							baseline === "top" ? watermarkY : watermarkY - fontSize / 2;
						const bottomEdge =
							baseline === "top"
								? watermarkY + fontSize
								: watermarkY + fontSize / 2;
						if (bottomEdge < 42 || topEdge > bottomLimit + 14) continue;

						const topFade = Math.max(0, Math.min(1, (topEdge - 34) / 26));
						const bottomFade = Math.max(
							0,
							Math.min(1, (bottomLimit + 12 - bottomEdge) / 36),
						);
						const alpha = Math.min(topFade, bottomFade);
						if (alpha <= 0.02) continue;

						const outerStrokeW = fontSize >= 54 ? 1.25 : 1.0;
						const sprite = getHollowWatermarkSprite(
							watermarkCacheRef.current,
							section.label,
							fontSize,
							palette.fontSans,
							palette.yearWatermarkStroke,
							outerStrokeW,
							dpr,
						);
						if (sprite) {
							const drawX = watermarkX - (sprite.cssW - sprite.pad);
							const drawY =
								baseline === "top"
									? watermarkY + fontSize / 2 - sprite.cssH / 2
									: watermarkY - sprite.cssH / 2;
							ctx.globalAlpha = palette.yearWatermarkAlpha * alpha;
							ctx.drawImage(
								sprite.canvas,
								drawX,
								drawY,
								sprite.cssW,
								sprite.cssH,
							);
							ctx.globalAlpha = 1;
						}
					}
				}

				// 3. Minimalist, unified left timeline rail with month-only ticks + density bars
				if (visibleBands.length > 0) {
					const railX = 16;
					const maxBandCount = Math.max(1, ...lineage.bandCounts);
					const firstVisible = visibleBands[0];
					const lastVisible = visibleBands[visibleBands.length - 1];
					if (visibleBands.length > 1 && firstVisible && lastVisible) {
						ctx.beginPath();
						ctx.moveTo(railX, firstVisible.sy);
						ctx.lineTo(railX, lastVisible.sy);
						ctx.strokeStyle = palette.yearLine;
						ctx.lineWidth = 1;
						ctx.setLineDash([]);
						ctx.globalAlpha = 1;
						ctx.stroke();
					}

					ctx.font = `500 10px ${palette.fontMono}`;
					ctx.textAlign = "left";
					ctx.textBaseline = "middle";

					for (let vIdx = 0; vIdx < visibleBands.length; vIdx++) {
						const item = visibleBands[vIdx];
						if (!item) continue;
						const { band, count, sy } = item;
						const isMajor = band.isYearStart !== false;
						if (isMajor) {
							ctx.beginPath();
							ctx.arc(railX, sy, 2.2, 0, Math.PI * 2);
							ctx.fillStyle = palette.yearText;
							ctx.globalAlpha = 0.85;
							ctx.fill();
						} else {
							ctx.beginPath();
							ctx.moveTo(railX, sy);
							ctx.lineTo(railX + 5, sy);
							ctx.strokeStyle = palette.yearLine;
							ctx.lineWidth = 1;
							ctx.globalAlpha = 1;
							ctx.stroke();
						}

						const showYear = hasPartitions && (isMajor || vIdx === 0);
						const labelText = showYear
							? band.year != null
								? band.month != null
									? `${band.year}.${String(band.month).padStart(2, "0")}`
									: String(band.year)
								: "—"
							: band.month != null
								? MONTH_ABBR[band.month - 1]
								: hasPartitions && band.year != null
									? String(band.year)
									: null;
						if (labelText) {
							ctx.font = `${showYear ? 600 : 500} 10px ${palette.fontMono}`;
							ctx.fillStyle = showYear ? palette.fg : palette.yearText;
							ctx.globalAlpha = showYear ? 0.68 : isMajor ? 0.85 : 0.72;
							ctx.fillText(labelText, railX + 8, sy - (hasPartitions ? 3 : 0));
							ctx.font = `500 10px ${palette.fontMono}`;
						}

						if (hasPartitions && count > 0) {
							const barMaxW = 26;
							const barW = Math.max(
								4,
								Math.round((count / maxBandCount) * barMaxW),
							);
							const barY = sy + 6;
							ctx.fillStyle = palette.paper;
							ctx.globalAlpha = palette.isDark ? 0.45 : 0.34;
							drawRoundedRect(ctx, railX + 8, barY, barW, 4, 2);
							ctx.fill();
							ctx.font = `500 8.5px ${palette.fontMono}`;
							ctx.fillStyle = palette.yearText;
							ctx.globalAlpha = 0.78;
							ctx.fillText(String(count), railX + 8 + barW + 4, barY + 2.2);
							ctx.font = `500 10px ${palette.fontMono}`;
						}
					}
					ctx.globalAlpha = 1;
					ctx.setLineDash([]);
				}

				ctx.restore();
			}

			// ---- Draw Edges ----
			const densityFactor =
				edges.length <= 30 ? 1 : Math.max(0.28, 30 / edges.length);
			const isDenseGraph = edges.length > 60;
			for (let i = 0; i < edges.length; i++) {
				const edge = edges[i];
				if (!edge) continue;
				const sa = simNodes.get(edge.source);
				const sb = simNodes.get(edge.target);
				if (!sa || !sb) continue;

				const ev = visualState.edges.get(edgeVisualKey(edge));
				const step = path?.indexOf(edge.source) ?? -1;
				const traced =
					step >= 0 &&
					(path?.[step - 1] === edge.target ||
						path?.[step + 1] === edge.target);
				const edgeAlpha = traced
					? 1
					: (ev?.edgeAlpha ??
						(edge.kind === "citation"
							? EDGE_CITATION_ALPHA
							: EDGE_DEFAULT_ALPHA) * densityFactor);
				const edgeHighlight = traced ? 1 : (ev?.edgeHighlight ?? 0);
				if (edgeAlpha <= 0.004) continue;

				const a = worldToScreen(sa.x, sa.y);
				const b = worldToScreen(sb.x, sb.y);
				const { cx, cy } = getEdgeCurve(a, b, edge, layoutMode);

				let strokeColor: string;
				if (edge.kind === "citation" || edge.kind === "paper_note_link") {
					strokeColor = palette.paper;
				} else if (edge.kind === "bridge") {
					strokeColor = palette.bridge;
				} else {
					strokeColor = palette.note;
				}

				const targetNode = nodeMap.get(edge.target);
				const baseLineWidth = isDenseGraph
					? 0.9
					: edge.kind === "paper_note_link"
						? 1.15
						: 1.25;

				ctx.save();
				ctx.globalAlpha =
					edge.kind === "similarity" && !traced
						? Math.min(0.56, Math.max(0.18, edgeAlpha))
						: edgeAlpha;
				ctx.strokeStyle =
					edge.kind === "similarity"
						? traced
							? palette.fg
							: palette.mutedFg
						: strokeColor;
				ctx.lineWidth = baseLineWidth + (1.95 - baseLineWidth) * edgeHighlight;

				const sourceNode = nodeMap.get(edge.source);
				if (
					edge.kind === "paper_note_link" ||
					sourceNode?.kind === "ghost" ||
					targetNode?.kind === "ghost"
				) {
					ctx.setLineDash([3.5, 3]);
				}

				ctx.beginPath();
				ctx.moveTo(a.x, a.y);
				ctx.quadraticCurveTo(cx, cy, b.x, b.y);
				ctx.stroke();
				ctx.setLineDash([]);

				// Directed arrowhead for citations — stops cleanly outside target shape (circle / diamond / pill)
				if (
					edge.kind === "citation" &&
					targetNode &&
					(!isDenseGraph || cam.zoom >= 0.9 || edgeHighlight > 0.25)
				) {
					const targetShape = nodeShapes.get(targetNode.id);
					if (targetShape) {
						const arrow = solveEdgeArrowEndpoint(
							a,
							{ x: cx, y: cy },
							b,
							targetShape,
							3.5,
						);
						if (arrow) {
							const headLen = 5.5 + 1.4 * edgeHighlight;
							ctx.fillStyle = strokeColor;
							ctx.beginPath();
							ctx.moveTo(arrow.x, arrow.y);
							ctx.lineTo(
								arrow.x - headLen * Math.cos(arrow.angle - 0.44),
								arrow.y - headLen * Math.sin(arrow.angle - 0.44),
							);
							ctx.lineTo(
								arrow.x - headLen * Math.cos(arrow.angle + 0.44),
								arrow.y - headLen * Math.sin(arrow.angle + 0.44),
							);
							ctx.closePath();
							ctx.fill();
						}
					}
				}

				// Midpoint accent dot for highlighted note <-> paper bridge
				if (edge.kind === "bridge" && edgeHighlight > 0.02) {
					const mx = 0.25 * a.x + 0.5 * cx + 0.25 * b.x;
					const my = 0.25 * a.y + 0.5 * cy + 0.25 * b.y;
					ctx.globalAlpha = edgeAlpha * edgeHighlight;
					ctx.fillStyle = palette.bridge;
					ctx.beginPath();
					ctx.arc(mx, my, 1.4 + 1.2 * edgeHighlight, 0, Math.PI * 2);
					ctx.fill();
				}

				ctx.restore();
			}

			// ---- Draw Nodes in 2 linear passes (resting first, priority nodes on top) ----
			const paintNode = (node: GraphNode) => {
				const sim = simNodes.get(node.id);
				if (!sim) return;
				const shape = nodeShapes.get(node.id);
				if (!shape) return;

				const nv = visualState.nodes.get(node.id);
				const onPath = path?.includes(node.id) ?? false;
				const displayAlpha = onPath
					? 1
					: Math.max(path ? 0.55 : 0, nv?.displayAlpha ?? 1);
				const hoverAmount = nv?.hoverAmount ?? 0;
				const haloAmount = nv?.haloAmount ?? 0;
				const labelAlpha = onPath ? 1 : (nv?.labelAlpha ?? 1);
				const isFocus = node.id === focusId;
				const isSelected = node.id === selectedId;
				const active = isFocus || isSelected || onPath;
				if (displayAlpha <= 0.004) return;

				const p = worldToScreen(sim.x, sim.y);
				const activeEmphasis = Math.max(hoverAmount, isSelected ? 1 : 0);
				const emphasized = active || hoverAmount > 0.45;
				const dimmedText = displayAlpha < 0.5;

				ctx.save();
				ctx.globalAlpha = displayAlpha;

				if (shape.kind === "pill") {
					renderCompactPillNode(
						ctx,
						node,
						p.x,
						p.y,
						shape.pill,
						shape.scale,
						{
							isFocus,
							isSelected,
							hoverAmount,
							haloAmount,
							displayAlpha,
							expandedNotes,
							accentOverride: nodeAccentMap.get(node.id),
							hasCode: codeSet?.has(node.id) ?? false,
							codeTracking,
						},
						palette,
					);
					ctx.restore();
					return;
				}

				const { label, yearSuffix } = nodeLabelParts(node, activeNodeStyle);

				if (yearSpan) {
					if (node.kind === "paper" && shape.kind === "circle") {
						const r = shape.coreRadius;
						const ringR = shape.outerRadius;
						const fillCol =
							nodeAccentMap.get(node.id) ??
							computeYearBubbleColor(
								node.year,
								yearSpan,
								palette.isDark,
								palette.yearScale,
							);
						const isHollow = codeTracking && !(codeSet?.has(node.id) ?? false);

						// Subtle concentric outer ring (dual-ring + year-bubble blend)
						ctx.beginPath();
						ctx.arc(p.x, p.y, ringR, 0, Math.PI * 2);
						if (active || haloAmount > 0.02 || hoverAmount > 0.02) {
							ctx.fillStyle = fillCol;
							ctx.globalAlpha =
								displayAlpha *
								Math.max(
									active ? 0.14 : 0,
									haloAmount * 0.12,
									hoverAmount * 0.14,
								);
							ctx.fill();
						}
						ctx.strokeStyle = isFocus
							? palette.origin
							: onPath
								? palette.fg
								: fillCol;
						ctx.globalAlpha =
							displayAlpha *
							Math.max(
								0.36,
								active ? 0.92 : 0,
								haloAmount * 0.65,
								hoverAmount * 0.72,
							);
						ctx.lineWidth = active || hoverAmount > 0.4 ? 1.55 : 1.05;
						ctx.stroke();
						ctx.globalAlpha = displayAlpha;

						// Soft top-left scholarly radial highlight
						const grad = ctx.createRadialGradient(
							p.x - r * 0.3,
							p.y - r * 0.3,
							r * 0.1,
							p.x,
							p.y,
							r,
						);
						grad.addColorStop(
							0,
							palette.isDark
								? "rgba(255,255,255,0.22)"
								: "rgba(255,255,255,0.45)",
						);
						grad.addColorStop(1, "rgba(0,0,0,0)");

						ctx.beginPath();
						ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
						if (isHollow) {
							ctx.fillStyle = palette.card;
							ctx.fill();
							ctx.strokeStyle = fillCol;
							ctx.lineWidth = active ? 2.4 : 2.0;
							ctx.stroke();
						} else {
							ctx.fillStyle = fillCol;
							ctx.fill();
							ctx.fillStyle = grad;
							ctx.fill();
							ctx.strokeStyle = palette.card;
							ctx.lineWidth = active ? 1.9 : 1.35;
							ctx.stroke();
						}

						if (node.paperNotesCount > 0 && !expandedNotes) {
							ctx.beginPath();
							ctx.arc(
								p.x + ringR * 0.72,
								p.y - ringR * 0.72,
								2.5,
								0,
								Math.PI * 2,
							);
							ctx.fillStyle = palette.bridge;
							ctx.fill();
							ctx.strokeStyle = palette.sidebar;
							ctx.lineWidth = 1.1;
							ctx.stroke();
						}

						drawLabelPill(
							ctx,
							p.x,
							p.y + ringR + 9.5,
							label,
							yearSuffix,
							palette,
							emphasized,
							labelAlpha,
							dimmedText,
							measureTextWidth,
						);
					} else if (node.kind === "ghost" && shape.kind === "circle") {
						const r = shape.radius;
						const isCitingGhost =
							node.direction === "citing" || node.direction === "both";
						if (haloAmount > 0.02) {
							ctx.beginPath();
							ctx.arc(p.x, p.y, r + 3.6, 0, Math.PI * 2);
							ctx.strokeStyle = isCitingGhost
								? palette.ghostCitingStroke
								: palette.brand;
							ctx.globalAlpha = displayAlpha * haloAmount * 0.34;
							ctx.lineWidth = 1.4;
							ctx.stroke();
							ctx.globalAlpha = displayAlpha;
						}

						ctx.beginPath();
						ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
						ctx.fillStyle = isCitingGhost
							? palette.yearBubbleGhostCitingFill
							: palette.yearBubbleGhostFill;
						ctx.fill();
						ctx.strokeStyle =
							active || activeEmphasis > 0.35
								? isCitingGhost
									? palette.ghostCitingStroke
									: palette.brand
								: isCitingGhost
									? palette.ghostCitingStroke
									: palette.ghostStroke;
						ctx.lineWidth = 1.25 + (active ? 0.3 : 0);
						ctx.setLineDash([3, 2.5]);
						ctx.stroke();
						ctx.setLineDash([]);

						drawLabelPill(
							ctx,
							p.x,
							p.y + r + 10.5,
							label,
							yearSuffix,
							palette,
							active || hoverAmount > 0.5,
							labelAlpha * 0.78,
							dimmedText,
							measureTextWidth,
						);
					} else {
						// Note: warm soft diamond; Paper Sub-note: smaller paper-tinted diamond
						const r = shape.radius;
						const isSubnote = node.kind === "paper_note";
						if (active || haloAmount > 0.02 || hoverAmount > 0.02) {
							drawDiamondPath(ctx, p.x, p.y, r + 3.6);
							ctx.strokeStyle = isSubnote
								? palette.paper
								: palette.yearBubbleNote;
							ctx.globalAlpha =
								displayAlpha *
								Math.max(
									active ? 0.45 : 0,
									haloAmount * 0.4,
									hoverAmount * 0.42,
								);
							ctx.lineWidth = 1.5;
							ctx.stroke();
							ctx.globalAlpha = displayAlpha;
						}

						drawDiamondPath(ctx, p.x, p.y, r);
						ctx.fillStyle = isSubnote
							? palette.paperSoft
							: palette.yearBubbleNote;
						ctx.fill();
						ctx.strokeStyle = isSubnote ? palette.paper : palette.card;
						ctx.lineWidth = active ? 1.85 : 1.4;
						ctx.stroke();

						drawLabelPill(
							ctx,
							p.x,
							p.y + r + 10,
							label,
							null,
							palette,
							emphasized,
							labelAlpha,
							dimmedText,
							measureTextWidth,
						);
					}
				}

				ctx.restore();
			};

			const priorityNodes: GraphNode[] = [];
			for (let i = 0; i < nodes.length; i++) {
				const node = nodes[i];
				if (!node) continue;
				const nv = visualState.nodes.get(node.id);
				const isPriority =
					node.id === hoveredNodeId ||
					node.id === selectedId ||
					node.id === focusId ||
					(path?.includes(node.id) ?? false) ||
					(nv !== undefined && (nv.hoverAmount > 0.01 || nv.haloAmount > 0.01));
				if (isPriority) {
					priorityNodes.push(node);
				} else {
					paintNode(node);
				}
			}
			if (priorityNodes.length > 1) {
				const score = (n: GraphNode) => {
					const nv = visualState.nodes.get(n.id);
					return (
						(n.id === hoveredNodeId ? 4 : 0) +
						(nv ? nv.hoverAmount * 3.5 : 0) +
						(n.id === selectedId ? 3 : 0) +
						(n.id === focusId ? 2 : 0) +
						(nv ? nv.haloAmount * 0.5 : 0)
					);
				};
				priorityNodes.sort((a, b) => score(a) - score(b));
			}
			for (let i = 0; i < priorityNodes.length; i++) {
				const node = priorityNodes[i];
				if (node) paintNode(node);
			}

			// ---- Sticky-top Partition Column Headers (quiet neutral typography, no dots) ----
			if (hasPartitions) {
				ctx.save();
				const clipLeft = 78;
				const clipRight = lineage.hasNotes
					? Math.max(
							clipLeft + 10,
							worldToScreen(lineage.noteTrackX - 54, 0).x - 10,
						)
					: canvasW - 10;
				ctx.beginPath();
				ctx.rect(clipLeft, 44, Math.max(0, clipRight - clipLeft), 42);
				ctx.clip();

				const headerY = 62;
				const headerH = 22;
				const headerFont = `600 11px ${palette.fontSans}`;
				const countFont = `500 10px ${palette.fontMono}`;
				const neutralHeaderBorder = palette.isDark
					? "rgba(255, 255, 255, 0.12)"
					: "rgba(15, 23, 42, 0.09)";

				for (const col of lineage.columns) {
					const entry = columnTones.get(col.id);
					if (!entry) continue;
					const colLeft = worldToScreen(col.x - col.width / 2, 0).x;
					const colRight = worldToScreen(col.x + col.width / 2, 0).x;
					const colScreenW = colRight - colLeft;
					if (colRight < clipLeft || colLeft > clipRight) continue;
					const centerX = (colLeft + colRight) / 2;

					const countText = String(col.count);
					const countW = measureTextWidth(countFont, countText);
					const padX = 10;
					const countGap = 7;
					const maxLabelW = Math.max(
						28,
						colScreenW - padX * 2 - countGap - countW - 8,
					);
					let displayLabel = col.label;
					while (
						displayLabel.length > 2 &&
						measureTextWidth(headerFont, displayLabel) > maxLabelW
					) {
						displayLabel = `${displayLabel.slice(0, -2)}…`;
					}
					const labelW = measureTextWidth(headerFont, displayLabel);
					const pillW = Math.min(
						Math.max(52, colScreenW - 8),
						Math.max(56, padX + labelW + countGap + countW + padX),
					);
					const pillX = centerX - pillW / 2;
					const pillY = headerY - headerH / 2;
					const colActive = highlightedColumns.has(col.id);

					drawRoundedRect(ctx, pillX, pillY, pillW, headerH, 7);
					ctx.fillStyle = palette.isDark
						? colActive
							? "rgba(38, 38, 46, 0.96)"
							: "rgba(24, 24, 29, 0.88)"
						: colActive
							? "rgba(255, 255, 255, 0.98)"
							: "rgba(255, 255, 255, 0.88)";
					ctx.shadowColor = palette.pillShadow;
					ctx.shadowBlur = colActive ? 6 : 2;
					ctx.shadowOffsetY = 1;
					ctx.fill();
					ctx.shadowColor = "transparent";
					ctx.shadowBlur = 0;
					ctx.shadowOffsetY = 0;
					ctx.strokeStyle = colActive ? entry.tone : neutralHeaderBorder;
					ctx.globalAlpha = colActive ? 0.65 : 1;
					ctx.lineWidth = 1;
					ctx.stroke();
					ctx.globalAlpha = 1;

					// Column title (plain, no leading dot, muted theme-derived ink)
					ctx.font = headerFont;
					ctx.textAlign = "left";
					ctx.textBaseline = "middle";
					ctx.fillStyle = colActive ? palette.fg : entry.ink;
					ctx.fillText(displayLabel, pillX + padX, headerY + 0.3);

					// Muted count
					ctx.font = countFont;
					ctx.textAlign = "right";
					ctx.fillStyle = palette.mutedFg;
					ctx.globalAlpha = colActive ? 0.9 : 0.7;
					ctx.fillText(countText, pillX + pillW - padX, headerY + 0.4);
					ctx.globalAlpha = 1;
				}

				ctx.restore();
			}

			ctx.restore();

			latestRef.current.onFrameRendered?.({
				graph: activeGraph,
				positions: simNodes,
				camera: cam,
				viewport: viewportRef.current,
				focusNodeId: focusId,
				selectedNodeId: selectedId,
				nodeStyle: activeNodeStyle,
				palette,
			});
		}, [worldToScreen]);

		const scheduleLoop = useCallback(() => {
			if (!latestRef.current.visible) return;
			if (rafIdRef.current !== null) return;

			const tick = (now: number) => {
				rafIdRef.current = null;
				if (!latestRef.current.visible) {
					lastTickTimeRef.current = null;
					return;
				}

				const prevTime = lastTickTimeRef.current;
				lastTickTimeRef.current = now;
				const dt =
					prevTime === null
						? 1 / 60
						: Math.min(0.05, Math.max(0.001, (now - prevTime) / 1000));

				const reducedMotion = prefersReducedMotion();
				const cam = cameraRef.current;

				let cameraDelta = 0;
				if (reducedMotion) {
					cam.x = cam.targetX;
					cam.y = cam.targetY;
					cam.zoom = cam.targetZoom;
				} else {
					const dx = cam.targetX - cam.x;
					const dy = cam.targetY - cam.y;
					const dz = cam.targetZoom - cam.zoom;
					const camFactor = 1 - Math.exp(-dt * 11);
					cam.x += dx * camFactor;
					cam.y += dy * camFactor;
					cam.zoom += dz * camFactor;
					cameraDelta = Math.abs(dx) + Math.abs(dy) + Math.abs(dz) * 100;
				}

				let motionEnergy = 0;
				const {
					graph: activeGraph,
					layout: layoutMode,
					scope: scopeMode,
					focusNodeId: focusId,
					selectedNodeId: selectedId,
				} = latestRef.current;

				if (layoutMode === "lineage") {
					motionEnergy = stepLineageSpring(
						simNodesRef.current,
						activeGraph,
						lineageRef.current.targets,
						draggingNodeIdRef.current,
						reducedMotion,
					);
				} else {
					motionEnergy = stepForceLayout(simNodesRef.current, activeGraph, {
						scope: scopeMode,
						focusNodeId: focusId,
						draggingNodeId: draggingNodeIdRef.current,
					});
				}

				const visualResult = stepGraphVisualState(
					visualStateRef.current,
					activeGraph,
					{
						hoveredNodeId:
							draggingNodeIdRef.current ?? hoveredNodeIdRef.current,
						hoveredEdge: draggingNodeIdRef.current
							? null
							: hoveredEdgeRef.current,
						selectedNodeId: selectedId,
						focusNodeId: focusId,
						zoom: cam.zoom,
						dt,
						immediate: reducedMotion,
					},
				);

				drawFrame();

				if (awakeFramesRef.current > 0) {
					awakeFramesRef.current -= 1;
				}

				const stillMoving =
					draggingNodeIdRef.current !== null ||
					panningRef.current ||
					cameraDelta > 0.25 ||
					motionEnergy > 0.08 ||
					visualResult.active ||
					awakeFramesRef.current > 0;

				if (stillMoving) {
					rafIdRef.current = requestAnimationFrame(tick);
				} else {
					lastTickTimeRef.current = null;
				}
			};

			rafIdRef.current = requestAnimationFrame(tick);
		}, [drawFrame]);

		const wake = useCallback(
			(frames = 24) => {
				awakeFramesRef.current = Math.max(awakeFramesRef.current, frames);
				scheduleLoop();
			},
			[scheduleLoop],
		);

		const fitView = useCallback(
			(immediate = false) => {
				const {
					graph: activeGraph,
					layout: layoutMode,
					inspectorHeight: inspH,
					nodeStyle: activeNodeStyle,
				} = latestRef.current;
				const positions = new Map<string, Point2D>();
				for (const node of activeGraph.nodes) {
					const pos =
						layoutMode === "lineage" && lineageRef.current.targets.has(node.id)
							? lineageRef.current.targets.get(node.id)
							: simNodesRef.current.get(node.id);
					if (pos) positions.set(node.id, pos);
				}
				const target = computeFitCamera(activeGraph, positions, {
					width: viewportRef.current.width,
					height: viewportRef.current.height,
					inspectorHeight: inspH,
					nodeStyle: activeNodeStyle,
					layout: layoutMode,
					hasPartitionHeaders:
						layoutMode === "lineage" && lineageRef.current.columns.length > 0,
				});
				const cam = cameraRef.current;
				cam.targetX = target.x;
				cam.targetY = target.y;
				cam.targetZoom = target.zoom;
				if (immediate || prefersReducedMotion()) {
					cam.x = target.x;
					cam.y = target.y;
					cam.zoom = target.zoom;
				}
				wake(36);
			},
			[wake],
		);

		useImperativeHandle(
			ref,
			() => ({
				zoomIn: () => {
					const cam = cameraRef.current;
					cam.targetZoom = Math.min(2.4, cam.targetZoom * 1.22);
					if (prefersReducedMotion()) cam.zoom = cam.targetZoom;
					wake(24);
				},
				zoomOut: () => {
					const cam = cameraRef.current;
					cam.targetZoom = Math.max(0.35, cam.targetZoom * 0.82);
					if (prefersReducedMotion()) cam.zoom = cam.targetZoom;
					wake(24);
				},
				fitView,
				centerOnWorld: (x: number, y: number, immediate = false) => {
					const cam = cameraRef.current;
					cam.targetX = x;
					cam.targetY = y;
					if (immediate || prefersReducedMotion()) {
						cam.x = x;
						cam.y = y;
					}
					wake(immediate ? 4 : 24);
				},
				requestRedraw: () => {
					wake(2);
				},
			}),
			[fitView, wake],
		);

		// Sync simNodes & lineage layout when graph/layout/focus changes
		useEffect(() => {
			syncSimNodes(simNodesRef.current, graph.nodes, focusNodeId);
			if (layout === "lineage") {
				lineageRef.current = computeLineageLayout(
					graph,
					focusNodeId,
					viewportRef.current.width,
					viewportRef.current.height,
					{ direction: lineageOrder, nodeStyle, nodeMonths, partition },
				);
			}
			// Pre-settle a few steps on initial load so the first visible frame is readable
			if (!hasInitialFitRef.current && graph.nodes.length > 0) {
				hasInitialFitRef.current = true;
				if (layout === "lineage") {
					stepLineageSpring(
						simNodesRef.current,
						graph,
						lineageRef.current.targets,
						null,
						true,
					);
				} else {
					const initialTicks = graph.nodes.length > 100 ? 18 : 36;
					for (let i = 0; i < initialTicks; i++) {
						stepForceLayout(simNodesRef.current, graph, {
							scope,
							focusNodeId,
							draggingNodeId: null,
						});
					}
				}
				fitView(true);
				// Prime visual state immediately on first load so the graph renders crisp right away
				stepGraphVisualState(visualStateRef.current, graph, {
					hoveredNodeId: hoveredNodeIdRef.current,
					hoveredEdge: hoveredEdgeRef.current,
					selectedNodeId: latestRef.current.selectedNodeId,
					focusNodeId,
					zoom: cameraRef.current.zoom,
					dt: 0,
					immediate: true,
				});
			} else {
				wake(48);
			}
		}, [
			graph,
			layout,
			lineageOrder,
			nodeMonths,
			partition,
			nodeStyle,
			scope,
			focusNodeId,
			fitView,
			wake,
		]);

		// Re-fit when explicit fitTrigger increments (scope/layout/focus change)
		const prevFitTriggerRef = useRef(fitTrigger);
		useEffect(() => {
			if (fitTrigger !== prevFitTriggerRef.current) {
				prevFitTriggerRef.current = fitTrigger;
				fitView(false);
			}
		}, [fitTrigger, fitView]);

		// Redraw when visual-only props change (selection, sizing, style, labels, visibility)
		const partitionSig = partition
			? partition.columns.map((c) => `${c.id}:${c.label}`).join(",")
			: "";
		const visualSignature = `${props.path?.join("|") ?? ""}|${selectedNodeId ?? ""}|${sizeBy}|${nodeStyle}|${expandPaperNotes}|${inspectorHeight}|${lineageOrder}|${lineageNoteTrackLabel}|${partitionSig}|${nodeHasCode?.size ?? 0}`;
		useEffect(() => {
			if (visible && visualSignature.length >= 0) {
				wake(6);
			} else if (rafIdRef.current !== null) {
				cancelAnimationFrame(rafIdRef.current);
				rafIdRef.current = null;
				lastTickTimeRef.current = null;
			}
		}, [visible, visualSignature, wake]);

		// ResizeObserver + HiDPI canvas sizing
		useEffect(() => {
			const container = containerRef.current;
			const canvas = canvasRef.current;
			if (!container || !canvas) return;

			let measured = false;
			const resize = () => {
				const rect = container.getBoundingClientRect();
				const width = Math.max(200, Math.round(rect.width));
				const height = Math.max(200, Math.round(rect.height));
				const dpr = Math.min(window.devicePixelRatio || 1, 3);
				viewportRef.current = { width, height, dpr };
				canvas.width = Math.round(width * dpr);
				canvas.height = Math.round(height * dpr);
				canvas.style.width = `${width}px`;
				canvas.style.height = `${height}px`;

				if (latestRef.current.layout === "lineage") {
					lineageRef.current = computeLineageLayout(
						latestRef.current.graph,
						latestRef.current.focusNodeId,
						width,
						height,
						{
							direction: latestRef.current.lineageOrder ?? "asc",
							nodeStyle: latestRef.current.nodeStyle,
							nodeMonths: latestRef.current.nodeMonths,
							partition: latestRef.current.partition,
						},
					);
				}
				if (!measured && rect.width > 0 && rect.height > 0) {
					measured = true;
					if (hasInitialFitRef.current) fitView(true);
				}
				onViewportResize?.({ width, height });
				paletteRef.current = resolveGraphCanvasPalette(container);
				textWidthCacheRef.current.clear();
				wake(12);
			};

			resize();
			const observer = new ResizeObserver(resize);
			observer.observe(container);
			return () => observer.disconnect();
		}, [onViewportResize, wake, fitView]);

		// Observe theme / dark class / high-contrast changes
		useEffect(() => {
			const refreshTheme = () => {
				paletteRef.current = resolveGraphCanvasPalette(containerRef.current);
				textWidthCacheRef.current.clear();
				wake(4);
			};
			const unsubscribe = observeUiTheme(refreshTheme);
			const observer = new MutationObserver(refreshTheme);
			observer.observe(document.documentElement, {
				attributes: true,
				attributeFilter: ["class", "style", "data-theme"],
			});
			const contrastMq = window.matchMedia("(prefers-contrast: more)");
			contrastMq.addEventListener("change", refreshTheme);
			return () => {
				observer.disconnect();
				unsubscribe();
				contrastMq.removeEventListener("change", refreshTheme);
			};
		}, [wake]);

		// Cleanup rAF on unmount
		useEffect(() => {
			return () => {
				if (rafIdRef.current !== null) {
					cancelAnimationFrame(rafIdRef.current);
					rafIdRef.current = null;
				}
			};
		}, []);

		// ---- Hit testing (top-most painted nodes first, matching active rendered shape) ----
		const hitTestNode = useCallback(
			(sx: number, sy: number): GraphNode | null => {
				const {
					graph: activeGraph,
					sizeBy: nodeSizeBy,
					nodeStyle: activeNodeStyle,
					selectedNodeId: selectedId,
					focusNodeId: focusId,
				} = latestRef.current;
				const cam = cameraRef.current;
				const simNodes = simNodesRef.current;
				const visualState = visualStateRef.current;
				const nodeShapes = nodeShapesRef.current;
				const hoveredId = hoveredNodeIdRef.current;

				const checkHit = (node: GraphNode): boolean => {
					const sim = simNodes.get(node.id);
					if (!sim) return false;
					const p = worldToScreen(sim.x, sim.y);
					const nv = visualState.nodes.get(node.id);
					const isSelected = node.id === selectedId;
					const shape =
						nodeShapes.get(node.id) ??
						resolveNodeScreenShape(node, {
							nodeStyle: activeNodeStyle,
							degree: activeGraph.degreeMap.get(node.id) ?? 1,
							sizeBy: nodeSizeBy,
							zoom: cam.zoom,
							hoverAmount: nv?.hoverAmount ?? 0,
							isSelected,
						});
					const hysteresis = node.id === hoveredId ? 2.5 : 0;
					return hitTestNodeShape(sx, sy, p.x, p.y, shape, hysteresis);
				};

				const priority: GraphNode[] = [];
				const rest: GraphNode[] = [];
				for (const node of activeGraph.nodes) {
					if (
						node.id === hoveredId ||
						node.id === selectedId ||
						node.id === focusId
					) {
						priority.push(node);
					} else {
						rest.push(node);
					}
				}
				if (priority.length > 1) {
					const score = (n: GraphNode) =>
						(n.id === hoveredId ? 4 : 0) +
						(n.id === selectedId ? 3 : 0) +
						(n.id === focusId ? 2 : 0);
					priority.sort((a, b) => score(b) - score(a));
				}
				for (const node of priority) {
					if (checkHit(node)) return node;
				}
				for (let i = rest.length - 1; i >= 0; i--) {
					const node = rest[i];
					if (node && checkHit(node)) return node;
				}
				return null;
			},
			[worldToScreen],
		);

		const hitTestEdge = useCallback(
			(sx: number, sy: number): GraphEdge | null => {
				const { graph: activeGraph, layout: layoutMode } = latestRef.current;
				const simNodes = simNodesRef.current;
				let best: GraphEdge | null = null;
				let bestDist = 10;

				for (const edge of activeGraph.edges) {
					const sa = simNodes.get(edge.source);
					const sb = simNodes.get(edge.target);
					if (!sa || !sb) continue;
					const a = worldToScreen(sa.x, sa.y);
					const b = worldToScreen(sb.x, sb.y);
					const { cx, cy } = getEdgeCurve(a, b, edge, layoutMode);
					for (let t = 0.15; t <= 0.85; t += 0.1) {
						const px =
							(1 - t) * (1 - t) * a.x + 2 * (1 - t) * t * cx + t * t * b.x;
						const py =
							(1 - t) * (1 - t) * a.y + 2 * (1 - t) * t * cy + t * t * b.y;
						const dist = Math.hypot(sx - px, sy - py);
						if (dist < bestDist) {
							bestDist = dist;
							best = edge;
						}
					}
				}
				return best;
			},
			[worldToScreen],
		);

		// Non-passive wheel listener for smooth zoom toward pointer
		useEffect(() => {
			const canvas = canvasRef.current;
			if (!canvas) return;
			const onWheel = (ev: WheelEvent) => {
				ev.preventDefault();
				const rect = canvas.getBoundingClientRect();
				const sx = ev.clientX - rect.left;
				const sy = ev.clientY - rect.top;
				const cam = cameraRef.current;
				const before = screenToWorld(sx, sy);
				const factor = ev.deltaY < 0 ? 1.1 : 0.91;
				const nextZoom = Math.max(0.35, Math.min(2.4, cam.targetZoom * factor));
				cam.targetZoom = nextZoom;

				// Gently pull camera toward cursor so zooming feels anchored
				const vp = viewportRef.current;
				const nextX = before.x - (sx - vp.width / 2) / nextZoom;
				const nextY = before.y - (sy - vp.height / 2) / nextZoom;
				cam.targetX = cam.targetX + (nextX - cam.targetX) * 0.45;
				cam.targetY = cam.targetY + (nextY - cam.targetY) * 0.45;
				if (prefersReducedMotion()) {
					cam.zoom = cam.targetZoom;
					cam.x = cam.targetX;
					cam.y = cam.targetY;
				}
				wake(24);
			};
			canvas.addEventListener("wheel", onWheel, { passive: false });
			return () => canvas.removeEventListener("wheel", onWheel);
		}, [screenToWorld, wake]);

		const handlePointerDown = (ev: React.PointerEvent<HTMLCanvasElement>) => {
			if (ev.button !== 0) return;
			const canvas = canvasRef.current;
			if (!canvas) return;
			const rect = canvas.getBoundingClientRect();
			const sx = ev.clientX - rect.left;
			const sy = ev.clientY - rect.top;

			canvas.setPointerCapture(ev.pointerId);
			pointerDownPosRef.current = { x: sx, y: sy };
			pointerMovedRef.current = false;
			onCanvasInteract?.();

			const hit = hitTestNode(sx, sy);
			if (hit) {
				draggingNodeIdRef.current = hit.id;
				hoveredNodeIdRef.current = hit.id;
				hoveredEdgeRef.current = null;
				const w = screenToWorld(sx, sy);
				const sim = simNodesRef.current.get(hit.id);
				if (sim) {
					grabOffsetRef.current = { x: sim.x - w.x, y: sim.y - w.y };
				}
				canvas.style.cursor = "grabbing";
				onHoverChange(null);
			} else {
				panningRef.current = true;
				hoveredNodeIdRef.current = null;
				hoveredEdgeRef.current = null;
				lastPanPointRef.current = { x: sx, y: sy };
				canvas.style.cursor = "grabbing";
				onHoverChange(null);
			}
			wake(12);
		};

		const handlePointerMove = (ev: React.PointerEvent<HTMLCanvasElement>) => {
			const canvas = canvasRef.current;
			if (!canvas) return;
			const rect = canvas.getBoundingClientRect();
			const sx = ev.clientX - rect.left;
			const sy = ev.clientY - rect.top;

			if (
				pointerDownPosRef.current &&
				Math.hypot(
					sx - pointerDownPosRef.current.x,
					sy - pointerDownPosRef.current.y,
				) > 4
			) {
				pointerMovedRef.current = true;
			}

			if (draggingNodeIdRef.current) {
				const w = screenToWorld(sx, sy);
				const sim = simNodesRef.current.get(draggingNodeIdRef.current);
				if (sim) {
					sim.x = w.x + grabOffsetRef.current.x;
					sim.y = w.y + grabOffsetRef.current.y;
					sim.vx = 0;
					sim.vy = 0;
				}
				wake(16);
				return;
			}

			if (panningRef.current && lastPanPointRef.current) {
				const cam = cameraRef.current;
				const dx = (sx - lastPanPointRef.current.x) / cam.zoom;
				const dy = (sy - lastPanPointRef.current.y) / cam.zoom;
				cam.x -= dx;
				cam.y -= dy;
				cam.targetX = cam.x;
				cam.targetY = cam.y;
				lastPanPointRef.current = { x: sx, y: sy };
				wake(8);
				return;
			}

			const hitNode = hitTestNode(sx, sy);
			if (hitNode) {
				const changed =
					hoveredNodeIdRef.current !== hitNode.id ||
					hoveredEdgeRef.current !== null;
				hoveredNodeIdRef.current = hitNode.id;
				hoveredEdgeRef.current = null;
				canvas.style.cursor = "pointer";
				onHoverChange({ kind: "node", node: hitNode, x: sx, y: sy });
				if (changed) wake(4);
			} else {
				const hitEdge = hitTestEdge(sx, sy);
				const changed =
					hoveredNodeIdRef.current !== null ||
					hoveredEdgeRef.current !== hitEdge;
				hoveredNodeIdRef.current = null;
				hoveredEdgeRef.current = hitEdge;
				canvas.style.cursor = hitEdge ? "help" : "grab";
				if (changed || hitEdge !== null) {
					onHoverChange(
						hitEdge ? { kind: "edge", edge: hitEdge, x: sx, y: sy } : null,
					);
				}
				if (changed) wake(4);
			}
		};

		const handlePointerUp = (ev: React.PointerEvent<HTMLCanvasElement>) => {
			const canvas = canvasRef.current;
			if (!canvas) return;
			if (canvas.hasPointerCapture(ev.pointerId)) {
				canvas.releasePointerCapture(ev.pointerId);
			}
			const isCancel = ev.type === "pointercancel";
			const rect = canvas.getBoundingClientRect();
			const sx = ev.clientX - rect.left;
			const sy = ev.clientY - rect.top;

			if (!isCancel && !pointerMovedRef.current && pointerDownPosRef.current) {
				const hit = hitTestNode(sx, sy);
				onSelectNode(hit ? hit.id : null);
			}

			const hitAfterRelease = isCancel ? null : hitTestNode(sx, sy);
			draggingNodeIdRef.current = null;
			panningRef.current = false;
			pointerDownPosRef.current = null;
			lastPanPointRef.current = null;
			hoveredNodeIdRef.current = hitAfterRelease ? hitAfterRelease.id : null;
			hoveredEdgeRef.current = null;
			canvas.style.cursor = hitAfterRelease ? "pointer" : "grab";
			wake(24);
		};

		const handlePointerLeave = () => {
			if (draggingNodeIdRef.current || panningRef.current) return;
			if (
				hoveredNodeIdRef.current !== null ||
				hoveredEdgeRef.current !== null
			) {
				hoveredNodeIdRef.current = null;
				hoveredEdgeRef.current = null;
				onHoverChange(null);
				wake(4);
			}
		};

		const handleDoubleClick = (ev: React.MouseEvent<HTMLCanvasElement>) => {
			const canvas = canvasRef.current;
			if (!canvas) return;
			const rect = canvas.getBoundingClientRect();
			const sx = ev.clientX - rect.left;
			const sy = ev.clientY - rect.top;
			const hit = hitTestNode(sx, sy);
			if (hit) {
				onDoubleClickNode(hit);
			}
		};

		return (
			<div
				ref={containerRef}
				className="paper-graph relative h-full w-full overflow-hidden"
			>
				<canvas
					ref={canvasRef}
					className="block h-full w-full touch-none cursor-grab select-none active:cursor-grabbing"
					onPointerDown={handlePointerDown}
					onPointerMove={handlePointerMove}
					onPointerUp={handlePointerUp}
					onPointerCancel={handlePointerUp}
					onPointerLeave={handlePointerLeave}
					onDoubleClick={handleDoubleClick}
				/>
			</div>
		);
	},
);
