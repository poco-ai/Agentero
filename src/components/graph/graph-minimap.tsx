import {
	forwardRef,
	useCallback,
	useEffect,
	useImperativeHandle,
	useRef,
} from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/core/utils";
import {
	computeMinimapProjection,
	computeMinimapViewportRect,
	computeYearBubbleColor,
	computeYearSpan,
	type GraphNode,
	type MinimapProjection,
	minimapToWorld,
	worldToMinimap,
} from "@/lib/graph";
import type { GraphMinimapFrame } from "./graph-canvas";

export const MINIMAP_WIDTH = 136;
export const MINIMAP_HEIGHT = 88;

const MINIMAP_PADDING = 9;
const VIEWPORT_INSET = 2;
const VIEWPORT_MIN_SIZE = 10;

export interface GraphMinimapHandle {
	renderFrame: (frame: GraphMinimapFrame) => void;
}

export interface GraphMinimapProps {
	width?: number;
	height?: number;
	onNavigate: (worldX: number, worldY: number, immediate: boolean) => void;
	onInteract?: () => void;
	onReady?: () => void;
	className?: string;
}

interface DragState {
	pointerId: number;
	startMx: number;
	startMy: number;
	moved: boolean;
	insideViewport: boolean;
	grabOffsetX: number;
	grabOffsetY: number;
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

function drawDiamond(
	ctx: CanvasRenderingContext2D,
	cx: number,
	cy: number,
	r: number,
) {
	ctx.beginPath();
	ctx.moveTo(cx, cy - r);
	ctx.lineTo(cx + r, cy);
	ctx.lineTo(cx, cy + r);
	ctx.lineTo(cx - r, cy);
	ctx.closePath();
}

export const GraphMinimap = forwardRef<GraphMinimapHandle, GraphMinimapProps>(
	function GraphMinimap(
		{
			width = MINIMAP_WIDTH,
			height = MINIMAP_HEIGHT,
			onNavigate,
			onInteract,
			onReady,
			className,
		},
		ref,
	) {
		const { t } = useTranslation("app");
		const canvasRef = useRef<HTMLCanvasElement>(null);
		const lastFrameRef = useRef<GraphMinimapFrame | null>(null);
		const projectionRef = useRef<MinimapProjection | null>(null);
		const dragRef = useRef<DragState | null>(null);

		const paint = useCallback(
			(frame: GraphMinimapFrame) => {
				const canvas = canvasRef.current;
				if (!canvas) return;
				const ctx = canvas.getContext("2d");
				if (!ctx) return;

				const dpr = Math.min(window.devicePixelRatio || 1, 3);
				const targetW = Math.round(width * dpr);
				const targetH = Math.round(height * dpr);
				if (canvas.width !== targetW || canvas.height !== targetH) {
					canvas.width = targetW;
					canvas.height = targetH;
				}

				ctx.save();
				ctx.scale(dpr, dpr);
				ctx.clearRect(0, 0, width, height);

				const projection = computeMinimapProjection(
					frame.graph.nodes,
					frame.positions,
					{
						width,
						height,
						padding: MINIMAP_PADDING,
					},
				);
				projectionRef.current = projection;
				if (!projection) {
					ctx.restore();
					return;
				}

				const { palette, focusNodeId, selectedNodeId, nodeStyle } = frame;
				const { nodes, edges } = frame.graph;
				const isMono = nodeStyle === "editorial-mono";
				const isPill = nodeStyle === "compact-pill";
				const isYearBubble = nodeStyle === "year-bubble";
				const yearSpan = isYearBubble ? computeYearSpan(nodes) : null;

				// 1. Subtle edge hairlines
				ctx.save();
				ctx.lineWidth = 0.75;
				ctx.globalAlpha = palette.isDark ? 0.24 : 0.2;
				for (const edge of edges) {
					const sa = frame.positions.get(edge.source);
					const sb = frame.positions.get(edge.target);
					if (!sa || !sb) continue;
					const p1 = worldToMinimap(projection, sa.x, sa.y);
					const p2 = worldToMinimap(projection, sb.x, sb.y);
					if (isMono || edge.kind === "similarity") {
						ctx.strokeStyle = palette.mutedFg;
					} else if (
						edge.kind === "citation" ||
						edge.kind === "paper_note_link"
					) {
						ctx.strokeStyle = palette.paper;
					} else if (edge.kind === "bridge") {
						ctx.strokeStyle = palette.bridge;
					} else {
						ctx.strokeStyle = palette.note;
					}
					ctx.beginPath();
					ctx.moveTo(p1.x, p1.y);
					ctx.lineTo(p2.x, p2.y);
					ctx.stroke();
				}
				ctx.restore();

				// 2. Nodes (style-aligned shapes; focus/selected painted on top)
				const drawNode = (node: GraphNode) => {
					const pos = frame.positions.get(node.id);
					if (!pos) return;
					const p = worldToMinimap(projection, pos.x, pos.y);
					const isFocus = node.id === focusNodeId;
					const isSelected = node.id === selectedNodeId;
					const active = isFocus || isSelected;

					if (active) {
						ctx.save();
						ctx.strokeStyle = isMono
							? palette.brand
							: isYearBubble
								? node.kind === "note"
									? palette.yearBubbleNote
									: node.kind === "paper" && yearSpan
										? computeYearBubbleColor(
												node.year,
												yearSpan,
												palette.isDark,
												palette.yearScale,
											)
										: node.kind === "ghost"
											? palette.brand
											: palette.paper
								: node.kind === "note"
									? palette.note
									: node.kind === "ghost"
										? palette.brand
										: palette.paper;
						ctx.globalAlpha = isSelected ? 0.9 : 0.72;
						ctx.lineWidth = 1.1;
						if (isPill) {
							const rw =
								node.kind === "paper" || node.kind === "ghost" ? 9.2 : 7.6;
							const rh = 5.8;
							drawRoundedRect(
								ctx,
								p.x - rw / 2,
								p.y - rh / 2,
								rw,
								rh,
								node.kind === "paper" || node.kind === "ghost" ? 2.2 : 999,
							);
						} else if (
							(isMono && (node.kind === "paper" || node.kind === "ghost")) ||
							(isYearBubble &&
								(node.kind === "note" || node.kind === "paper_note"))
						) {
							drawDiamond(
								ctx,
								p.x,
								p.y,
								node.kind === "paper_note" ? 3.5 : 4.2,
							);
						} else {
							ctx.beginPath();
							ctx.arc(
								p.x,
								p.y,
								node.kind === "paper"
									? 4.6
									: node.kind === "paper_note"
										? 3.4
										: 4,
								0,
								Math.PI * 2,
							);
						}
						ctx.stroke();
						ctx.restore();
					}

					ctx.save();
					if (isYearBubble && yearSpan) {
						if (node.kind === "paper") {
							ctx.beginPath();
							ctx.arc(p.x, p.y, 2.5, 0, Math.PI * 2);
							ctx.fillStyle = computeYearBubbleColor(
								node.year,
								yearSpan,
								palette.isDark,
								palette.yearScale,
							);
							ctx.globalAlpha = 0.96;
							ctx.fill();
						} else if (node.kind === "ghost") {
							ctx.beginPath();
							ctx.arc(p.x, p.y, 2.2, 0, Math.PI * 2);
							ctx.fillStyle = palette.yearBubbleGhostFill;
							ctx.strokeStyle = palette.ghostStroke;
							ctx.lineWidth = 0.85;
							ctx.setLineDash([1.5, 1.2]);
							ctx.fill();
							ctx.stroke();
							ctx.setLineDash([]);
						} else {
							const isSubnote = node.kind === "paper_note";
							drawDiamond(ctx, p.x, p.y, isSubnote ? 1.7 : 2.2);
							ctx.fillStyle = isSubnote
								? palette.paper
								: palette.yearBubbleNote;
							ctx.globalAlpha = isSubnote ? 0.82 : 0.94;
							ctx.fill();
						}
					} else if (isMono) {
						if (node.kind === "paper") {
							drawDiamond(ctx, p.x, p.y, 2.7);
							ctx.fillStyle = active ? palette.brand : palette.monoInk;
							ctx.globalAlpha = 0.92;
							ctx.fill();
						} else if (node.kind === "ghost") {
							drawDiamond(ctx, p.x, p.y, 2.5);
							ctx.fillStyle = palette.sidebar;
							ctx.strokeStyle = palette.ghostStroke;
							ctx.lineWidth = 0.8;
							ctx.setLineDash([1.5, 1.2]);
							ctx.fill();
							ctx.stroke();
							ctx.setLineDash([]);
						} else {
							ctx.fillStyle = active ? palette.brand : palette.monoNote;
							ctx.globalAlpha = node.kind === "paper_note" ? 0.78 : 0.9;
							ctx.beginPath();
							ctx.arc(
								p.x,
								p.y,
								node.kind === "paper_note" ? 1.4 : 1.8,
								0,
								Math.PI * 2,
							);
							ctx.fill();
						}
					} else if (isPill) {
						if (node.kind === "paper") {
							const nw = 6.2;
							const nh = 3.2;
							ctx.fillStyle = palette.paper;
							ctx.globalAlpha = 0.94;
							drawRoundedRect(ctx, p.x - nw / 2, p.y - nh / 2, nw, nh, 1.3);
							ctx.fill();
						} else if (node.kind === "ghost") {
							const nw = 5.8;
							const nh = 3;
							ctx.fillStyle = palette.pillGhostFill;
							ctx.strokeStyle = palette.ghostStroke;
							ctx.lineWidth = 0.85;
							ctx.setLineDash([1.6, 1.2]);
							drawRoundedRect(ctx, p.x - nw / 2, p.y - nh / 2, nw, nh, 1.2);
							ctx.fill();
							ctx.stroke();
							ctx.setLineDash([]);
						} else {
							const nw = node.kind === "paper_note" ? 4 : 5;
							const nh = node.kind === "paper_note" ? 2.4 : 2.8;
							ctx.fillStyle =
								node.kind === "paper_note" ? palette.paper : palette.note;
							ctx.globalAlpha = node.kind === "paper_note" ? 0.82 : 0.94;
							drawRoundedRect(ctx, p.x - nw / 2, p.y - nh / 2, nw, nh, 999);
							ctx.fill();
						}
					} else {
						// dual-ring
						if (node.kind === "paper") {
							ctx.beginPath();
							ctx.arc(p.x, p.y, 2.9, 0, Math.PI * 2);
							ctx.strokeStyle = palette.paperRing;
							ctx.lineWidth = 0.85;
							ctx.stroke();

							ctx.beginPath();
							ctx.arc(p.x, p.y, 1.8, 0, Math.PI * 2);
							ctx.fillStyle = palette.paper;
							ctx.globalAlpha = 0.96;
							ctx.fill();
						} else if (node.kind === "ghost") {
							ctx.beginPath();
							ctx.arc(p.x, p.y, 2.2, 0, Math.PI * 2);
							ctx.fillStyle = palette.sidebar;
							ctx.strokeStyle = palette.ghostStroke;
							ctx.lineWidth = 0.85;
							ctx.setLineDash([1.5, 1.2]);
							ctx.fill();
							ctx.stroke();
							ctx.setLineDash([]);
						} else if (node.kind === "paper_note") {
							ctx.fillStyle = palette.paper;
							ctx.globalAlpha = 0.82;
							ctx.beginPath();
							ctx.arc(p.x, p.y, 1.5, 0, Math.PI * 2);
							ctx.fill();
						} else {
							ctx.fillStyle = palette.note;
							ctx.globalAlpha = 0.94;
							ctx.beginPath();
							ctx.arc(p.x, p.y, 1.9, 0, Math.PI * 2);
							ctx.fill();
						}
					}
					ctx.restore();
				};

				const priorityNodes: GraphNode[] = [];
				for (const node of nodes) {
					if (node.id === focusNodeId || node.id === selectedNodeId) {
						priorityNodes.push(node);
					} else {
						drawNode(node);
					}
				}
				for (const node of priorityNodes) {
					drawNode(node);
				}

				// 3. Live viewport rectangle
				const vpRect = computeMinimapViewportRect(
					projection,
					frame.camera,
					frame.viewport,
					{
						inset: VIEWPORT_INSET,
						minSize: VIEWPORT_MIN_SIZE,
					},
				);
				const isDragging = dragRef.current !== null;

				ctx.save();
				drawRoundedRect(
					ctx,
					vpRect.x,
					vpRect.y,
					vpRect.width,
					vpRect.height,
					3,
				);
				ctx.fillStyle = palette.brand;
				ctx.globalAlpha = isDragging ? 0.16 : palette.isDark ? 0.12 : 0.085;
				ctx.fill();

				ctx.strokeStyle = palette.brand;
				ctx.globalAlpha = isDragging ? 0.9 : palette.isDark ? 0.72 : 0.64;
				ctx.lineWidth = 1.1;
				ctx.stroke();
				ctx.restore();

				ctx.restore();
			},
			[width, height],
		);

		useImperativeHandle(
			ref,
			() => ({
				renderFrame: (frame: GraphMinimapFrame) => {
					lastFrameRef.current = frame;
					paint(frame);
				},
			}),
			[paint],
		);

		useEffect(() => {
			onReady?.();
		}, [onReady]);

		const getPointerLocal = (ev: React.PointerEvent<HTMLCanvasElement>) => {
			const canvas = canvasRef.current;
			if (!canvas) return null;
			const rect = canvas.getBoundingClientRect();
			return {
				mx: ev.clientX - rect.left,
				my: ev.clientY - rect.top,
			};
		};

		const isInsideViewportRect = (mx: number, my: number): boolean => {
			const proj = projectionRef.current;
			const frame = lastFrameRef.current;
			if (!proj || !frame) return false;
			const vpRect = computeMinimapViewportRect(
				proj,
				frame.camera,
				frame.viewport,
				{
					inset: VIEWPORT_INSET,
					minSize: VIEWPORT_MIN_SIZE,
				},
			);
			return (
				mx >= vpRect.x - 2 &&
				mx <= vpRect.x + vpRect.width + 2 &&
				my >= vpRect.y - 2 &&
				my <= vpRect.y + vpRect.height + 2
			);
		};

		const handlePointerDown = (ev: React.PointerEvent<HTMLCanvasElement>) => {
			if (ev.button !== 0) return;
			ev.stopPropagation();
			const canvas = canvasRef.current;
			const proj = projectionRef.current;
			const frame = lastFrameRef.current;
			if (!canvas || !proj || !frame) return;

			const pt = getPointerLocal(ev);
			if (!pt) return;

			canvas.setPointerCapture(ev.pointerId);
			onInteract?.();

			const world = minimapToWorld(proj, pt.mx, pt.my);
			const insideViewport = isInsideViewportRect(pt.mx, pt.my);

			dragRef.current = {
				pointerId: ev.pointerId,
				startMx: pt.mx,
				startMy: pt.my,
				moved: false,
				insideViewport,
				grabOffsetX: insideViewport ? frame.camera.x - world.x : 0,
				grabOffsetY: insideViewport ? frame.camera.y - world.y : 0,
			};

			canvas.style.cursor = "grabbing";
			if (!insideViewport) {
				onNavigate(world.x, world.y, false);
			}
			paint(frame);
		};

		const handlePointerMove = (ev: React.PointerEvent<HTMLCanvasElement>) => {
			const canvas = canvasRef.current;
			const proj = projectionRef.current;
			if (!canvas || !proj) return;

			const pt = getPointerLocal(ev);
			if (!pt) return;

			const drag = dragRef.current;
			if (drag && drag.pointerId === ev.pointerId) {
				if (
					!drag.moved &&
					Math.hypot(pt.mx - drag.startMx, pt.my - drag.startMy) > 2
				) {
					drag.moved = true;
				}
				if (drag.moved || !drag.insideViewport) {
					const world = minimapToWorld(proj, pt.mx, pt.my);
					onNavigate(
						world.x + drag.grabOffsetX,
						world.y + drag.grabOffsetY,
						true,
					);
				}
				return;
			}

			canvas.style.cursor = isInsideViewportRect(pt.mx, pt.my)
				? "grab"
				: "pointer";
		};

		const handlePointerUp = (ev: React.PointerEvent<HTMLCanvasElement>) => {
			const canvas = canvasRef.current;
			if (canvas?.hasPointerCapture(ev.pointerId)) {
				canvas.releasePointerCapture(ev.pointerId);
			}

			const drag = dragRef.current;
			const proj = projectionRef.current;
			const pt = getPointerLocal(ev);
			dragRef.current = null;

			if (
				ev.type !== "pointercancel" &&
				drag &&
				!drag.moved &&
				drag.insideViewport &&
				proj &&
				pt
			) {
				const world = minimapToWorld(proj, pt.mx, pt.my);
				onNavigate(world.x, world.y, false);
			}

			if (canvas && pt) {
				canvas.style.cursor = isInsideViewportRect(pt.mx, pt.my)
					? "grab"
					: "pointer";
			}
			if (lastFrameRef.current) {
				paint(lastFrameRef.current);
			}
		};

		const label = t("sidebarGraph.minimap");

		return (
			<section
				aria-label={label}
				style={{ width, height }}
				className={cn(
					"apple-glass-dock overflow-hidden rounded-[10px]",
					className,
				)}
			>
				<canvas
					ref={canvasRef}
					aria-label={label}
					style={{ width, height }}
					className="block h-full w-full cursor-pointer touch-none select-none"
					onPointerDown={handlePointerDown}
					onPointerMove={handlePointerMove}
					onPointerUp={handlePointerUp}
					onPointerCancel={handlePointerUp}
				/>
			</section>
		);
	},
);
