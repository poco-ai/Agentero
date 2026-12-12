import { Minus, Plus, Scan } from "lucide-react";
import { animate, useReducedMotion } from "motion/react";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type { SimilarityPaper } from "@/lib/core/bindings";
import type { SimNodeState } from "@/lib/graph";
import {
	colorScale,
	layout,
	type PaperNetwork,
	paperLabel,
	radius,
	yearColor,
} from "./model";

type Camera = { x: number; y: number; zoom: number };
const home = { x: 0, y: 0, zoom: 1 };
function zoomAt(cam: Camera, by: number, x = 0, y = 0) {
	const zoom = Math.min(6, Math.max(0.35, cam.zoom * by));
	return {
		x: x - ((x - cam.x) * zoom) / cam.zoom,
		y: y - ((y - cam.y) * zoom) / cam.zoom,
		zoom,
	};
}
type Props = {
	graph: PaperNetwork;
	origin: string;
	selected: string;
	path: string[];
	onSelect: (id: string) => void;
	onOpen: (p: SimilarityPaper) => void;
};

export function PaperMap({
	graph,
	origin,
	selected,
	path,
	onSelect,
	onOpen,
}: Props) {
	const { t } = useTranslation("sidebar");
	const area = useRef<HTMLDivElement>(null);
	const [size, setSize] = useState({ w: 640, h: 480 });
	const [camera, setCamera] = useState(home);
	const reduced = useReducedMotion();
	const tween = useRef<{ stop: () => void } | null>(null);
	const moveCamera = (target: Camera) => {
		tween.current?.stop();
		if (reduced) {
			setCamera(target);
			return;
		}
		tween.current = animate(0, 1, {
			type: "spring",
			duration: 0.3,
			bounce: 0,
			onUpdate: (v) =>
				setCamera({
					x: camera.x + (target.x - camera.x) * v,
					y: camera.y + (target.y - camera.y) * v,
					zoom: camera.zoom + (target.zoom - camera.zoom) * v,
				}),
		});
	};
	const [hover, setHover] = useState<string>();
	const saved = useRef(new Map<string, SimNodeState>());
	const [positions, setPositions] = useState(new Map<string, SimNodeState>());
	const [bounds, setBounds] = useState(positions);
	const suppressClick = useRef(false);
	const drag = useRef<{
		pointer: number;
		id?: string;
		x: number;
		y: number;
		startX: number;
		startY: number;
		moved: boolean;
	} | null>(null);
	const { color, years } = useMemo(
		() => colorScale(graph.nodes),
		[graph.nodes],
	);
	useLayoutEffect(() => {
		const el = area.current;
		if (!el) return;
		const obs = new ResizeObserver(([entry]) => {
			if (entry.contentRect.width && entry.contentRect.height)
				setSize({ w: entry.contentRect.width, h: entry.contentRect.height });
		});
		obs.observe(el);
		const wheel = (e: WheelEvent) => {
			e.preventDefault();
			tween.current?.stop();
			const box = el.getBoundingClientRect();
			if (
				e.ctrlKey ||
				e.metaKey ||
				e.deltaMode !== 0 ||
				Math.abs(e.deltaY) >= 50
			) {
				setCamera((c) =>
					zoomAt(
						c,
						Math.exp(-e.deltaY * (e.ctrlKey ? 0.012 : 0.002)),
						e.clientX - box.left - box.width / 2,
						e.clientY - box.top - box.height / 2,
					),
				);
			} else setCamera((c) => ({ ...c, x: c.x - e.deltaX, y: c.y - e.deltaY }));
		};
		el.addEventListener("wheel", wheel, { passive: false });
		return () => {
			tween.current?.stop();
			obs.disconnect();
			el.removeEventListener("wheel", wheel);
		};
	}, []);
	// Settle off-screen. Selecting a node changes only the emphasis, never its location.
	useLayoutEffect(() => {
		const next = layout(graph, origin, saved.current);
		saved.current = next;
		setPositions(next);
		setBounds(next);
	}, [graph, origin]);
	const frame = useMemo(() => {
		const pts = [...bounds.values()];
		const xs = pts.map((p) => p.x),
			ys = pts.map((p) => p.y);
		const left = Math.min(0, ...xs),
			right = Math.max(0, ...xs),
			top = Math.min(0, ...ys),
			bottom = Math.max(0, ...ys);
		return {
			x: (left + right) / 2,
			y: (top + bottom) / 2,
			k: Math.max(
				0.05,
				Math.min(
					1.45,
					(size.w - 50) / (right - left + 106),
					(size.h - 50) / (bottom - top + 104),
				),
			),
		};
	}, [bounds, size]);
	const k = frame.k * camera.zoom;
	const screen = new Map(
		graph.nodes.map((p) => {
			const pos = positions.get(p.id);
			return [
				p.id,
				{
					x: ((pos?.x ?? 0) - frame.x) * k + size.w / 2 + camera.x,
					y: ((pos?.y ?? 0) - frame.y) * k + size.h / 2 + camera.y,
					r: Math.max(4, radius(p) * k),
				},
			];
		}),
	);
	const points = [...screen.values()];
	const priority = (p: SimilarityPaper) =>
		p.id === hover
			? 5
			: p.id === selected
				? 4
				: p.id === origin
					? 3
					: path.includes(p.id)
						? 2
						: 1;
	const ordered = [...graph.nodes].sort(
		(a, b) => priority(b) - priority(a) || radius(b) - radius(a),
	);
	const labels = new Map<string, number>();
	const boxes: { x: number; y: number; width: number }[] = [];
	for (const p of ordered) {
		const point = screen.get(p.id);
		if (!point) continue;
		const { x, y, r } = point;
		const width = paperLabel(p).length * 6.6 + 9;
		if (priority(p) === 1 && r < 7) continue;
		for (const cy of [y + r + 12, y - r - 12, y]) {
			if (cy === y && priority(p) === 1) continue;
			if (cy < 9 || cy > size.h - 9 || x < width / 2 || x > size.w - width / 2)
				continue;
			if (
				boxes.some(
					(box) =>
						Math.abs(x - box.x) < (box.width + width) / 2 &&
						Math.abs(cy - box.y) < 17,
				)
			)
				continue;
			if (
				priority(p) === 1 &&
				points.some(
					(b) =>
						b !== point &&
						Math.abs(cy - b.y) < b.r + 7 &&
						Math.abs(x - b.x) < width / 2 + b.r,
				)
			)
				continue;
			boxes.push({ x, y: cy, width });
			labels.set(p.id, cy);
			break;
		}
	}
	const highlighted = (a: string, b: string) =>
		path.some((id, i) => id === a && (path[i - 1] === b || path[i + 1] === b));
	const end = () => {
		drag.current = null;
	};
	return (
		<div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
			<div
				ref={area}
				className="relative min-h-0 flex-1 cursor-grab touch-none overflow-hidden select-none active:cursor-grabbing"
				onPointerDown={(e) => {
					if (e.button !== 0 || !e.isPrimary) return;
					const el = (e.target as Element).closest<HTMLElement>("[data-paper]");
					const id = el?.dataset.paper;
					const p = id ? positions.get(id) : null;
					tween.current?.stop();
					suppressClick.current = false;
					drag.current = {
						id,
						pointer: e.pointerId,
						x: e.clientX,
						y: e.clientY,
						startX: p?.x ?? camera.x,
						startY: p?.y ?? camera.y,
						moved: false,
					};
					(el ?? e.currentTarget).setPointerCapture(e.pointerId);
				}}
				onPointerMove={(e) => {
					const d = drag.current;
					if (!d || d.pointer !== e.pointerId) return;
					const dx = e.clientX - d.x,
						dy = e.clientY - d.y;
					if (!d.moved && Math.hypot(dx, dy) < 4) return;
					d.moved = true;
					if (d.id) {
						const p = positions.get(d.id);
						if (!p) return;
						const moved = { ...p, x: d.startX + dx / k, y: d.startY + dy / k };
						saved.current = new Map(saved.current).set(d.id, moved);
						setPositions(saved.current);
					} else
						setCamera((c) => ({ ...c, x: d.startX + dx, y: d.startY + dy }));
				}}
				onPointerUp={(e) => {
					const d = drag.current;
					if (d?.pointer === e.pointerId) {
						suppressClick.current = !!d.moved;
						end();
					}
				}}
				onPointerCancel={end}
			>
				<svg
					aria-hidden="true"
					className="pointer-events-none absolute inset-0 size-full"
				>
					{[false, true].map((active) =>
						graph.edges.map((e) => {
							if (active !== highlighted(e.source, e.target)) return null;
							const a = screen.get(e.source),
								b = screen.get(e.target);
							if (!a || !b) return null;
							return (
								<line
									key={JSON.stringify([e.source, e.target])}
									x1={a.x}
									y1={a.y}
									x2={b.x}
									y2={b.y}
									stroke={
										active ? "var(--map-path)" : "var(--muted-foreground)"
									}
									strokeWidth={active ? 3 : 1}
									opacity={
										active
											? 1
											: (path.length > 1 ? 0.55 : 1) *
												(0.085 + 0.58 * Math.sqrt(e.score))
									}
								/>
							);
						}),
					)}
				</svg>
				{graph.nodes.map((p) => {
					const point = screen.get(p.id);
					if (!point) return null;
					const { x, y, r } = point;
					const ring =
						p.id === origin
							? "var(--map-origin)"
							: p.id === selected || p.id === hover || path.includes(p.id)
								? "var(--map-path)"
								: null;
					const labelY = labels.get(p.id);
					return (
						<button
							key={p.id}
							type="button"
							data-paper={p.id}
							aria-label={p.title}
							title={p.title}
							aria-pressed={p.id === selected}
							className="absolute grid cursor-pointer active:opacity-80 place-items-center rounded-full outline-offset-2 focus-visible:outline-2 focus-visible:outline-ring"
							style={{
								left: x,
								top: y,
								transform: "translate(-50%,-50%)",
								width: Math.max(18, r * 2),
								height: Math.max(18, r * 2),
								zIndex: priority(p),
							}}
							onFocus={() => setHover(p.id)}
							onBlur={() => setHover(undefined)}
							onPointerEnter={() => setHover(p.id)}
							onPointerLeave={() => setHover(undefined)}
							onClick={(e) => {
								if (!suppressClick.current || !e.detail) onSelect(p.id);
								end();
							}}
							onDoubleClick={() => onOpen(p)}
						>
							<span
								className="block shrink-0 rounded-full border border-background/70 motion-safe:transition-shadow"
								style={{
									background: color(p),
									opacity: path.length > 1 && priority(p) === 1 ? 0.6 : 1,
									width: r * 2,
									height: r * 2,
									outline: ring
										? `${p.id === origin ? "3px" : "2px"} solid ${ring}`
										: undefined,
									outlineOffset: 1,
									boxShadow:
										p.id === selected
											? "0 2px 12px color-mix(in oklab, var(--foreground) 18%, transparent)"
											: undefined,
									borderStyle: p.external ? "dashed" : "solid",
									borderWidth: p.external ? 2 : 1,
								}}
							/>
							{labelY !== undefined && (
								<span
									className="pointer-events-none absolute left-1/2 whitespace-nowrap text-[11px] text-foreground"
									style={{
										top: "50%",
										transform: `translate(-50%,calc(-50% + ${labelY - y}px))`,
										fontWeight: priority(p) > 1 ? 600 : 450,
										textShadow:
											"0 0 2px var(--background), 0 0 3px var(--background), 0 0 3px var(--background)",
									}}
								>
									{paperLabel(p)}
								</span>
							)}
						</button>
					);
				})}
			</div>
			<div className="flex shrink-0 flex-wrap items-center justify-between gap-2 p-3 text-muted-foreground text-xs">
				<div className="flex items-center gap-0.5 rounded-lg border bg-background/95 p-0.5 shadow-xs">
					<Button
						variant="ghost"
						size="icon-xs"
						aria-label={t("papersLibrary.map.zoomOut")}
						onClick={() => moveCamera(zoomAt(camera, 1 / 1.25))}
					>
						<Minus />
					</Button>
					<button
						type="button"
						className="w-11 tabular-nums"
						onClick={() => moveCamera(home)}
					>
						{Math.round(camera.zoom * 100)}%
					</button>
					<Button
						variant="ghost"
						size="icon-xs"
						aria-label={t("papersLibrary.map.zoomIn")}
						onClick={() => moveCamera(zoomAt(camera, 1.25))}
					>
						<Plus />
					</Button>
					<Button
						variant="ghost"
						size="icon-xs"
						title={t("papersLibrary.map.fit")}
						aria-label={t("papersLibrary.map.fit")}
						onClick={() => {
							moveCamera(home);
							const next = layout(graph, origin, new Map());
							saved.current = next;
							setPositions(next);
							setBounds(next);
						}}
					>
						<Scan />
					</Button>
				</div>
				<div className="flex items-center gap-1.5">
					<span className="flex items-center gap-0.5" aria-hidden>
						{[5, 9, 14].map((s) => (
							<span
								key={s}
								className="rounded-full"
								style={{ width: s, height: s, background: yearColor(0.5) }}
							/>
						))}
					</span>
					{t("papersLibrary.map.cited")}
					{years.length > 1 && (
						<>
							<span className="ml-2">{years[0]}</span>
							<span
								className="h-2 w-20 rounded-sm"
								style={{
									background:
										"linear-gradient(90deg in oklab, var(--map-old), var(--map-new))",
								}}
							/>
							{years.at(-1)}
						</>
					)}
				</div>
			</div>
		</div>
	);
}
