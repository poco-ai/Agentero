import {
	type KeyboardEvent,
	type PointerEvent,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import type { Region } from "@/lib/writing/method-figure/ledger";
import {
	adjustRegion,
	center,
	finishRegion,
	type Point,
	regionLimit,
	relativePoint,
} from "@/lib/writing/method-figure/selection";

// Preserve the user's point of interest while resizing the image in its scrollport.
function recenter(box: HTMLDivElement | null, point: Point) {
	const image = box?.querySelector("img");
	if (!box || !image) return;
	const frame = box.getBoundingClientRect();
	const rect = image.getBoundingClientRect();
	box.scrollBy({
		left: rect.left + point.x * rect.width - frame.left - frame.width / 2,
		top: rect.top + point.y * rect.height - frame.top - frame.height / 2,
	});
}

export function useFigureSelection(
	id: string | undefined,
	regions: Region[],
	update: (regions: Region[]) => void,
	busy: boolean,
	edits?: Region[],
) {
	const [open, setOpen] = useState(false);
	const [compare, setCompare] = useState(false);
	const [split, setSplit] = useState(50);
	const [zoom, setZoom] = useState(1);
	const viewport = useRef<HTMLDivElement>(null);
	const anchor = useRef<Point>(undefined);
	const [inspect, setInspect] = useState(0);
	useLayoutEffect(() => {
		if (zoom > 1 && anchor.current) recenter(viewport.current, anchor.current);
		anchor.current = undefined;
	}, [zoom]);
	function compareAt(index: number) {
		setInspect(index);
		const region = edits?.[index];
		const point = region ? center(region) : { x: 0.5, y: 0.5 };
		setSplit(Math.round(point.x * 1000) / 10);
		if (zoom > 1) recenter(viewport.current, point);
	}
	const [tool, setTool] = useState<Region["kind"]>("box");
	const [active, select] = useState<number>();
	const [draft, setDraft] = useState<Region>();
	const [undo, setUndo] = useState<Region[][]>([]);
	const [redo, setRedo] = useState<Region[][]>([]);
	const input = useRef<HTMLTextAreaElement>(null);
	const tray = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		if (active == null || !open || compare) return;
		tray.current?.children
			.item(active)
			?.scrollIntoView({ block: "nearest", inline: "nearest" });
	}, [active, open, compare]);
	const gesture = useRef<{
		id: number;
		start: Point;
		region: Region;
		index?: number;
		corner?: number;
	}>(undefined);
	const current = useRef(id);
	useEffect(() => {
		if (current.current === id) return;
		current.current = id;
		gesture.current = undefined;
		select(regions.length ? 0 : undefined);
		setDraft(undefined);
		setUndo([]);
		setRedo([]);
		setCompare(false);
		setInspect(0);
		setSplit(50);
	}, [id, regions.length]);

	const focus = (index?: number) => {
		select(index);
		setCompare(false);
		requestAnimationFrame(() => input.current?.focus({ preventScroll: true }));
	};
	const visit = (index: number) => {
		focus(index);
		if (zoom > 1 && regions[index])
			recenter(viewport.current, center(regions[index]));
	};
	const commit = (next: Region[], index?: number) => {
		setUndo((stack) => [...stack.slice(-29), regions]);
		setRedo([]);
		update(next);
		focus(index);
	};
	const history = (back: boolean) => {
		const stack = back ? undo : redo;
		const next = stack.at(-1);
		if (!next || busy || compare) return;
		(back ? setUndo : setRedo)(stack.slice(0, -1));
		(back ? setRedo : setUndo)((s) => [...s, regions]);
		update(next);
		focus(next.length ? next.length - 1 : undefined);
	};
	const change = (note: string) => {
		if (active == null || busy || compare) return;
		setRedo([]);
		update(regions.map((r, i) => (i === active ? { ...r, note } : r)));
	};
	function point(e: PointerEvent<SVGSVGElement>) {
		return relativePoint(e, e.currentTarget.getBoundingClientRect());
	}
	function extend(e: PointerEvent<SVGSVGElement>) {
		const g = gesture.current;
		if (!g || g.id !== e.pointerId) return;
		const p = point(e);
		if (g.index != null) return adjustRegion(g.region, g.start, p, g.corner);
		const previous = g.region.points;
		const points =
			g.region.kind === "box"
				? [g.start, p]
				: [
						...(previous.length >= 1024
							? previous.filter((_, i) => i % 2 === 0)
							: previous),
						p,
					];
		g.region = { ...g.region, points };
		return g.region;
	}
	function reset() {
		gesture.current = undefined;
		setDraft(undefined);
	}
	const drawing = {
		onPointerDown(e: PointerEvent<SVGSVGElement>) {
			if (busy || compare || !e.isPrimary || e.button !== 0 || gesture.current)
				return;
			const target = e.target as SVGElement;
			const index =
				target.dataset.region === undefined
					? undefined
					: Number(target.dataset.region);
			if (index == null && regions.length >= regionLimit) return;
			e.preventDefault();
			e.currentTarget.setPointerCapture(e.pointerId);
			const start = point(e);
			const region: Region =
				index == null
					? { id: crypto.randomUUID(), kind: tool, points: [start], note: "" }
					: regions[index];
			const corner =
				target.dataset.corner === undefined
					? undefined
					: Number(target.dataset.corner);
			gesture.current = { id: e.pointerId, start, region, index, corner };
			if (index != null) select(index);
			setDraft(region);
		},
		onPointerMove(e: PointerEvent<SVGSVGElement>) {
			const next = extend(e);
			if (next) setDraft(next);
		},
		onPointerUp(e: PointerEvent<SVGSVGElement>) {
			const g = gesture.current;
			if (!g || g.id !== e.pointerId) return;
			const next = extend(e);
			reset();
			if (busy || compare || !next) return;
			const rect = e.currentTarget.getBoundingClientRect();
			if (g.index != null) {
				const p = point(e);
				if (
					Math.hypot(
						(p.x - g.start.x) * rect.width,
						(p.y - g.start.y) * rect.height,
					) < 2 ||
					finishRegion(next, rect) !== next
				) {
					focus(g.index);
					return;
				}
				commit(
					regions.map((r, i) => (i === g.index ? next : r)),
					g.index,
				);
			} else {
				const r = finishRegion(next, rect);
				if (r) commit([...regions, r], regions.length);
			}
		},
		onLostPointerCapture: reset,
		onPointerCancel: reset,
	};
	function shortcut(e: KeyboardEvent<HTMLElement>) {
		const typing =
			e.target instanceof HTMLTextAreaElement ||
			e.target instanceof HTMLInputElement;
		if (e.nativeEvent.isComposing || busy || compare || e.defaultPrevented)
			return;
		if (typing && (e.target as HTMLInputElement).value) return;
		if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
			e.preventDefault();
			history(!e.shiftKey);
		} else if (typing) return;
		else if ((e.key === "Delete" || e.key === "Backspace") && active != null) {
			e.preventDefault();
			commit(regions.filter((_, i) => i !== active));
		} else if (
			!e.metaKey &&
			!e.ctrlKey &&
			!e.altKey &&
			(e.key === "b" || e.key === "l")
		)
			setTool(e.key === "b" ? "box" : "lasso");
	}
	return {
		open,
		setOpen: (value: boolean) => {
			setOpen(value);
			reset();
			setCompare(false);
			if (!value) {
				setZoom(1);
				setSplit(50);
			}
		},
		active,
		focus,
		visit,
		tray,
		input,
		drawing,
		marks: draft
			? regions.some((r) => r.id === draft.id)
				? regions.map((r) => (r.id === draft.id ? draft : r))
				: [...regions, draft]
			: regions,
		split,
		setSplit,
		inspect,
		compareAt,
		viewport,
		tool,
		setTool,
		change,
		compare,
		setCompare: (on: boolean) => {
			if (on) compareAt(0);
			setCompare(on);
		},
		zoom,
		setZoom: (value: number) => {
			const box = viewport.current;
			const image = box?.querySelector("img");
			const selected = compare
				? edits?.[inspect]
				: active == null
					? undefined
					: regions[active];
			if (selected) anchor.current = center(selected);
			else if (image && box) {
				const { x, y, width, height } = box.getBoundingClientRect();
				anchor.current = relativePoint(
					{ clientX: x + width / 2, clientY: y + height / 2 },
					image.getBoundingClientRect(),
				);
			}
			setZoom(value);
		},
		shortcut,
		reuse: () => {
			if (busy || compare || !edits?.length || regions.length) return;
			commit(
				edits.map((r) => ({ ...r, note: "" })),
				0,
			);
			if (zoom > 1) recenter(viewport.current, center(edits[0]));
		},
		remove: (index?: number) =>
			commit(index === undefined ? [] : regions.filter((_, i) => i !== index)),
		undo: () => history(true),
		redo: () => history(false),
		canUndo: !compare && !!undo.length,
		canRedo: !compare && !!redo.length,
	};
}
