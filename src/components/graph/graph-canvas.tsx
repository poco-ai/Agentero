import {
	forwardRef,
	useCallback,
	useEffect,
	useImperativeHandle,
	useRef,
} from "react";
import { prefersReducedMotion } from "@/lib/core/motion";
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
import { observeUiTheme } from "@/lib/ui/theme";
import {
	type GraphCanvasPalette,
	resolveGraphCanvasPalette,
} from "./canvas-theme";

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
	sizeBy: GraphSizeBy;
	nodeStyle: GraphNodeStyle;
	expandPaperNotes: boolean;
	focusNodeId: string | null;
	selectedNodeId: string | null;
	inspectorHeight: number;
	visible: boolean;
	lineageDirectionLabel: string;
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
) {
	if (alpha <= 0.01) return;
	ctx.save();
	ctx.globalAlpha *= alpha;
	const labelFont = `${bold ? 600 : 500} 10.5px ${palette.fontSans}`;
	const subFont = `500 9.5px ${palette.fontMono}`;

	ctx.font = labelFont;
	const tw = ctx.measureText(text).width;
	let fullW = tw;
	if (subtext) {
		ctx.font = subFont;
		fullW += ctx.measureText(` ${subtext}`).width;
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
	} = opts;
	const active = isFocus || isSelected;
	const activeEmphasis = Math.max(hoverAmount, isSelected ? 1 : 0);
	const isPaper = node.kind === "paper" || node.kind === "ghost";
	const accentColor =
		node.kind === "paper" || node.kind === "paper_note"
			? palette.paper
			: node.kind === "ghost"
				? palette.brand
				: palette.note;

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
		ctx.fillStyle = palette.pillGhostFill;
		ctx.fill();
		ctx.strokeStyle =
			active || activeEmphasis > 0.35 ? palette.brand : palette.ghostStroke;
		ctx.lineWidth = active || activeEmphasis > 0.35 ? 1.3 : 1.1;
		ctx.setLineDash([3, 2.5]);
		ctx.stroke();
		ctx.setLineDash([]);
	} else {
		ctx.fillStyle = active ? accentColor : palette.card;
		ctx.shadowColor = palette.pillShadow;
		ctx.shadowBlur = active || hoverAmount > 0.3 ? 10 : 4;
		ctx.shadowOffsetY = 1.5;
		ctx.fill();
		ctx.shadowColor = "transparent";
		ctx.shadowBlur = 0;
		ctx.shadowOffsetY = 0;
		ctx.strokeStyle =
			active || hoverAmount > 0.3 ? accentColor : palette.border;
		ctx.lineWidth = active || hoverAmount > 0.3 ? 1.4 : 1;
		ctx.stroke();
	}

	// Left micro-indicator
	const ix = rx + pill.padX + 3.5;
	if (node.kind === "paper") {
		drawPaperMicroIcon(ctx, ix, y, 7.2, active ? "#ffffff" : palette.paper);
	} else if (node.kind === "ghost") {
		drawPlusMicroIcon(
			ctx,
			ix,
			y,
			7.2,
			active || activeEmphasis > 0.35 ? palette.brand : palette.ghostStroke,
		);
	} else {
		ctx.beginPath();
		ctx.arc(ix, y, 3.1, 0, Math.PI * 2);
		ctx.fillStyle = active
			? "#ffffff"
			: node.kind === "paper_note"
				? palette.paper
				: palette.note;
		ctx.fill();
	}

	// Label + monospace year suffix (ghost pills stay translucent when active,
	// so only filled non-ghost pills switch to white-on-accent text)
	const filledActive = active && node.kind !== "ghost";
	const labelWeight = active || hoverAmount > 0.4 ? 600 : 500;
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
		ctx.fillStyle = filledActive ? "rgba(255,255,255,0.78)" : palette.mutedFg;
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
			sizeBy,
			nodeStyle,
			expandPaperNotes,
			focusNodeId,
			selectedNodeId,
			inspectorHeight,
			visible,
			lineageDirectionLabel,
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
		const lineageRef = useRef<LineageLayoutResult>({
			targets: new Map(),
			yearBands: [],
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
				lineageDirectionLabel: dirLabel,
				lineageNoteTrackLabel: trackLabel,
			} = latestRef.current;

			const path = latestRef.current.path;
			const { width: canvasW, height: canvasH, dpr } = viewportRef.current;
			const cam = cameraRef.current;
			const simNodes = simNodesRef.current;
			const visualState = visualStateRef.current;
			const lineage = lineageRef.current;
			const nodeShapes = nodeShapesRef.current;

			ctx.save();
			ctx.scale(dpr, dpr);
			ctx.clearRect(0, 0, canvasW, canvasH);

			const { nodes, edges, nodeMap, degreeMap } = activeGraph;
			const hoveredNodeId = hoveredNodeIdRef.current;
			const isMono = activeNodeStyle === "editorial-mono";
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
					measureText: (text, role) => {
						ctx.font =
							role === "year"
								? `500 9.5px ${palette.fontMono}`
								: `${labelWeight} 10.5px ${palette.fontSans}`;
						return ctx.measureText(text).width;
					},
				});
				nodeShapes.set(node.id, shape);
			}

			// ---- Lineage Background Guides (Year Bands + Note Semantic Track) ----
			if (
				layoutMode === "lineage" &&
				lineage.hasPapers &&
				lineage.yearBands.length > 0
			) {
				ctx.save();
				if (lineage.hasNotes) {
					const trackLeft = worldToScreen(lineage.noteTrackX - 54, 0).x;
					const trackRight = Math.min(
						canvasW - 10,
						worldToScreen(lineage.noteTrackX + 74, 0).x,
					);
					if (trackRight > trackLeft + 34) {
						ctx.fillStyle = isMono ? palette.yearLine : palette.trackBg;
						drawRoundedRect(
							ctx,
							trackLeft,
							54,
							trackRight - trackLeft,
							Math.max(40, canvasH - 102),
							12,
						);
						ctx.fill();
						ctx.strokeStyle = isMono ? palette.border : palette.trackBorder;
						ctx.lineWidth = 1;
						ctx.setLineDash([3, 3]);
						ctx.stroke();
						ctx.setLineDash([]);

						ctx.fillStyle = isMono ? palette.mutedFg : palette.note;
						ctx.globalAlpha = 0.72;
						ctx.font = `600 10px ${palette.fontSans}`;
						ctx.textAlign = "center";
						ctx.textBaseline = "middle";
						ctx.fillText(trackLabel, (trackLeft + trackRight) / 2, 68);
						ctx.globalAlpha = 1;
					}
				}

				for (const band of lineage.yearBands) {
					const sy = worldToScreen(0, band.y).y;
					if (sy < 46 || sy > canvasH - 34) continue;
					ctx.beginPath();
					ctx.moveTo(46, sy);
					const lineEnd = lineage.hasNotes
						? worldToScreen(lineage.noteTrackX - 62, 0).x
						: canvasW - 16;
					ctx.lineTo(Math.max(60, lineEnd), sy);
					ctx.strokeStyle = palette.yearLine;
					ctx.lineWidth = 1;
					ctx.stroke();

					ctx.fillStyle = palette.yearText;
					ctx.font = `600 10px ${palette.fontMono}`;
					ctx.textAlign = "left";
					ctx.textBaseline = "middle";
					ctx.fillText(band.label, 12, sy);
				}

				const spineScreenX = worldToScreen(lineage.spineX, 0).x;
				ctx.fillStyle = palette.yearText;
				ctx.font = `500 10px ${palette.fontSans}`;
				ctx.textAlign = "center";
				ctx.textBaseline = "middle";
				ctx.fillText(
					dirLabel,
					Math.max(108, Math.min(canvasW - 108, spineScreenX)),
					64,
				);
				ctx.restore();
			}

			// ---- Draw Edges ----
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
							: EDGE_DEFAULT_ALPHA));
				const edgeHighlight = traced ? 1 : (ev?.edgeHighlight ?? 0);
				if (edgeAlpha <= 0.004) continue;

				const a = worldToScreen(sa.x, sa.y);
				const b = worldToScreen(sb.x, sb.y);
				const { cx, cy } = getEdgeCurve(a, b, edge, layoutMode);

				let strokeColor: string;
				if (isMono) {
					strokeColor = edgeHighlight > 0.25 ? palette.brand : palette.mutedFg;
				} else if (
					edge.kind === "citation" ||
					edge.kind === "paper_note_link"
				) {
					strokeColor = palette.paper;
				} else if (edge.kind === "bridge") {
					strokeColor = palette.bridge;
				} else {
					strokeColor = palette.note;
				}

				const targetNode = nodeMap.get(edge.target);
				const baseLineWidth = edge.kind === "paper_note_link" ? 1.15 : 1.25;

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

				if (edge.kind === "paper_note_link" || targetNode?.kind === "ghost") {
					ctx.setLineDash([3.5, 3]);
				}

				ctx.beginPath();
				ctx.moveTo(a.x, a.y);
				ctx.quadraticCurveTo(cx, cy, b.x, b.y);
				ctx.stroke();
				ctx.setLineDash([]);

				// Directed arrowhead for citations — stops cleanly outside target shape (circle / diamond / pill)
				if (edge.kind === "citation" && targetNode) {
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
					ctx.fillStyle = isMono ? palette.brand : palette.bridge;
					ctx.beginPath();
					ctx.arc(mx, my, 1.4 + 1.2 * edgeHighlight, 0, Math.PI * 2);
					ctx.fill();
				}

				ctx.restore();
			}

			// ---- Draw Nodes (focused/selected/hovered & fading-out hovered on top) ----
			const orderedNodes = [...nodes].sort((a, b) => {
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
				return score(a) - score(b);
			});

			for (const node of orderedNodes) {
				const sim = simNodes.get(node.id);
				if (!sim) continue;
				const shape = nodeShapes.get(node.id);
				if (!shape) continue;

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
				if (displayAlpha <= 0.004) continue;

				const p = worldToScreen(sim.x, sim.y);
				const activeEmphasis = Math.max(hoverAmount, isSelected ? 1 : 0);
				const emphasized = active || hoverAmount > 0.45;
				const dimmedText = displayAlpha < 0.5;

				ctx.save();
				ctx.globalAlpha = displayAlpha;

				// ------------------------------------------------------------------
				// Style C (compact-pill)
				// ------------------------------------------------------------------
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
						},
						palette,
					);
					ctx.restore();
					continue;
				}

				const { label, yearSuffix } = nodeLabelParts(node, activeNodeStyle);

				// ------------------------------------------------------------------
				// Style B (year-bubble): chronological year-gradient bubbles + warm note diamond
				// ------------------------------------------------------------------
				if (activeNodeStyle === "year-bubble" && yearSpan) {
					if (node.kind === "paper" && shape.kind === "circle") {
						const r = shape.radius;
						const fillCol = computeYearBubbleColor(
							node.year,
							yearSpan,
							palette.isDark,
							palette.yearScale,
						);

						if (active || haloAmount > 0.02 || hoverAmount > 0.02) {
							ctx.beginPath();
							ctx.arc(p.x, p.y, r + 4.2, 0, Math.PI * 2);
							ctx.strokeStyle = isFocus
								? palette.origin
								: onPath
									? palette.fg
									: fillCol;
							ctx.globalAlpha =
								displayAlpha *
								Math.max(active ? 1 : 0, haloAmount * 0.46, hoverAmount * 0.5);
							ctx.lineWidth = 1.9;
							ctx.stroke();
							ctx.globalAlpha = displayAlpha;
						}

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
						ctx.fillStyle = fillCol;
						ctx.fill();
						ctx.fillStyle = grad;
						ctx.fill();
						ctx.strokeStyle = palette.card;
						ctx.lineWidth = active ? 2.1 : 1.45;
						ctx.stroke();

						if (node.paperNotesCount > 0 && !expandedNotes) {
							ctx.beginPath();
							ctx.arc(p.x + r * 0.7, p.y - r * 0.7, 2.7, 0, Math.PI * 2);
							ctx.fillStyle = palette.bridge;
							ctx.fill();
							ctx.strokeStyle = palette.sidebar;
							ctx.lineWidth = 1.15;
							ctx.stroke();
						}

						drawLabelPill(
							ctx,
							p.x,
							p.y + r + 10.5,
							label,
							yearSuffix,
							palette,
							emphasized,
							labelAlpha,
							dimmedText,
						);
					} else if (node.kind === "ghost" && shape.kind === "circle") {
						const r = shape.radius;
						if (haloAmount > 0.02) {
							ctx.beginPath();
							ctx.arc(p.x, p.y, r + 3.6, 0, Math.PI * 2);
							ctx.strokeStyle = palette.brand;
							ctx.globalAlpha = displayAlpha * haloAmount * 0.34;
							ctx.lineWidth = 1.4;
							ctx.stroke();
							ctx.globalAlpha = displayAlpha;
						}

						ctx.beginPath();
						ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
						ctx.fillStyle = palette.yearBubbleGhostFill;
						ctx.fill();
						ctx.strokeStyle =
							active || activeEmphasis > 0.35
								? palette.brand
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
						);
					}
					ctx.restore();
					continue;
				}

				// ------------------------------------------------------------------
				// Style D (editorial-mono): quiet ink dot + soft rounded diamond paper
				// ------------------------------------------------------------------
				if (activeNodeStyle === "editorial-mono") {
					const accent =
						active || hoverAmount > 0.25 ? palette.brand : palette.monoInk;
					if (node.kind === "paper" && shape.kind === "diamond") {
						const r = shape.radius;
						if (active || haloAmount > 0.02 || hoverAmount > 0.02) {
							drawDiamondPath(ctx, p.x, p.y, r + 4.5);
							ctx.strokeStyle = palette.brand;
							ctx.globalAlpha =
								displayAlpha *
								Math.max(
									active ? 0.38 : 0,
									haloAmount * 0.36,
									hoverAmount * 0.35,
								);
							ctx.lineWidth = 1.5;
							ctx.stroke();
							ctx.globalAlpha = displayAlpha;
						}

						drawDiamondPath(ctx, p.x, p.y, r);
						ctx.fillStyle = active ? palette.brand : palette.monoInkSoft;
						ctx.fill();
						ctx.strokeStyle = accent;
						ctx.lineWidth = active || hoverAmount > 0.4 ? 1.8 : 1.3;
						ctx.stroke();

						// Inner refined center dot
						ctx.beginPath();
						ctx.arc(p.x, p.y, 2.3, 0, Math.PI * 2);
						ctx.fillStyle = active ? "#ffffff" : accent;
						ctx.fill();

						if (node.paperNotesCount > 0 && !expandedNotes) {
							ctx.beginPath();
							ctx.arc(p.x + r * 0.78, p.y - r * 0.45, 2.4, 0, Math.PI * 2);
							ctx.fillStyle = palette.bridge;
							ctx.fill();
						}

						drawLabelPill(
							ctx,
							p.x,
							p.y + r + 11,
							label,
							yearSuffix,
							palette,
							emphasized,
							labelAlpha,
							dimmedText,
						);
					} else if (node.kind === "ghost" && shape.kind === "diamond") {
						const r = shape.radius;
						if (haloAmount > 0.02) {
							drawDiamondPath(ctx, p.x, p.y, r + 4);
							ctx.strokeStyle = palette.brand;
							ctx.globalAlpha = displayAlpha * haloAmount * 0.32;
							ctx.lineWidth = 1.4;
							ctx.stroke();
							ctx.globalAlpha = displayAlpha;
						}
						drawDiamondPath(ctx, p.x, p.y, r);
						ctx.fillStyle = palette.sidebar;
						ctx.fill();
						ctx.strokeStyle =
							active || activeEmphasis > 0.35
								? palette.brand
								: palette.ghostStroke;
						ctx.lineWidth = 1.15 + activeEmphasis * 0.45;
						ctx.setLineDash([2.5, 2.5]);
						ctx.stroke();
						ctx.setLineDash([]);

						drawLabelPill(
							ctx,
							p.x,
							p.y + r + 11,
							label,
							yearSuffix,
							palette,
							hoverAmount > 0.5 || active,
							labelAlpha * 0.76,
							dimmedText,
						);
					} else {
						// Note or Paper Sub-note: minimal monochrome dot
						const r = shape.radius;
						ctx.beginPath();
						ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
						ctx.fillStyle =
							active || hoverAmount > 0.4 ? palette.brand : palette.monoNote;
						ctx.fill();
						if (active || haloAmount > 0.02) {
							ctx.beginPath();
							ctx.arc(p.x, p.y, r + 4, 0, Math.PI * 2);
							ctx.strokeStyle = palette.brand;
							ctx.globalAlpha =
								displayAlpha * (active ? 0.92 : haloAmount * 0.6);
							ctx.lineWidth = 1.4;
							ctx.stroke();
							ctx.globalAlpha = displayAlpha;
						}
						drawLabelPill(
							ctx,
							p.x,
							p.y + r + 11,
							label,
							null,
							palette,
							emphasized,
							labelAlpha * 0.94,
							dimmedText,
						);
					}
					ctx.restore();
					continue;
				}

				// ------------------------------------------------------------------
				// Style A (dual-ring, Default)
				// ------------------------------------------------------------------
				if (node.kind === "paper" && shape.kind === "circle") {
					const coreR = shape.coreRadius;
					const ringR = shape.outerRadius;

					// Soft aura when active / hovered / search-hit
					if (active || haloAmount > 0.02 || hoverAmount > 0.02) {
						ctx.beginPath();
						ctx.arc(p.x, p.y, ringR + 3.4, 0, Math.PI * 2);
						ctx.fillStyle = palette.paperSoft;
						ctx.globalAlpha =
							displayAlpha *
							Math.max(active ? 0.85 : 0, haloAmount * 0.72, hoverAmount * 0.9);
						ctx.fill();
						ctx.globalAlpha = displayAlpha;
					}

					// Outer refined ring (Paper signature, balanced with Note outer radius)
					ctx.beginPath();
					ctx.arc(p.x, p.y, ringR, 0, Math.PI * 2);
					ctx.fillStyle = palette.sidebar;
					ctx.fill();
					ctx.strokeStyle = active ? palette.paper : palette.paperRing;
					ctx.lineWidth = active || hoverAmount > 0.4 ? 1.45 : 1.1;
					ctx.stroke();

					// Solid inner core dot (~55% of outer ring radius)
					ctx.beginPath();
					ctx.arc(p.x, p.y, coreR, 0, Math.PI * 2);
					ctx.fillStyle = palette.paper;
					ctx.fill();

					// Subtle amber note dot nestled on ring when sub-notes are folded
					if (node.paperNotesCount > 0 && !expandedNotes) {
						const ax = p.x + ringR * 0.74;
						const ay = p.y - ringR * 0.74;
						ctx.beginPath();
						ctx.arc(ax, ay, 2.1, 0, Math.PI * 2);
						ctx.fillStyle = palette.bridge;
						ctx.fill();
						ctx.strokeStyle = palette.sidebar;
						ctx.lineWidth = 1;
						ctx.stroke();
					}

					drawLabelPill(
						ctx,
						p.x,
						p.y + ringR + 9.5,
						label,
						yearSuffix,
						palette,
						active || hoverAmount > 0.5,
						labelAlpha,
						dimmedText,
					);
				} else if (node.kind === "ghost" && shape.kind === "circle") {
					const r = shape.radius;
					if (haloAmount > 0.02) {
						ctx.beginPath();
						ctx.arc(p.x, p.y, r + 3.2, 0, Math.PI * 2);
						ctx.strokeStyle = palette.brand;
						ctx.globalAlpha = displayAlpha * haloAmount * 0.34;
						ctx.lineWidth = 1.25;
						ctx.stroke();
						ctx.globalAlpha = displayAlpha;
					}

					ctx.beginPath();
					ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
					ctx.fillStyle = palette.sidebar;
					ctx.fill();
					ctx.strokeStyle =
						active || hoverAmount > 0.4 ? palette.brand : palette.ghostStroke;
					ctx.lineWidth = 1.15 + (active ? 0.3 : 0);
					ctx.setLineDash([2.4, 2]);
					ctx.stroke();
					ctx.setLineDash([]);

					drawLabelPill(
						ctx,
						p.x,
						p.y + r + 9.5,
						label,
						yearSuffix,
						palette,
						active || hoverAmount > 0.5,
						labelAlpha * 0.8,
						dimmedText,
					);
				} else {
					// Note or Paper Sub-note: pure calm solid dot
					const r = shape.radius;
					if (active || haloAmount > 0.02 || hoverAmount > 0.02) {
						ctx.beginPath();
						ctx.arc(p.x, p.y, r + 3.4, 0, Math.PI * 2);
						ctx.fillStyle =
							node.kind === "paper_note" ? palette.paperSoft : palette.noteSoft;
						ctx.globalAlpha =
							displayAlpha *
							Math.max(active ? 0.9 : 0, haloAmount * 0.72, hoverAmount * 0.85);
						ctx.fill();
						ctx.globalAlpha = displayAlpha;
					}

					ctx.beginPath();
					ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
					ctx.fillStyle =
						node.kind === "paper_note" ? palette.paper : palette.note;
					ctx.fill();
					if (active) {
						ctx.strokeStyle = palette.card;
						ctx.lineWidth = 1.35;
						ctx.stroke();
					}

					drawLabelPill(
						ctx,
						p.x,
						p.y + r + 9.5,
						label,
						null,
						palette,
						active || hoverAmount > 0.5,
						labelAlpha,
						dimmedText,
					);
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
					for (let i = 0; i < 48; i++) {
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
		}, [graph, layout, scope, focusNodeId, fitView, wake]);

		// Re-fit when explicit fitTrigger increments (scope/layout/focus change)
		const prevFitTriggerRef = useRef(fitTrigger);
		useEffect(() => {
			if (fitTrigger !== prevFitTriggerRef.current) {
				prevFitTriggerRef.current = fitTrigger;
				fitView(false);
			}
		}, [fitTrigger, fitView]);

		// Redraw when visual-only props change (selection, sizing, style, labels, visibility)
		const visualSignature = `${props.path?.join("|") ?? ""}|${selectedNodeId ?? ""}|${sizeBy}|${nodeStyle}|${expandPaperNotes}|${inspectorHeight}|${lineageDirectionLabel}|${lineageNoteTrackLabel}`;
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
					);
				}
				if (!measured && rect.width > 0 && rect.height > 0) {
					measured = true;
					if (hasInitialFitRef.current) fitView(true);
				}
				onViewportResize?.({ width, height });
				paletteRef.current = resolveGraphCanvasPalette(container);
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

				const candidates = [...activeGraph.nodes].sort((a, b) => {
					const score = (n: GraphNode) =>
						(n.id === hoveredId ? 4 : 0) +
						(n.id === selectedId ? 3 : 0) +
						(n.id === focusId ? 2 : 0);
					return score(b) - score(a);
				});

				for (const node of candidates) {
					const sim = simNodes.get(node.id);
					if (!sim) continue;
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
					if (hitTestNodeShape(sx, sy, p.x, p.y, shape, hysteresis)) {
						return node;
					}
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
