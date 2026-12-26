import { ghostLinkCount, nodeCanvasLabel } from "./model";
import type {
	ActiveGraph,
	CameraTarget,
	GraphLayoutMode,
	GraphNode,
	GraphNodeStyle,
	GraphPartitionAssignment,
	GraphPartitionColumn,
	GraphScope,
	GraphSizeBy,
	LineageLayoutResult,
	Point2D,
	SimNodeState,
	YearBand,
} from "./types";

function estimateLabelWidth(text: string, fontSize: number): number {
	let width = 0;
	for (const ch of text) {
		const code = ch.codePointAt(0) ?? 0;
		if (code > 0x2e7f) width += fontSize * 0.98;
		else if (ch === " " || ch === "'" || ch === "." || ch === "i" || ch === "l")
			width += fontSize * 0.34;
		else width += fontSize * 0.58;
	}
	return width;
}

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
			Math.max(0, ghostLinkCount(node) - 2) * 0.8,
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

export interface LineageLayoutOptions {
	direction?: "asc" | "desc";
	nodeStyle?: GraphNodeStyle;
	nodeMonths?: ReadonlyMap<string, number | null>;
	partition?: GraphPartitionAssignment | null;
}

/**
 * Extract 1–12 publication month from a catalog `date` (`YYYY-MM` / `YYYY-MM-DD`)
 * or a standard arXiv identifier (`YYMM.NNNNN`).
 */
export function parsePaperMonth(
	date?: string | null,
	arxivId?: string | null,
): number | null {
	if (date) {
		const m = date.trim().match(/^(\d{4})[-/](\d{1,2})(?:$|[-/T\s])/);
		if (m) {
			const month = Number(m[2]);
			if (Number.isInteger(month) && month >= 1 && month <= 12) return month;
		}
	}
	if (arxivId) {
		const m = arxivId
			.trim()
			.match(/^(?:arXiv:)?(\d{2})(0[1-9]|1[0-2])\.\d{4,5}/i);
		if (m) {
			const month = Number(m[2]);
			if (Number.isInteger(month) && month >= 1 && month <= 12) return month;
		}
	}
	return null;
}

/**
 * Compute deterministic Vertical Citation Lineage positions:
 * - Library & Ghost papers arranged top-to-bottom by publication year & month
 *   (ascending or descending; unknown year at the bottom band), wrapping
 *   wide bands into balanced sub-rows and expanding vertically as needed.
 * - Vault notes & unfolded paper sub-notes placed along a parallel right-hand
 *   semantic track cleared past the widest paper sub-row.
 */
export function computeLineageLayout(
	graph: ActiveGraph,
	focusNodeId: string | null,
	width: number,
	height: number,
	options?: LineageLayoutOptions,
): LineageLayoutResult {
	const direction = options?.direction ?? "asc";
	const nodeStyle = options?.nodeStyle ?? "year-bubble";
	const nodeMonths = options?.nodeMonths;
	const partition =
		options?.partition && options.partition.columns.length > 0
			? options.partition
			: null;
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
	const bandCounts: number[] = [];
	const columns: GraphPartitionColumn[] = [];

	const safeW = Math.max(280, width);
	void height;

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
			bandCounts,
			columns,
			noteTrackX: 0,
			spineX: 0,
			hasNotes,
			hasPapers: false,
		};
	}

	const paperAreaWidth = hasNotes ? safeW * 0.62 : safeW * 0.84;
	const spacingX = nodeStyle === "compact-pill" ? 168 : 124;
	const maxPerRow =
		nodeStyle === "compact-pill"
			? Math.max(2, Math.min(5, Math.floor(paperAreaWidth / spacingX)))
			: Math.max(3, Math.min(7, Math.floor(paperAreaWidth / spacingX)));
	const subRowGap = nodeStyle === "compact-pill" ? 48 : 54;
	const subBandGap = 68;
	const majorBandGap = 104;

	// Partition papers into known years (with optional month) and unknown-year nodes
	const byYear = new Map<
		number,
		Array<{ node: GraphNode; month: number | null }>
	>();
	const unknownYearNodes: GraphNode[] = [];
	for (const p of paperNodes) {
		const year = p.year !== null && Number.isFinite(p.year) ? p.year : null;
		if (year === null) {
			unknownYearNodes.push(p);
			continue;
		}
		const rawMonth = nodeMonths?.get(p.id) ?? parsePaperMonth(null, p.arxivId);
		const month =
			rawMonth !== null &&
			Number.isInteger(rawMonth) &&
			rawMonth >= 1 &&
			rawMonth <= 12
				? rawMonth
				: null;
		const list = byYear.get(year);
		if (list) list.push({ node: p, month });
		else byYear.set(year, [{ node: p, month }]);
	}

	const sortedYears = Array.from(byYear.keys()).sort((a, b) =>
		direction === "desc" ? b - a : a - b,
	);

	interface TimelineBandSpec {
		year: number | null;
		month: number | null;
		monthEnd: number | null;
		isYearStart: boolean;
		label: string;
		nodes: GraphNode[];
	}

	const formatMonthBucketLabel = (
		year: number,
		minM: number,
		maxM: number,
	): string => {
		const pad = (m: number) => String(m).padStart(2, "0");
		return minM === maxM
			? `${year}.${pad(minM)}`
			: `${year}.${pad(minM)}–${pad(maxM)}`;
	};

	const bandSpecs: TimelineBandSpec[] = [];
	const minBucketSize = Math.max(2, Math.floor(maxPerRow * 0.5));

	for (const year of sortedYears) {
		const yearItems = byYear.get(year) ?? [];
		const yearOnly: GraphNode[] = [];
		const byMonth = new Map<number, GraphNode[]>();
		for (const item of yearItems) {
			if (item.month === null) {
				yearOnly.push(item.node);
			} else {
				const bucket = byMonth.get(item.month);
				if (bucket) bucket.push(item.node);
				else byMonth.set(item.month, [item.node]);
			}
		}

		// Sparse years or single-month years collapse into one whole-year band
		if (yearItems.length <= maxPerRow || byMonth.size < 2) {
			bandSpecs.push({
				year,
				month: null,
				monthEnd: null,
				isYearStart: true,
				label: String(year),
				nodes: yearItems.map((i) => i.node),
			});
			continue;
		}

		const sortedMonths = Array.from(byMonth.keys()).sort((a, b) =>
			direction === "desc" ? b - a : a - b,
		);

		const buckets: Array<{
			minM: number;
			maxM: number;
			nodes: GraphNode[];
		}> = [];

		for (const m of sortedMonths) {
			const mNodes = byMonth.get(m) ?? [];
			const curr = buckets[buckets.length - 1];
			if (!curr) {
				buckets.push({ minM: m, maxM: m, nodes: [...mNodes] });
				continue;
			}
			const nextMin = Math.min(curr.minM, m);
			const nextMax = Math.max(curr.maxM, m);
			const nextSpan = nextMax - nextMin;
			const combined = curr.nodes.length + mNodes.length;
			const canMerge =
				(combined <= maxPerRow && nextSpan <= 5) ||
				((curr.nodes.length < minBucketSize || mNodes.length < minBucketSize) &&
					combined <= maxPerRow + 1 &&
					nextSpan <= 5);
			if (canMerge) {
				curr.minM = nextMin;
				curr.maxM = nextMax;
				curr.nodes.push(...mNodes);
			} else {
				buckets.push({ minM: m, maxM: m, nodes: [...mNodes] });
			}
		}

		// Tail orphan merge so the final sub-band isn't a lone sparse sliver
		if (buckets.length > 1) {
			const last = buckets[buckets.length - 1];
			const prev = buckets[buckets.length - 2];
			if (
				last &&
				prev &&
				last.nodes.length < minBucketSize &&
				prev.nodes.length + last.nodes.length <= maxPerRow + 2 &&
				Math.max(prev.maxM, last.maxM) - Math.min(prev.minM, last.minM) <= 5
			) {
				prev.minM = Math.min(prev.minM, last.minM);
				prev.maxM = Math.max(prev.maxM, last.maxM);
				prev.nodes.push(...last.nodes);
				buckets.pop();
			}
		}

		// If everything merged into one wide bucket spanning >= 7 months, show whole year
		if (
			buckets.length === 1 &&
			yearOnly.length === 0 &&
			buckets[0] &&
			buckets[0].maxM - buckets[0].minM >= 7
		) {
			bandSpecs.push({
				year,
				month: null,
				monthEnd: null,
				isYearStart: true,
				label: String(year),
				nodes: buckets[0].nodes,
			});
			continue;
		}

		const yearBandsList: Array<Omit<TimelineBandSpec, "isYearStart">> = [];
		const pushYearOnlyBand = () => {
			if (yearOnly.length > 0) {
				yearBandsList.push({
					year,
					month: null,
					monthEnd: null,
					label: String(year),
					nodes: yearOnly,
				});
			}
		};

		if (direction === "asc") pushYearOnlyBand();
		for (const b of buckets) {
			yearBandsList.push({
				year,
				month: b.minM,
				monthEnd: b.maxM,
				label: formatMonthBucketLabel(year, b.minM, b.maxM),
				nodes: b.nodes,
			});
		}
		if (direction === "desc") pushYearOnlyBand();

		yearBandsList.forEach((b, idx) => {
			bandSpecs.push({
				...b,
				isYearStart: idx === 0,
			});
		});
	}

	if (unknownYearNodes.length > 0) {
		bandSpecs.push({
			year: null,
			month: null,
			monthEnd: null,
			isYearStart: true,
			label: "—",
			nodes: unknownYearNodes,
		});
	}

	const sortPaperList = (list: GraphNode[]) => {
		list.sort((a, b) => {
			if (a.id === focusNodeId) return -1;
			if (b.id === focusNodeId) return 1;
			const aScore =
				a.kind === "paper"
					? (a.citationCount ?? 0)
					: a.kind === "ghost"
						? ghostLinkCount(a)
						: 0;
			const bScore =
				b.kind === "paper"
					? (b.citationCount ?? 0)
					: b.kind === "ghost"
						? ghostLinkCount(b)
						: 0;
			if (bScore !== aScore) return bScore - aScore;
			return a.id.localeCompare(b.id);
		});
		return list;
	};

	const splitBalancedRows = (
		list: GraphNode[],
		rowCap: number,
	): GraphNode[][] => {
		if (list.length === 0) return [];
		const rowCount = Math.max(1, Math.ceil(list.length / rowCap));
		const baseSize = Math.floor(list.length / rowCount);
		const extra = list.length % rowCount;
		const rows: GraphNode[][] = [];
		let cursor = 0;
		for (let r = 0; r < rowCount; r++) {
			const size = baseSize + (r < extra ? 1 : 0);
			rows.push(list.slice(cursor, cursor + size));
			cursor += size;
		}
		return rows;
	};

	let spineX = hasNotes ? -Math.min(76, safeW * 0.16) : 0;
	let noteTrackX = 0;

	if (partition) {
		// Partitioned column layout: X = semantic partition columns, Y = shared time bands
		const colSpecs = partition.columns;
		const fallbackColId = colSpecs[colSpecs.length - 1]?.id ?? "";
		const colCounts = new Map<string, number>();

		const nodeEstW = (node: GraphNode): number => {
			const rawLabel = nodeCanvasLabel(node);
			const hasYear =
				(node.kind === "paper" || node.kind === "ghost") &&
				node.year !== null &&
				Number.isFinite(node.year);
			const suffix = hasYear ? ` '${String(node.year).slice(-2)}` : "";
			const fullLabel =
				suffix && rawLabel.endsWith(suffix) ? rawLabel : `${rawLabel}${suffix}`;
			if (nodeStyle === "compact-pill") {
				const labelW = estimateLabelWidth(fullLabel, 10.5);
				// padX(8)*2 + iconWidth(12) + yearGap(5) + breathing room(12)
				return Math.max(56, Math.ceil(labelW + 45));
			}
			return Math.max(86, Math.ceil(estimateLabelWidth(fullLabel, 10.5)) + 22);
		};

		// Adaptive column width: pack multiple nodes side-by-side in crowded cells
		// (e.g. up to 2 pills/bubbles per row) while keeping total columns balanced
		// inside the available viewport width with zero horizontal overlap.
		const pillGapX = 12;
		const colInnerPad = 22;
		const minColW = 186;
		const colGap = 20;
		const noteReserveW = hasNotes ? 152 : 0;
		const maxRowItems = colSpecs.length >= 6 ? 1 : 2;
		const availPerCol = Math.max(
			minColW,
			Math.floor(
				(safeW -
					110 -
					noteReserveW -
					Math.max(0, colSpecs.length - 1) * colGap) /
					Math.max(1, colSpecs.length),
			),
		);
		const targetCellRowW = Math.max(
			220,
			Math.min(340, availPerCol - colInnerPad * 2 + 48),
		);

		const bandCellNodes: Array<Map<string, GraphNode[]>> = [];
		const colMaxNodeW = new Map<string, number>();

		for (const spec of bandSpecs) {
			bandCounts.push(spec.nodes.length);
			const cellMap = new Map<string, GraphNode[]>();
			for (const node of spec.nodes) {
				const rawColId = partition.nodeColumn.get(node.id);
				const colId =
					rawColId && colSpecs.some((c) => c.id === rawColId)
						? rawColId
						: fallbackColId;
				const bucket = cellMap.get(colId);
				if (bucket) bucket.push(node);
				else cellMap.set(colId, [node]);
				colCounts.set(colId, (colCounts.get(colId) ?? 0) + 1);
				colMaxNodeW.set(
					colId,
					Math.max(colMaxNodeW.get(colId) ?? 0, nodeEstW(node)),
				);
			}
			for (const list of cellMap.values()) {
				sortPaperList(list);
			}
			bandCellNodes.push(cellMap);
		}

		// Greedy width-aware packing: place up to `maxRowItems` items on the same row
		// when their combined width fits inside `targetCellRowW`, otherwise wrap.
		const packCellRows = (
			list: GraphNode[],
		): Array<{ nodes: GraphNode[]; widths: number[]; rowW: number }> => {
			if (maxRowItems <= 1 || list.length <= 1) {
				return list.map((node) => {
					const w = nodeEstW(node);
					return { nodes: [node], widths: [w], rowW: w };
				});
			}
			const rows: Array<{
				nodes: GraphNode[];
				widths: number[];
				rowW: number;
			}> = [];
			let curNodes: GraphNode[] = [];
			let curWidths: number[] = [];
			let curW = 0;
			for (const node of list) {
				const w = nodeEstW(node);
				const nextW = curNodes.length === 0 ? w : curW + pillGapX + w;
				if (
					curNodes.length > 0 &&
					(curNodes.length >= maxRowItems || nextW > targetCellRowW)
				) {
					rows.push({ nodes: curNodes, widths: curWidths, rowW: curW });
					curNodes = [node];
					curWidths = [w];
					curW = w;
				} else {
					curNodes.push(node);
					curWidths.push(w);
					curW = nextW;
				}
			}
			if (curNodes.length > 0) {
				rows.push({ nodes: curNodes, widths: curWidths, rowW: curW });
			}
			return rows;
		};

		// Pack each cell into non-overlapping rows and track widest row per column
		const colMaxRowW = new Map<string, number>();
		const packedBandRows: Array<
			Map<string, Array<{ nodes: GraphNode[]; widths: number[]; rowW: number }>>
		> = [];

		for (let i = 0; i < bandSpecs.length; i++) {
			const cellMap = bandCellNodes[i];
			if (!cellMap) continue;
			const packedMap = new Map<
				string,
				Array<{ nodes: GraphNode[]; widths: number[]; rowW: number }>
			>();
			for (const [colId, list] of cellMap) {
				const rows = packCellRows(list);
				for (const r of rows) {
					colMaxRowW.set(colId, Math.max(colMaxRowW.get(colId) ?? 0, r.rowW));
				}
				packedMap.set(colId, rows);
			}
			packedBandRows.push(packedMap);
		}

		const colWidths = colSpecs.map((spec) => {
			const contentW = Math.max(
				colMaxRowW.get(spec.id) ?? 0,
				colMaxNodeW.get(spec.id) ?? 0,
			);
			const baseMin = spec.isUnassigned ? 156 : minColW;
			return Math.max(baseMin, Math.ceil(contentW + colInnerPad * 2));
		});

		const totalColsW =
			colWidths.reduce((acc, w) => acc + w, 0) +
			Math.max(0, colSpecs.length - 1) * colGap;
		let colCursorX = -(totalColsW + noteReserveW) / 2;

		const colCenterMap = new Map<string, number>();
		colSpecs.forEach((spec, idx) => {
			const width = colWidths[idx] ?? minColW;
			const centerX = colCursorX + width / 2;
			columns.push({
				...spec,
				x: centerX,
				width,
				count: colCounts.get(spec.id) ?? 0,
			});
			colCenterMap.set(spec.id, centerX);
			colCursorX += width + colGap;
		});

		spineX = -noteReserveW / 2;
		noteTrackX = colCursorX - colGap + 88;

		const partitionedBandLayout: Array<{
			spec: TimelineBandSpec;
			topY: number;
			rowCount: number;
			cellRows: Map<
				string,
				Array<{ nodes: GraphNode[]; widths: number[]; rowW: number }>
			>;
		}> = [];
		let lastBottomY = 0;
		let cursorY = 0;
		const partMajorGap = nodeStyle === "compact-pill" ? 64 : 74;
		const partSubGap = nodeStyle === "compact-pill" ? 48 : 54;
		const partRowGap = nodeStyle === "compact-pill" ? 36 : 46;

		for (let i = 0; i < bandSpecs.length; i++) {
			const spec = bandSpecs[i];
			const cellRows = packedBandRows[i];
			if (!spec || !cellRows) continue;
			let maxRows = 1;
			for (const rows of cellRows.values()) {
				if (rows.length > maxRows) maxRows = rows.length;
			}
			const innerH = Math.max(0, maxRows - 1) * partRowGap;
			const gap = spec.isYearStart ? partMajorGap : partSubGap;
			const topY = i === 0 ? 0 : lastBottomY + gap;
			const bottomY = topY + innerH;
			partitionedBandLayout.push({ spec, topY, rowCount: maxRows, cellRows });
			lastBottomY = bottomY;
			cursorY = bottomY;
		}
		const midOffsetY = cursorY / 2;

		for (const band of partitionedBandLayout) {
			const firstRowY = band.topY - midOffsetY;
			yearBands.push({
				year: band.spec.year,
				month: band.spec.month,
				monthEnd: band.spec.monthEnd,
				isYearStart: band.spec.isYearStart,
				label: band.spec.label,
				y: firstRowY,
			});

			for (const [colId, rows] of band.cellRows) {
				const centerX = colCenterMap.get(colId);
				if (centerX === undefined) continue;
				const colRowSpan = rows.length;
				const colVertPad = ((band.rowCount - colRowSpan) * partRowGap) / 2;
				rows.forEach((row, rIdx) => {
					const rowY = firstRowY + colVertPad + rIdx * partRowGap;
					let rx = centerX - row.rowW / 2;
					row.nodes.forEach((paper, idx) => {
						const w = row.widths[idx] ?? 108;
						targets.set(paper.id, {
							x: rx + w / 2,
							y: rowY,
						});
						rx += w + pillGapX;
					});
				});
			}
		}
	} else {
		const bandSubRows: GraphNode[][][] = [];
		let maxRowLen = 1;

		for (const spec of bandSpecs) {
			bandCounts.push(spec.nodes.length);
			const list = sortPaperList([...spec.nodes]);
			const rows = splitBalancedRows(list, maxPerRow);
			for (const row of rows) {
				if (row.length > maxRowLen) maxRowLen = row.length;
			}
			bandSubRows.push(rows);
		}

		const maxPaperHalfW = ((maxRowLen - 1) / 2) * spacingX;
		noteTrackX = maxPaperHalfW + 104;

		// Adaptively stack bands vertically without clamping to safeH
		const bandLayout: Array<{
			spec: TimelineBandSpec;
			topY: number;
			rows: GraphNode[][];
		}> = [];
		let cursorY = 0;
		let lastBottomY = 0;
		for (let i = 0; i < bandSpecs.length; i++) {
			const spec = bandSpecs[i];
			if (!spec) continue;
			const rows = bandSubRows[i] ?? [];
			const innerH = Math.max(0, rows.length - 1) * subRowGap;
			const gap = spec.isYearStart ? majorBandGap : subBandGap;
			const topY = i === 0 ? 0 : lastBottomY + gap;
			const bottomY = topY + innerH;
			bandLayout.push({
				spec,
				topY,
				rows,
			});
			lastBottomY = bottomY;
			cursorY = bottomY;
		}
		const midOffsetY = cursorY / 2;

		for (const band of bandLayout) {
			const firstRowY = band.topY - midOffsetY;
			yearBands.push({
				year: band.spec.year,
				month: band.spec.month,
				monthEnd: band.spec.monthEnd,
				isYearStart: band.spec.isYearStart,
				label: band.spec.label,
				y: firstRowY,
			});

			band.rows.forEach((row, rIdx) => {
				const rowY = firstRowY + rIdx * subRowGap;
				row.forEach((paper, idx) => {
					const offset = (idx - (row.length - 1) / 2) * spacingX;
					targets.set(paper.id, {
						x: spineX + offset,
						y: rowY,
					});
				});
			});
		}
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
		bandCounts,
		columns,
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
	const maxRepelDistSq = nCount > 80 ? 320 * 320 : Number.POSITIVE_INFINITY;

	const simArr: Array<SimNodeState | undefined> = new Array(nCount);
	const radiiArr: number[] = new Array(nCount);
	for (let i = 0; i < nCount; i++) {
		const node = nodes[i];
		if (!node) continue;
		simArr[i] = simNodes.get(node.id);
		radiiArr[i] = options.radii?.get(node.id) ?? 0;
	}

	for (let i = 0; i < nCount; i++) {
		const nodeA = nodes[i];
		const a = simArr[i];
		if (!nodeA || !a) continue;

		const isFocus =
			nodeA.id === options.focusNodeId && options.scope === "local";
		const gravity = isFocus ? 0.045 : 0.008;
		a.vx -= a.x * gravity;
		a.vy -= a.y * gravity;

		const rA = radiiArr[i] ?? 0;
		for (let j = i + 1; j < nCount; j++) {
			const b = simArr[j];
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
			const overlap = options.radii ? rA + (radiiArr[j] ?? 0) + 24 - dist : 0;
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
		layout?: GraphLayoutMode;
		hasPartitionHeaders?: boolean;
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
	const padTop = viewport.hasPartitionHeaders ? 96 : 76;
	const padBottom = Math.max(64, (viewport.inspectorHeight ?? 0) + 28);
	const padLeft = viewport.hasPartitionHeaders ? 104 : 28;
	const padRight = viewport.hasPartitionHeaders ? 36 : 28;
	const availW = Math.max(160, viewport.width - padLeft - padRight);
	const availH = Math.max(160, viewport.height - padTop - padBottom);
	const minZoom = viewport.hasPartitionHeaders
		? 0.42
		: viewport.layout === "lineage"
			? 0.62
			: 0.45;
	const zoom = Math.max(
		minZoom,
		Math.min(1.22, Math.min(availW / bw, availH / bh)),
	);

	return {
		x: (minX + maxX) / 2 - ((padLeft - padRight) / (2 * zoom)) * 0.5,
		y: (minY + maxY) / 2 + ((padBottom - padTop) / (2 * zoom)) * 0.35,
		zoom,
	};
}
