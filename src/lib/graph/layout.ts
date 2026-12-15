import type {
	ActiveGraph,
	CameraTarget,
	GraphNode,
	GraphNodeStyle,
	GraphScope,
	GraphSizeBy,
	LineageLayoutResult,
	Point2D,
	SimNodeState,
	YearBand,
} from "./types";

/** Deterministic FNV-1a 32-bit string hash for reproducible seeding. */
function hashString(str: string): number {
	let h = 0x811c9dc5;
	for (let i = 0; i < str.length; i++) {
		h ^= str.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return h >>> 0;
}

/**
 * Ensure every node in `nodes` has a deterministic initial simulation state
 * while preserving existing positions of nodes that remain visible.
 */
export function syncSimNodes(
	existing: Map<string, SimNodeState>,
	nodes: readonly { id: string }[],
	focusNodeId: string | null,
): Map<string, SimNodeState> {
	const count = Math.max(1, nodes.length);
	for (let i = 0; i < nodes.length; i++) {
		const node = nodes[i];
		if (!node || existing.has(node.id)) continue;

		if (node.id === focusNodeId) {
			existing.set(node.id, { id: node.id, x: 0, y: 0, vx: 0, vy: 0 });
			continue;
		}

		const h = hashString(node.id);
		const angle = ((h % 3600) / 3600) * Math.PI * 2;
		const ring = 95 + ((h >>> 12) % 3) * 44 + Math.min(80, count * 1.4);
		existing.set(node.id, {
			id: node.id,
			x: Math.cos(angle) * ring,
			y: Math.sin(angle) * ring,
			vx: 0,
			vy: 0,
		});
	}
	return existing;
}

/** Visual base radius (world pixels) for a node given its degree and sizing mode. */
export function computeNodeRadius(
	node: GraphNode,
	degree: number,
	sizeBy: GraphSizeBy,
): number {
	if (node.kind === "paper_note") return 9;
	if (node.kind === "note") {
		return 11 + Math.min(6, degree * 1.15);
	}
	if (node.kind === "ghost") {
		const coCiteBoost = Math.min(
			3,
			Math.max(0, node.coCitedBy.length - 2) * 0.8,
		);
		return 14 + coCiteBoost;
	}
	// Library paper
	if (sizeBy === "citations") {
		const cites = node.citationCount ?? 0;
		const logC = Math.log10(Math.max(10, cites));
		return 13 + Math.min(9, Math.max(0, (logC - 1) * 2.4));
	}
	return 14 + Math.min(7, degree * 1.1);
}

/**
 * Compute deterministic Vertical Citation Lineage positions:
 * - Library & Ghost papers arranged top-to-bottom by publication year
 *   (older foundational papers at top -> newer papers at bottom; unknown year
 *   at the bottom band).
 * - Vault notes & unfolded paper sub-notes placed along a parallel right-hand
 *   semantic track, vertically aligned near the papers they bridge to.
 */
export function computeLineageLayout(
	graph: ActiveGraph,
	focusNodeId: string | null,
	width: number,
	height: number,
): LineageLayoutResult {
	const paperNodes = graph.nodes.filter(
		(n) => n.kind === "paper" || n.kind === "ghost",
	);
	const noteNodes = graph.nodes.filter(
		(n) => n.kind === "note" || n.kind === "paper_note",
	);

	const hasPapers = paperNodes.length > 0;
	const hasNotes = noteNodes.length > 0;
	const targets = new Map<string, Point2D>();
	const yearBands: YearBand[] = [];

	const safeW = Math.max(280, width);
	const safeH = Math.max(280, height);

	// Pure-notes vault fallback: center notes cleanly in a vertical rhythm
	if (!hasPapers) {
		const sortedNotes = [...noteNodes].sort((a, b) => {
			if (a.id === focusNodeId) return -1;
			if (b.id === focusNodeId) return 1;
			const degDiff =
				(graph.degreeMap.get(b.id) ?? 0) - (graph.degreeMap.get(a.id) ?? 0);
			if (degDiff !== 0) return degDiff;
			return a.id.localeCompare(b.id);
		});
		const gapY = 56;
		const totalH = Math.max(0, (sortedNotes.length - 1) * gapY);
		sortedNotes.forEach((node, idx) => {
			const zigX = sortedNotes.length > 3 ? (idx % 2 === 0 ? -38 : 38) : 0;
			targets.set(node.id, {
				x: zigX,
				y: -totalH / 2 + idx * gapY,
			});
		});
		return {
			targets,
			yearBands,
			noteTrackX: 0,
			spineX: 0,
			hasNotes,
			hasPapers: false,
		};
	}

	// Collect distinct known years ascending, plus optional null band at bottom
	const knownYears = Array.from(
		new Set(
			paperNodes
				.map((p) => p.year)
				.filter((yr): yr is number => yr !== null && Number.isFinite(yr)),
		),
	).sort((a, b) => a - b);

	const hasUnknownYear = paperNodes.some(
		(p) => p.year === null || !Number.isFinite(p.year),
	);

	const bandKeys: Array<number | null> = [
		...knownYears,
		...(hasUnknownYear ? [null] : []),
	];

	const totalSpanY = Math.max(
		240,
		Math.min(Math.max(safeH - 170, bandKeys.length * 82), bandKeys.length * 98),
	);
	const startY = -totalSpanY / 2 + 12;
	const stepY = bandKeys.length > 1 ? totalSpanY / (bandKeys.length - 1) : 0;

	const spineX = hasNotes ? -Math.min(76, safeW * 0.16) : 0;
	const noteTrackX = Math.min(144, Math.max(98, safeW * 0.28));

	const bandToY = new Map<number | null, number>();
	bandKeys.forEach((yr, idx) => {
		const y = bandKeys.length === 1 ? 0 : startY + idx * stepY;
		bandToY.set(yr, y);
		yearBands.push({
			year: yr,
			label: yr === null ? "—" : String(yr),
			y,
		});
	});

	// Group papers by year band
	const byBand = new Map<number | null, GraphNode[]>();
	for (const p of paperNodes) {
		const key = p.year !== null && Number.isFinite(p.year) ? p.year : null;
		const bucket = byBand.get(key);
		if (bucket) bucket.push(p);
		else byBand.set(key, [p]);
	}

	for (const [bandKey, list] of byBand.entries()) {
		list.sort((a, b) => {
			if (a.id === focusNodeId) return -1;
			if (b.id === focusNodeId) return 1;
			const aScore =
				a.kind === "paper"
					? (a.citationCount ?? 0)
					: a.kind === "ghost"
						? a.coCitedBy.length
						: 0;
			const bScore =
				b.kind === "paper"
					? (b.citationCount ?? 0)
					: b.kind === "ghost"
						? b.coCitedBy.length
						: 0;
			if (bScore !== aScore) return bScore - aScore;
			return a.id.localeCompare(b.id);
		});

		const baseY = bandToY.get(bandKey) ?? 0;
		const maxRowWidth = hasNotes ? safeW * 0.52 : safeW * 0.78;
		const spacing = Math.min(
			112,
			Math.max(72, maxRowWidth / Math.max(1, list.length)),
		);

		list.forEach((paper, idx) => {
			const offset = (idx - (list.length - 1) / 2) * spacing;
			const staggerY = list.length >= 3 ? (idx % 2 === 0 ? -10 : 10) : 0;
			targets.set(paper.id, {
				x: spineX + offset,
				y: baseY + staggerY,
			});
		});
	}

	// Place notes along right-hand semantic track near their bridged papers
	if (hasNotes) {
		const noteIdeal = noteNodes.map((node) => {
			if (node.kind === "paper_note") {
				const parentPos = targets.get(node.parentPaperId);
				if (parentPos) {
					return { node, idealY: parentPos.y + 22 };
				}
			}
			const linkedYs: number[] = [];
			for (const edge of graph.edges) {
				const otherId =
					edge.source === node.id
						? edge.target
						: edge.target === node.id
							? edge.source
							: null;
				if (!otherId) continue;
				const pos = targets.get(otherId);
				if (pos) linkedYs.push(pos.y);
			}
			const avgY =
				linkedYs.length > 0
					? linkedYs.reduce((acc, v) => acc + v, 0) / linkedYs.length
					: 0;
			return { node, idealY: avgY };
		});

		noteIdeal.sort((a, b) => {
			if (Math.abs(a.idealY - b.idealY) > 0.01) return a.idealY - b.idealY;
			return a.node.id.localeCompare(b.node.id);
		});

		const minGap = 54;
		const placedYs: number[] = [];
		for (let i = 0; i < noteIdeal.length; i++) {
			let y = noteIdeal[i]?.idealY ?? 0;
			if (i > 0) {
				const prev = placedYs[i - 1] ?? 0;
				if (y < prev + minGap) {
					y = prev + minGap;
				}
			}
			placedYs.push(y);
		}

		if (placedYs.length > 0) {
			const firstY = placedYs[0] ?? 0;
			const lastY = placedYs[placedYs.length - 1] ?? 0;
			const mid = (firstY + lastY) / 2;
			const shift = Math.max(-44, Math.min(44, -mid * 0.35));

			noteIdeal.forEach((item, idx) => {
				const zigX = noteIdeal.length > 4 && idx % 2 === 1 ? 26 : 0;
				targets.set(item.node.id, {
					x: noteTrackX + zigX,
					y: (placedYs[idx] ?? 0) + shift,
				});
			});
		}
	}

	return {
		targets,
		yearBands,
		noteTrackX,
		spineX,
		hasNotes,
		hasPapers,
	};
}

interface ForceGraph {
	nodes: readonly { id: string }[];
	edges: readonly {
		source: string;
		target: string;
		kind?: string;
		score?: number;
	}[];
}

export interface ForceStepOptions {
	radii?: ReadonlyMap<string, number>;
	scope: GraphScope;
	focusNodeId: string | null;
	draggingNodeId: string | null;
}

/**
 * Advance the calm force-directed layout by one tick.
 * Returns the maximum node velocity so the caller can detect when the graph
 * has settled.
 */
export function stepForceLayout(
	simNodes: Map<string, SimNodeState>,
	graph: ForceGraph,
	options: ForceStepOptions,
): number {
	const { nodes, edges } = graph;
	const nCount = nodes.length;
	if (nCount === 0) return 0;

	const isLarge = nCount > 160;
	const repulsion = options.scope === "global" ? (isLarge ? 2600 : 3600) : 4200;
	const idealLen = options.scope === "global" ? (isLarge ? 86 : 96) : 108;
	const maxRepelDistSq = isLarge ? 320 * 320 : Number.POSITIVE_INFINITY;

	for (let i = 0; i < nCount; i++) {
		const nodeA = nodes[i];
		if (!nodeA) continue;
		const a = simNodes.get(nodeA.id);
		if (!a) continue;

		const isFocus =
			nodeA.id === options.focusNodeId && options.scope === "local";
		const gravity = isFocus ? 0.045 : 0.008;
		a.vx -= a.x * gravity;
		a.vy -= a.y * gravity;

		for (let j = i + 1; j < nCount; j++) {
			const nodeB = nodes[j];
			if (!nodeB) continue;
			const b = simNodes.get(nodeB.id);
			if (!b) continue;

			let dx = b.x - a.x;
			let dy = b.y - a.y;
			let distSq = dx * dx + dy * dy;
			if (distSq > maxRepelDistSq) continue;

			if (distSq < 1) {
				// Deterministic micro-perturbation to break exact overlap
				const angle = ((i * 7 + j * 13) % 36) * (Math.PI / 18);
				dx = Math.cos(angle) * 2;
				dy = Math.sin(angle) * 2;
				distSq = dx * dx + dy * dy;
			}
			const dist = Math.sqrt(distSq);
			const overlap = options.radii
				? (options.radii.get(nodeA.id) ?? 0) +
					(options.radii.get(nodeB.id) ?? 0) +
					24 -
					dist
				: 0;
			const force = repulsion / (distSq + 160) + Math.max(0, overlap) * 0.28;
			const fx = (dx / dist) * force;
			const fy = (dy / dist) * force;
			a.vx -= fx;
			a.vy -= fy;
			b.vx += fx;
			b.vy += fy;
		}
	}

	for (const edge of edges) {
		const a = simNodes.get(edge.source);
		const b = simNodes.get(edge.target);
		if (!a || !b) continue;
		const dx = b.x - a.x;
		const dy = b.y - a.y;
		const dist = Math.max(1, Math.hypot(dx, dy));
		const affinity =
			edge.score === undefined ? undefined : Math.sqrt(edge.score);
		const targetLen =
			affinity !== undefined
				? (options.radii?.get(edge.source) ?? 0) +
					(options.radii?.get(edge.target) ?? 0) +
					42 +
					(1 - affinity) * 115
				: edge.kind === "paper_note_link"
					? 48
					: edge.kind === "bridge"
						? idealLen * 1.05
						: idealLen;
		const stiffness =
			affinity !== undefined
				? 0.008 + 0.048 * affinity
				: edge.kind === "paper_note_link"
					? 0.09
					: 0.028;
		const diff = (dist - targetLen) * stiffness;
		const fx = (dx / dist) * diff;
		const fy = (dy / dist) * diff;
		a.vx += fx;
		a.vy += fy;
		b.vx -= fx;
		b.vy -= fy;
	}

	let maxSpeed = 0;
	for (const node of nodes) {
		const s = simNodes.get(node.id);
		if (!s) continue;
		if (node.id === options.draggingNodeId) {
			s.vx = 0;
			s.vy = 0;
			continue;
		}
		s.vx *= 0.8;
		s.vy *= 0.8;
		const speed = Math.hypot(s.vx, s.vy);
		if (speed > 14) {
			s.vx = (s.vx / speed) * 14;
			s.vy = (s.vy / speed) * 14;
		}
		s.x += s.vx;
		s.y += s.vy;
		if (speed > maxSpeed) maxSpeed = speed;
	}
	return maxSpeed;
}

/**
 * Critically-damped spring interpolation toward lineage targets.
 * Returns the maximum residual motion (distance + velocity) across visible nodes.
 */
export function stepLineageSpring(
	simNodes: Map<string, SimNodeState>,
	graph: ActiveGraph,
	targets: Map<string, Point2D>,
	draggingNodeId: string | null,
	immediate = false,
): number {
	let maxResidual = 0;
	for (const node of graph.nodes) {
		if (node.id === draggingNodeId) continue;
		const s = simNodes.get(node.id);
		const t = targets.get(node.id);
		if (!s || !t) continue;
		if (immediate) {
			s.x = t.x;
			s.y = t.y;
			s.vx = 0;
			s.vy = 0;
			continue;
		}
		const dx = t.x - s.x;
		const dy = t.y - s.y;
		s.vx = (s.vx + dx * 0.16) * 0.62;
		s.vy = (s.vy + dy * 0.16) * 0.62;
		s.x += s.vx;
		s.y += s.vy;
		const residual = Math.hypot(dx, dy) + Math.hypot(s.vx, s.vy);
		if (residual > maxResidual) maxResidual = residual;
	}
	return maxResidual;
}

/** Compute a comfortable camera target that frames all visible nodes. */
export function computeFitCamera(
	graph: ActiveGraph,
	positions: ReadonlyMap<string, Point2D>,
	viewport: {
		width: number;
		height: number;
		inspectorHeight?: number;
		nodeStyle?: GraphNodeStyle;
	},
): CameraTarget {
	if (graph.nodes.length === 0) {
		return { x: 0, y: 0, zoom: 1 };
	}

	const nodePadX = viewport.nodeStyle === "compact-pill" ? 78 : 52;
	const nodePadY = 44;

	let minX = Number.POSITIVE_INFINITY;
	let maxX = Number.NEGATIVE_INFINITY;
	let minY = Number.POSITIVE_INFINITY;
	let maxY = Number.NEGATIVE_INFINITY;

	for (const node of graph.nodes) {
		const pos = positions.get(node.id);
		if (!pos) continue;
		minX = Math.min(minX, pos.x - nodePadX);
		maxX = Math.max(maxX, pos.x + nodePadX);
		minY = Math.min(minY, pos.y - nodePadY);
		maxY = Math.max(maxY, pos.y + nodePadY);
	}

	if (!Number.isFinite(minX)) {
		return { x: 0, y: 0, zoom: 1 };
	}

	const bw = Math.max(140, maxX - minX);
	const bh = Math.max(140, maxY - minY);
	const padTop = 76;
	const padBottom = Math.max(64, (viewport.inspectorHeight ?? 0) + 28);
	const availW = Math.max(160, viewport.width - 56);
	const availH = Math.max(160, viewport.height - padTop - padBottom);
	const zoom = Math.max(
		0.45,
		Math.min(1.22, Math.min(availW / bw, availH / bh)),
	);

	return {
		x: (minX + maxX) / 2,
		y: (minY + maxY) / 2 + ((padBottom - padTop) / (2 * zoom)) * 0.35,
		zoom,
	};
}
