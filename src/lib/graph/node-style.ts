/**
 * Graph node visual style persistence and pure shape/hit-test/arrow geometry
 * helpers shared by Canvas rendering, hit testing, and unit tests.
 */

import { createStore } from "zustand/vanilla";
import { computeNodeRadius } from "./layout";
import { nodeCanvasLabel } from "./model";
import {
	GRAPH_NODE_STYLES,
	type GraphNode,
	type GraphNodeStyle,
	type GraphSizeBy,
	type Point2D,
} from "./types";

export const DEFAULT_GRAPH_NODE_STYLE: GraphNodeStyle = "dual-ring";
export const GRAPH_NODE_STYLE_STORAGE_KEY = "agentero-graph-node-style-v1";

const VALID_NODE_STYLE_SET = new Set<string>(GRAPH_NODE_STYLES);

export function isGraphNodeStyle(value: unknown): value is GraphNodeStyle {
	return typeof value === "string" && VALID_NODE_STYLE_SET.has(value);
}

function defaultStorage(): Storage | null {
	try {
		return typeof localStorage === "undefined" ? null : localStorage;
	} catch {
		return null;
	}
}

/**
 * Parse a persisted style string (plain or JSON-quoted) into a valid
 * `GraphNodeStyle`, falling back to `DEFAULT_GRAPH_NODE_STYLE`.
 */
export function parseGraphNodeStyle(raw: string | null): GraphNodeStyle {
	if (raw === null) return DEFAULT_GRAPH_NODE_STYLE;
	const trimmed = raw.trim();
	if (isGraphNodeStyle(trimmed)) return trimmed;
	try {
		const parsed: unknown = JSON.parse(trimmed);
		return isGraphNodeStyle(parsed) ? parsed : DEFAULT_GRAPH_NODE_STYLE;
	} catch {
		return DEFAULT_GRAPH_NODE_STYLE;
	}
}

export function readGraphNodeStyle(
	storage: Pick<Storage, "getItem"> | null = defaultStorage(),
): GraphNodeStyle {
	if (!storage) return DEFAULT_GRAPH_NODE_STYLE;
	try {
		return parseGraphNodeStyle(storage.getItem(GRAPH_NODE_STYLE_STORAGE_KEY));
	} catch {
		return DEFAULT_GRAPH_NODE_STYLE;
	}
}

export function writeGraphNodeStyle(
	style: GraphNodeStyle,
	storage: Pick<Storage, "setItem"> | null = defaultStorage(),
): GraphNodeStyle {
	const normalized = isGraphNodeStyle(style) ? style : DEFAULT_GRAPH_NODE_STYLE;
	if (storage) {
		try {
			storage.setItem(GRAPH_NODE_STYLE_STORAGE_KEY, normalized);
		} catch {
			/* Keep in-memory state usable if storage quota or access fails. */
		}
	}
	return normalized;
}

type GraphNodeStyleStoreState = {
	nodeStyle: GraphNodeStyle;
};

export const graphNodeStyleStore = createStore<GraphNodeStyleStoreState>(
	() => ({
		nodeStyle: readGraphNodeStyle(),
	}),
);

export function setGraphNodeStyle(style: GraphNodeStyle): GraphNodeStyle {
	const current = graphNodeStyleStore.getState().nodeStyle;
	const written = writeGraphNodeStyle(style);
	if (current !== written) {
		graphNodeStyleStore.setState({ nodeStyle: written });
	}
	return written;
}

export function reloadGraphNodeStyle(
	storage: Pick<Storage, "getItem"> | null = defaultStorage(),
): GraphNodeStyle {
	const next = readGraphNodeStyle(storage);
	const current = graphNodeStyleStore.getState().nodeStyle;
	if (current !== next) {
		graphNodeStyleStore.setState({ nodeStyle: next });
	}
	return next;
}

if (
	typeof window !== "undefined" &&
	typeof window.addEventListener === "function"
) {
	window.addEventListener("storage", (event) => {
		if (event.key === GRAPH_NODE_STYLE_STORAGE_KEY || event.key === null) {
			reloadGraphNodeStyle();
		}
	});
}

// ============================================================================
// Pure Label, Pill Bounds, Shape Hit-Testing & Arrow Geometry Helpers
// ============================================================================

export interface NodeLabelParts {
	label: string;
	yearSuffix: string | null;
}

/**
 * Split a node's display label and year suffix cleanly without duplicating
 * `'YY` when `nodeCanvasLabel` already fell back to `"Surname 'YY"`.
 */
export function nodeLabelParts(
	node: GraphNode,
	nodeStyle: GraphNodeStyle,
): NodeLabelParts {
	const rawLabel = nodeCanvasLabel(node);
	if (node.kind !== "paper" && node.kind !== "ghost") {
		return { label: rawLabel, yearSuffix: null };
	}
	if (node.year === null || !Number.isFinite(node.year)) {
		return { label: rawLabel, yearSuffix: null };
	}

	const shortYear = `'${String(node.year).slice(-2)}`;
	const yearSuffix =
		nodeStyle === "editorial-mono" ? String(node.year) : shortYear;

	// Avoid "Vaswani '17 '17" when nodeCanvasLabel already appended the short year
	const trailingShortYear = ` ${shortYear}`;
	if (
		rawLabel.endsWith(trailingShortYear) &&
		rawLabel.length > trailingShortYear.length
	) {
		return {
			label: rawLabel.slice(0, -trailingShortYear.length).trimEnd(),
			yearSuffix,
		};
	}

	return { label: rawLabel, yearSuffix };
}

export type MeasureTextFn = (text: string, role: "label" | "year") => number;

/**
 * Deterministic fallback text-width estimator used in headless/test runs or
 * before Canvas 2D text measurement is available.
 */
export function estimateTextWidth(text: string, fontSize: number): number {
	let width = 0;
	for (const ch of text) {
		const code = ch.codePointAt(0) ?? 0;
		if (code > 0x2e7f) {
			// CJK / full-width glyphs
			width += fontSize * 0.98;
		} else if (
			ch === " " ||
			ch === "'" ||
			ch === "." ||
			ch === "i" ||
			ch === "l"
		) {
			width += fontSize * 0.34;
		} else {
			width += fontSize * 0.58;
		}
	}
	return width;
}

export interface PillMetrics {
	width: number;
	height: number;
	halfW: number;
	halfH: number;
	radius: number;
	label: string;
	yearSuffix: string | null;
	labelWidth: number;
	yearWidth: number;
	padX: number;
	iconWidth: number;
	yearGap: number;
}

/**
 * Compute screen-space pill dimensions for `compact-pill` nodes.
 */
export function computePillMetrics(
	node: GraphNode,
	nodeStyle: GraphNodeStyle,
	zoom: number,
	measureText?: MeasureTextFn,
): PillMetrics {
	const { label, yearSuffix } = nodeLabelParts(
		node,
		nodeStyle === "editorial-mono" ? "compact-pill" : nodeStyle,
	);
	const isPaper = node.kind === "paper" || node.kind === "ghost";
	const padX = 8;
	const iconWidth = 12;
	const yearGap = yearSuffix ? 5 : 0;
	const scaleZ = Math.max(0.88, Math.min(1.08, zoom));
	const height = 23 * scaleZ;

	const labelWidth = measureText
		? measureText(label, "label")
		: estimateTextWidth(label, 10.5);
	const yearWidth = yearSuffix
		? measureText
			? measureText(yearSuffix, "year")
			: estimateTextWidth(yearSuffix, 9.5)
		: 0;

	const width = Math.max(
		44,
		padX + iconWidth + labelWidth + yearGap + yearWidth + padX,
	);

	return {
		width,
		height,
		halfW: width / 2,
		halfH: height / 2,
		radius: isPaper ? 7 : 999,
		label,
		yearSuffix,
		labelWidth,
		yearWidth,
		padX,
		iconWidth,
		yearGap,
	};
}

export type NodeScreenShape =
	| {
			kind: "circle";
			radius: number;
			coreRadius: number;
			outerRadius: number;
	  }
	| {
			kind: "diamond";
			radius: number;
	  }
	| {
			kind: "pill";
			halfW: number;
			halfH: number;
			scale: number;
			pill: PillMetrics;
	  };

export interface YearSpan {
	minYear: number;
	maxYear: number;
}

/**
 * Compute a chronological year span across visible paper/ghost nodes so
 * `year-bubble` maps older foundational papers to airy cyan/sky and newer
 * papers to deep scholarly cobalt, even in narrow-span vaults.
 */
export function computeYearSpan(nodes: readonly GraphNode[]): YearSpan {
	let minYear = Number.POSITIVE_INFINITY;
	let maxYear = Number.NEGATIVE_INFINITY;
	for (const node of nodes) {
		if (
			(node.kind === "paper" || node.kind === "ghost") &&
			node.year !== null &&
			Number.isFinite(node.year)
		) {
			if (node.year < minYear) minYear = node.year;
			if (node.year > maxYear) maxYear = node.year;
		}
	}
	if (!Number.isFinite(minYear) || !Number.isFinite(maxYear)) {
		return { minYear: 2017, maxYear: 2025 };
	}
	if (maxYear - minYear < 4) {
		return { minYear: maxYear - 4, maxYear };
	}
	return { minYear, maxYear };
}

/**
 * Compute chronological year-gradient bubble color for `year-bubble`:
 * older papers -> airy cyan/sky, newer papers -> deep scholarly cobalt.
 */
export function computeYearBubbleColor(
	year: number | null,
	span: YearSpan,
	isDark: boolean,
	scale?: { old: string; recent: string; unknown: string },
): string {
	const range = Math.max(1, span.maxYear - span.minYear);
	const fallbackYear = span.minYear + range * 0.65;
	const rawT = ((year ?? fallbackYear) - span.minYear) / range;
	const t = Math.max(0, Math.min(1, rawT));
	if (scale)
		return year == null
			? scale.unknown
			: `color-mix(in oklab, ${scale.recent} ${100 * t}%, ${scale.old})`;
	if (isDark) {
		const h = Math.round(198 + t * 38);
		const s = Math.round(48 + t * 34);
		const l = Math.round(74 - t * 14);
		return `hsl(${h}, ${s}%, ${l}%)`;
	}
	const h = Math.round(198 + t * 34);
	const s = Math.round(54 + t * 28);
	const l = Math.round(68 - t * 24);
	return `hsl(${h}, ${s}%, ${l}%)`;
}

export interface ResolveNodeShapeOptions {
	nodeStyle: GraphNodeStyle;
	degree: number;
	sizeBy: GraphSizeBy;
	zoom: number;
	hoverAmount: number;
	isSelected: boolean;
	measureText?: MeasureTextFn;
}

/**
 * Resolve the exact screen-space geometry of a node so rendering, hit-testing,
 * and citation arrowhead placement share one single source of truth.
 */
export function resolveNodeScreenShape(
	node: GraphNode,
	options: ResolveNodeShapeOptions,
): NodeScreenShape {
	const {
		nodeStyle,
		degree,
		sizeBy,
		zoom,
		hoverAmount,
		isSelected,
		measureText,
	} = options;

	if (nodeStyle === "compact-pill") {
		const pill = computePillMetrics(node, nodeStyle, zoom, measureText);
		const scale = 1 + hoverAmount * 0.05;
		return {
			kind: "pill",
			halfW: pill.halfW * scale,
			halfH: pill.halfH * scale,
			scale,
			pill,
		};
	}

	const z = Math.max(0.75, Math.min(1.25, zoom));
	const lift = 1 + hoverAmount * 0.12 + (isSelected ? 0.08 : 0);

	const baseR = computeNodeRadius(node, degree, sizeBy);
	const paperSizeFactor = Math.max(0, Math.min(1, (baseR - 13) / 9));

	if (nodeStyle === "year-bubble") {
		if (node.kind === "paper") {
			const radius = (7.4 + paperSizeFactor * 4.8) * z * lift;
			return {
				kind: "circle",
				radius,
				coreRadius: radius,
				outerRadius: radius,
			};
		}
		if (node.kind === "ghost") {
			const coCiteBoost = Math.min(
				1.2,
				Math.max(0, node.coCitedBy.length - 2) * 0.35,
			);
			const radius = (7.4 + coCiteBoost) * z * lift;
			return {
				kind: "circle",
				radius,
				coreRadius: radius,
				outerRadius: radius,
			};
		}
		const noteBoost = Math.min(1.8, degree * 0.25);
		const radius =
			(node.kind === "paper_note" ? 4.6 : 6.2 + noteBoost) * z * lift;
		return { kind: "diamond", radius };
	}

	if (nodeStyle === "editorial-mono") {
		if (node.kind === "paper") {
			const radius = (9.2 + paperSizeFactor * 2.4) * z * lift;
			return { kind: "diamond", radius };
		}
		if (node.kind === "ghost") {
			const radius = 8.5 * z * lift;
			return { kind: "diamond", radius };
		}
		const noteBoost = Math.min(1.8, degree * 0.25);
		const radius =
			(node.kind === "paper_note" ? 3.8 : 5.4 + noteBoost) * z * lift;
		return {
			kind: "circle",
			radius,
			coreRadius: radius,
			outerRadius: radius,
		};
	}

	// dual-ring: light, delicate dots with balanced outer visual size across
	// Note, Paper (outer ring), and Ghost.
	if (node.kind === "paper") {
		const outerRadius = (5.8 + paperSizeFactor * 1.1) * z * lift;
		const coreRadius = outerRadius * 0.55;
		return {
			kind: "circle",
			radius: outerRadius,
			coreRadius,
			outerRadius,
		};
	}
	if (node.kind === "ghost") {
		const coCiteBoost = Math.min(
			0.8,
			Math.max(0, node.coCitedBy.length - 2) * 0.25,
		);
		const radius = (5.8 + coCiteBoost) * z * lift;
		return {
			kind: "circle",
			radius,
			coreRadius: radius,
			outerRadius: radius,
		};
	}
	const noteBoost = Math.min(1.4, degree * 0.22);
	const radius =
		(node.kind === "paper_note" ? 3.6 : 5.0 + noteBoost) * z * lift;
	return {
		kind: "circle",
		radius,
		coreRadius: radius,
		outerRadius: radius,
	};
}

/**
 * Test whether screen coordinate `(sx, sy)` hits a node centered at `(cx, cy)`
 * with the given shape and hit padding.
 */
export function hitTestNodeShape(
	sx: number,
	sy: number,
	cx: number,
	cy: number,
	shape: NodeScreenShape,
	hysteresis = 0,
): boolean {
	const dx = sx - cx;
	const dy = sy - cy;
	if (shape.kind === "pill") {
		const pad = 6 + hysteresis;
		return (
			Math.abs(dx) <= shape.halfW + pad && Math.abs(dy) <= shape.halfH + pad
		);
	}
	const pad = 7 + hysteresis;
	return Math.hypot(dx, dy) <= shape.radius + pad;
}

/** Check if offset `(dx, dy)` from shape center lies inside the padded shape. */
export function isPointInsidePaddedShape(
	dx: number,
	dy: number,
	shape: NodeScreenShape,
	gap: number,
): boolean {
	if (shape.kind === "pill") {
		return (
			Math.abs(dx) <= shape.halfW + gap && Math.abs(dy) <= shape.halfH + gap
		);
	}
	if (shape.kind === "diamond") {
		// Soft rounded diamond is slightly fuller than a pure L1 diamond
		const bound = (shape.radius + gap) * 1.06;
		return Math.abs(dx) + Math.abs(dy) <= bound;
	}
	const r = shape.radius + gap;
	return dx * dx + dy * dy <= r * r;
}

export interface ArrowEndpoint {
	t: number;
	x: number;
	y: number;
	angle: number;
}

/**
 * Solve the quadratic Bézier point `P(t)` where an incoming directed citation
 * edge meets the exterior boundary of `targetShape` (plus `gap` pixels), so
 * arrowheads sit cleanly outside circles, diamonds, and wide pills alike.
 */
export function solveEdgeArrowEndpoint(
	a: Point2D,
	control: Point2D,
	b: Point2D,
	targetShape: NodeScreenShape,
	gap = 3.5,
): ArrowEndpoint | null {
	const evalPoint = (t: number): Point2D => {
		const mt = 1 - t;
		return {
			x: mt * mt * a.x + 2 * mt * t * control.x + t * t * b.x,
			y: mt * mt * a.y + 2 * mt * t * control.y + t * t * b.y,
		};
	};

	const startT = 0.15;
	const startP = evalPoint(startT);
	if (
		isPointInsidePaddedShape(startP.x - b.x, startP.y - b.y, targetShape, gap)
	) {
		return null;
	}

	let lo = startT;
	let hi = 1;
	for (let i = 0; i < 10; i++) {
		const mid = (lo + hi) * 0.5;
		const p = evalPoint(mid);
		if (isPointInsidePaddedShape(p.x - b.x, p.y - b.y, targetShape, gap)) {
			hi = mid;
		} else {
			lo = mid;
		}
	}

	const pt = evalPoint(lo);
	const dtx = 2 * (1 - lo) * (control.x - a.x) + 2 * lo * (b.x - control.x);
	const dty = 2 * (1 - lo) * (control.y - a.y) + 2 * lo * (b.y - control.y);
	const angle = Math.atan2(dty, dtx);

	return {
		t: lo,
		x: pt.x,
		y: pt.y,
		angle,
	};
}
