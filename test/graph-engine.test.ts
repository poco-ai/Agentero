import { describe, expect, it } from "vitest";
import {
	computeActiveGraph,
	computeFitCamera,
	computeLineageLayout,
	computeMinimapProjection,
	computeMinimapViewportRect,
	computePillMetrics,
	computeYearBubbleColor,
	computeYearSpan,
	countNodeRelationships,
	createGraphVisualState,
	DEFAULT_GRAPH_FILTERS,
	DEFAULT_GRAPH_NODE_STYLE,
	dampValue,
	EDGE_DIM_ALPHA,
	EDGE_HIGHLIGHT_ALPHA,
	edgeVisualKey,
	extractPaperTitleShortName,
	GRAPH_NODE_STYLE_STORAGE_KEY,
	GRAPH_NODE_STYLES,
	ghostLinkCount,
	hasNonDefaultFilters,
	hitTestNodeShape,
	isGraphNodeStyle,
	isPointInsidePaddedShape,
	minimapToWorld,
	NODE_DIM_ALPHA,
	nodeCanvasLabel,
	nodeLabelParts,
	nodeShortLabel,
	parseGraphNodeStyle,
	readGraphNodeStyle,
	resolveFocusNodeId,
	resolveNodeScreenShape,
	solveEdgeArrowEndpoint,
	stepForceLayout,
	stepGraphVisualState,
	stepLineageSpring,
	syncSimNodes,
	type VaultGraphSnapshot,
	worldToMinimap,
	writeGraphNodeStyle,
} from "@/lib/graph";

function makeFixtureSnapshot(): VaultGraphSnapshot {
	return {
		totalGhostCandidates: 2,
		citingScanUpdatedAt: null,
		citingScanSeeds: 0,
		nodes: [
			{
				kind: "paper",
				id: "papers/vaswani-2017",
				path: "papers/vaswani-2017",
				title: "Attention Is All You Need",
				authors: ["Ashish Vaswani", "Noam Shazeer"],
				year: 2017,
				venue: "NeurIPS",
				citationCount: 138400,
				paperNotesCount: 1,
				mainNotePath: "papers/vaswani-2017/notes.md",
				pdfPath: "papers/vaswani-2017/paper.pdf",
				tags: ["#foundation"],
				doi: "10.48550/arXiv.1706.03762",
				arxivId: "1706.03762",
				excerpt: "Transformer architecture.",
			},
			{
				kind: "paper",
				id: "papers/flash2-2023",
				path: "papers/flash2-2023",
				title: "FlashAttention-2: Faster Attention with Better Parallelism",
				authors: ["Tri Dao"],
				year: 2023,
				venue: "ICLR",
				citationCount: 2150,
				paperNotesCount: 2,
				mainNotePath: "papers/flash2-2023/notes.md",
				pdfPath: "papers/flash2-2023/paper.pdf",
				tags: ["#kernel", "#cuda"],
				doi: null,
				arxivId: "2307.08691",
				excerpt: "Better work partitioning for exact attention.",
			},
			{
				kind: "paper",
				id: "papers/flash3-2024",
				path: "papers/flash3-2024",
				title: "FlashAttention-3: Fast and Accurate Attention",
				authors: ["Jay Shah", "Tri Dao"],
				year: 2024,
				venue: "NeurIPS",
				citationCount: 410,
				paperNotesCount: 0,
				mainNotePath: null,
				pdfPath: "papers/flash3-2024/paper.pdf",
				tags: ["#hopper"],
				doi: null,
				arxivId: "2407.08608",
				excerpt: null,
			},
			{
				kind: "paper_note",
				id: "papers/flash2-2023/notes.md",
				path: "papers/flash2-2023/notes.md",
				parentPaperId: "papers/flash2-2023",
				title: "notes.md",
				isMainNote: true,
				tags: [],
				excerpt: "Main reading notes.",
			},
			{
				kind: "paper_note",
				id: "papers/flash2-2023/repro.md",
				path: "papers/flash2-2023/repro.md",
				parentPaperId: "papers/flash2-2023",
				title: "repro.md",
				isMainNote: false,
				tags: [],
				excerpt: "Benchmark notes.",
			},
			{
				kind: "ghost",
				id: "ghost:milakov-2018",
				title: "Online normalizer calculation for softmax",
				authors: ["Maxim Milakov", "Natalia Gimelshein"],
				year: 2018,
				date: null,
				venue: "arXiv",
				citationCount: null,
				doi: null,
				arxivId: "1805.02867",
				url: null,
				identifier: "arXiv:1805.02867",
				direction: "referenced",
				coCitedBy: ["papers/flash2-2023", "papers/flash3-2024"],
				citesLibrary: [],
			},
			{
				kind: "note",
				id: "notes/survey.md",
				path: "notes/survey.md",
				title: "Attention Survey.md",
				tags: ["#survey"],
				excerpt: "Overview of fast attention methods.",
			},
			{
				kind: "note",
				id: "notes/roofline.md",
				path: "notes/roofline.md",
				title: "Roofline Analysis.md",
				tags: ["#hardware"],
				excerpt: "HBM vs SRAM bandwidth bounds.",
			},
			{
				kind: "note",
				id: "notes/isolated.md",
				path: "notes/isolated.md",
				title: "Isolated Scratch.md",
				tags: [],
				excerpt: null,
			},
		],
		edges: [
			{
				source: "papers/flash2-2023",
				target: "papers/vaswani-2017",
				kind: "citation",
				label: "[1]",
				viaPaperNote: null,
				weight: 1,
			},
			{
				source: "papers/flash3-2024",
				target: "papers/flash2-2023",
				kind: "citation",
				label: "[2]",
				viaPaperNote: null,
				weight: 1,
			},
			{
				source: "papers/flash2-2023",
				target: "ghost:milakov-2018",
				kind: "citation",
				label: "[5]",
				viaPaperNote: null,
				weight: 1,
			},
			{
				source: "papers/flash3-2024",
				target: "ghost:milakov-2018",
				kind: "citation",
				label: "[6]",
				viaPaperNote: null,
				weight: 1,
			},
			{
				source: "notes/survey.md",
				target: "notes/roofline.md",
				kind: "wikilink",
				label: null,
				viaPaperNote: null,
				weight: 1,
			},
			// Two parallel bridges from survey.md to flash2-2023 via distinct paper sub-notes
			{
				source: "notes/survey.md",
				target: "papers/flash2-2023",
				kind: "bridge",
				label: "@ann-1",
				viaPaperNote: "papers/flash2-2023/notes.md",
				weight: 1,
			},
			{
				source: "notes/survey.md",
				target: "papers/flash2-2023",
				kind: "bridge",
				label: "repro data",
				viaPaperNote: "papers/flash2-2023/repro.md",
				weight: 1,
			},
			{
				source: "papers/flash2-2023/notes.md",
				target: "papers/flash2-2023",
				kind: "paper_note_link",
				label: null,
				viaPaperNote: null,
				weight: 1,
			},
			{
				source: "papers/flash2-2023/repro.md",
				target: "papers/flash2-2023",
				kind: "paper_note_link",
				label: null,
				viaPaperNote: null,
				weight: 1,
			},
		],
	};
}

describe("graph model — Local BFS, folding, and filtering", () => {
	it("computes Local 1-hop vs 2-hop BFS around focus node", () => {
		const snapshot = makeFixtureSnapshot();
		const withNotes = { ...DEFAULT_GRAPH_FILTERS, showNotes: true };

		const hop1 = computeActiveGraph(snapshot, {
			filters: withNotes,
			scope: "local",
			focusNodeId: "papers/flash2-2023",
			depth: 1,
			searchQuery: "",
		});
		const hop1Ids = new Set(hop1.nodes.map((n) => n.id));
		expect(hop1Ids).toEqual(
			new Set([
				"papers/flash2-2023",
				"papers/vaswani-2017",
				"papers/flash3-2024",
				"notes/survey.md",
			]),
		);
		expect(hop1Ids.has("ghost:milakov-2018")).toBe(false);
		expect(hop1Ids.has("notes/roofline.md")).toBe(false);
		expect(hop1Ids.has("notes/isolated.md")).toBe(false);

		const hop1WithGhosts = computeActiveGraph(snapshot, {
			filters: { ...withNotes, showGhosts: true },
			scope: "local",
			focusNodeId: "papers/flash2-2023",
			depth: 1,
			searchQuery: "",
		});
		expect(
			new Set(hop1WithGhosts.nodes.map((n) => n.id)).has("ghost:milakov-2018"),
		).toBe(true);

		const hop2 = computeActiveGraph(snapshot, {
			filters: withNotes,
			scope: "local",
			focusNodeId: "papers/flash2-2023",
			depth: 2,
			searchQuery: "",
		});
		const hop2Ids = new Set(hop2.nodes.map((n) => n.id));
		expect(hop2Ids.has("notes/roofline.md")).toBe(true);
		expect(hop2Ids.has("notes/isolated.md")).toBe(false);
	});

	it("folds paper sub-notes and deduplicates parallel bridges by default, and rewires when expanded", () => {
		const snapshot = makeFixtureSnapshot();
		const withNotes = { ...DEFAULT_GRAPH_FILTERS, showNotes: true };

		// Folded (default): sub-notes hidden, parallel bridges to parent merged
		const folded = computeActiveGraph(snapshot, {
			filters: withNotes,
			scope: "global",
			focusNodeId: null,
			depth: 1,
			searchQuery: "",
		});
		expect(folded.nodes.some((n) => n.kind === "paper_note")).toBe(false);
		const foldedBridges = folded.edges.filter((e) => e.kind === "bridge");
		expect(foldedBridges).toHaveLength(1);
		expect(foldedBridges[0]?.target).toBe("papers/flash2-2023");
		expect(foldedBridges[0]?.weight).toBe(2);
		expect(foldedBridges[0]?.label).toBe("@ann-1");

		// Expanded: sub-notes visible, paper_note_link active, bridges rewired to sub-notes
		const expanded = computeActiveGraph(snapshot, {
			filters: { ...withNotes, expandPaperNotes: true },
			scope: "global",
			focusNodeId: null,
			depth: 1,
			searchQuery: "",
		});
		const paperNotes = expanded.nodes.filter((n) => n.kind === "paper_note");
		expect(paperNotes).toHaveLength(2);
		const expandedBridges = expanded.edges.filter((e) => e.kind === "bridge");
		expect(expandedBridges).toHaveLength(2);
		expect(new Set(expandedBridges.map((e) => e.target))).toEqual(
			new Set(["papers/flash2-2023/notes.md", "papers/flash2-2023/repro.md"]),
		);
		expect(
			expanded.edges.filter((e) => e.kind === "paper_note_link"),
		).toHaveLength(2);
	});

	it("defaults to library papers only (vault notes, ghosts & paper sub-notes off) and treats defaults as clean baseline", () => {
		const snapshot = makeFixtureSnapshot();

		expect(DEFAULT_GRAPH_FILTERS.showNotes).toBe(false);
		expect(DEFAULT_GRAPH_FILTERS.showPapers).toBe(true);
		expect(DEFAULT_GRAPH_FILTERS.showGhosts).toBe(false);
		expect(DEFAULT_GRAPH_FILTERS.expandPaperNotes).toBe(false);
		expect(hasNonDefaultFilters(DEFAULT_GRAPH_FILTERS, "")).toBe(false);
		expect(
			hasNonDefaultFilters({ ...DEFAULT_GRAPH_FILTERS, showNotes: true }, ""),
		).toBe(true);
		expect(
			hasNonDefaultFilters({ ...DEFAULT_GRAPH_FILTERS, showGhosts: true }, ""),
		).toBe(true);
		expect(hasNonDefaultFilters(DEFAULT_GRAPH_FILTERS, "flash")).toBe(true);

		const defaultGraph = computeActiveGraph(snapshot, {
			filters: DEFAULT_GRAPH_FILTERS,
			scope: "global",
			focusNodeId: null,
			depth: 1,
			searchQuery: "",
		});
		expect(defaultGraph.nodes.some((n) => n.kind === "note")).toBe(false);
		expect(defaultGraph.nodes.some((n) => n.kind === "paper")).toBe(true);
		expect(defaultGraph.nodes.some((n) => n.kind === "ghost")).toBe(false);
		expect(defaultGraph.nodes.some((n) => n.kind === "paper_note")).toBe(false);
		expect(
			defaultGraph.edges.some((e) => e.target === "ghost:milakov-2018"),
		).toBe(false);

		const withNotes = computeActiveGraph(snapshot, {
			filters: { ...DEFAULT_GRAPH_FILTERS, showNotes: true },
			scope: "global",
			focusNodeId: null,
			depth: 1,
			searchQuery: "",
		});
		expect(withNotes.nodes.some((n) => n.kind === "note")).toBe(true);

		const withGhosts = computeActiveGraph(snapshot, {
			filters: { ...DEFAULT_GRAPH_FILTERS, showGhosts: true },
			scope: "global",
			focusNodeId: null,
			depth: 1,
			searchQuery: "",
		});
		expect(withGhosts.nodes.some((n) => n.kind === "ghost")).toBe(true);
		expect(
			withGhosts.edges.some((e) => e.target === "ghost:milakov-2018"),
		).toBe(true);
	});

	it("filters ghost nodes by citation direction (referenced, citing, both) and counts unique linked library papers", () => {
		const snapshot = makeFixtureSnapshot();
		snapshot.nodes.push(
			{
				kind: "ghost",
				id: "ghost:citing-2026",
				title: "Follow-up Citing Library",
				authors: [],
				year: 2026,
				date: "2026-06-15",
				venue: null,
				citationCount: 8,
				doi: null,
				arxivId: "2606.00001",
				url: null,
				identifier: "arXiv:2606.00001",
				direction: "citing",
				coCitedBy: [],
				citesLibrary: ["papers/flash2-2023", "papers/flash3-2024"],
			},
			{
				kind: "ghost",
				id: "ghost:both-2025",
				title: "Bidirectional Survey",
				authors: [],
				year: 2025,
				date: "2025-02-01",
				venue: null,
				citationCount: 30,
				doi: null,
				arxivId: "2502.00001",
				url: null,
				identifier: "arXiv:2502.00001",
				direction: "both",
				coCitedBy: ["papers/flash2-2023", "papers/flash3-2024"],
				citesLibrary: ["papers/flash2-2023", "papers/vaswani-2017"],
			},
		);
		const bothNode = snapshot.nodes.find((n) => n.id === "ghost:both-2025");
		expect(bothNode?.kind === "ghost" && ghostLinkCount(bothNode)).toBe(3);

		const onlyRef = computeActiveGraph(snapshot, {
			filters: {
				...DEFAULT_GRAPH_FILTERS,
				showGhosts: true,
				showReferencedGhosts: true,
				showCitingGhosts: false,
			},
			scope: "global",
			focusNodeId: null,
			depth: 1,
			searchQuery: "",
		});
		const refIds = new Set(onlyRef.nodes.map((n) => n.id));
		expect(refIds.has("ghost:milakov-2018")).toBe(true);
		expect(refIds.has("ghost:both-2025")).toBe(true);
		expect(refIds.has("ghost:citing-2026")).toBe(false);

		const onlyCiting = computeActiveGraph(snapshot, {
			filters: {
				...DEFAULT_GRAPH_FILTERS,
				showGhosts: true,
				showReferencedGhosts: false,
				showCitingGhosts: true,
			},
			scope: "global",
			focusNodeId: null,
			depth: 1,
			searchQuery: "",
		});
		const citingIds = new Set(onlyCiting.nodes.map((n) => n.id));
		expect(citingIds.has("ghost:milakov-2018")).toBe(false);
		expect(citingIds.has("ghost:both-2025")).toBe(true);
		expect(citingIds.has("ghost:citing-2026")).toBe(true);
		expect(
			hasNonDefaultFilters(
				{ ...DEFAULT_GRAPH_FILTERS, showCitingGhosts: false },
				"",
			),
		).toBe(true);
	});

	it("resolves active PDF path and folded paper_note path to the parent paper node", () => {
		const snapshot = makeFixtureSnapshot();

		expect(
			resolveFocusNodeId(snapshot, "papers/flash2-2023/paper.pdf", false),
		).toBe("papers/flash2-2023");
		expect(
			resolveFocusNodeId(snapshot, "papers/flash2-2023/notes.md", false),
		).toBe("papers/flash2-2023");
		expect(
			resolveFocusNodeId(snapshot, "papers/flash2-2023/notes.md", true),
		).toBe("papers/flash2-2023/notes.md");
	});

	it("matches search queries across title, authors, tags, and identifiers", () => {
		const snapshot = makeFixtureSnapshot();

		const byAuthor = computeActiveGraph(snapshot, {
			filters: { ...DEFAULT_GRAPH_FILTERS, showGhosts: true },
			scope: "global",
			focusNodeId: null,
			depth: 1,
			searchQuery: "milakov",
		});
		expect(byAuthor.searchMatches).toEqual(new Set(["ghost:milakov-2018"]));

		const byTag = computeActiveGraph(snapshot, {
			filters: DEFAULT_GRAPH_FILTERS,
			scope: "global",
			focusNodeId: null,
			depth: 1,
			searchQuery: "#cuda",
		});
		expect(byTag.searchMatches).toEqual(new Set(["papers/flash2-2023"]));
	});

	it("counts full-snapshot relationships cleanly", () => {
		const snapshot = makeFixtureSnapshot();
		const rel = countNodeRelationships(snapshot, "papers/flash2-2023");
		expect(rel).toEqual({
			citesOut: 2, // vaswani-2017 + ghost:milakov-2018
			citedIn: 1, // flash3-2024
			wikis: 0,
			bridges: 1, // deduplicated survey.md
		});
	});
});

describe("graph layouts — Lineage determinism & force stability", () => {
	it("produces deterministic chronological Lineage layout with older years above newer years and notes on right track", () => {
		const snapshot = makeFixtureSnapshot();
		const graph = computeActiveGraph(snapshot, {
			filters: {
				...DEFAULT_GRAPH_FILTERS,
				showNotes: true,
				showGhosts: true,
			},
			scope: "global",
			focusNodeId: "papers/flash2-2023",
			depth: 1,
			searchQuery: "",
		});

		const run1 = computeLineageLayout(graph, "papers/flash2-2023", 460, 620);
		const run2 = computeLineageLayout(graph, "papers/flash2-2023", 460, 620);

		expect(run1.yearBands.map((b) => b.year)).toEqual([2017, 2018, 2023, 2024]);
		expect(run1.hasNotes).toBe(true);
		expect(run1.hasPapers).toBe(true);

		// Strict determinism
		for (const [id, pos1] of run1.targets.entries()) {
			expect(run2.targets.get(id)).toEqual(pos1);
		}

		// Chronological vertical ordering (older top -> newer bottom)
		const y2017 = run1.targets.get("papers/vaswani-2017")?.y ?? 0;
		const y2018 = run1.targets.get("ghost:milakov-2018")?.y ?? 0;
		const y2023 = run1.targets.get("papers/flash2-2023")?.y ?? 0;
		const y2024 = run1.targets.get("papers/flash3-2024")?.y ?? 0;
		expect(y2017).toBeLessThan(y2018);
		expect(y2018).toBeLessThan(y2023);
		expect(y2023).toBeLessThan(y2024);

		// Notes placed on the right semantic track (x > paper spineX)
		const surveyPos = run1.targets.get("notes/survey.md");
		expect(surveyPos).toBeDefined();
		expect(surveyPos?.x).toBeGreaterThan(run1.spineX);
	});

	it("handles pure-notes vaults and unknown-year papers gracefully in Lineage mode", () => {
		const snapshot = makeFixtureSnapshot();
		const notesOnly = computeActiveGraph(snapshot, {
			filters: {
				...DEFAULT_GRAPH_FILTERS,
				showNotes: true,
				showPapers: false,
				showGhosts: false,
			},
			scope: "global",
			focusNodeId: "notes/survey.md",
			depth: 1,
			searchQuery: "",
		});

		const layout = computeLineageLayout(notesOnly, "notes/survey.md", 400, 500);
		expect(layout.hasPapers).toBe(false);
		expect(layout.yearBands).toHaveLength(0);
		expect(layout.targets.size).toBe(notesOnly.nodes.length);

		// Unknown-year paper placed in bottom "—" band
		const withUnknownYear: VaultGraphSnapshot = {
			...snapshot,
			nodes: [
				...snapshot.nodes,
				{
					kind: "paper",
					id: "papers/undated",
					path: "papers/undated",
					title: "Undated Draft",
					authors: [],
					year: null,
					venue: null,
					citationCount: null,
					paperNotesCount: 0,
					mainNotePath: null,
					pdfPath: null,
					tags: [],
					doi: null,
					arxivId: null,
					excerpt: null,
				},
			],
		};
		const graphWithUnknown = computeActiveGraph(withUnknownYear, {
			filters: DEFAULT_GRAPH_FILTERS,
			scope: "global",
			focusNodeId: null,
			depth: 1,
			searchQuery: "",
		});
		const layoutUnknown = computeLineageLayout(
			graphWithUnknown,
			null,
			460,
			620,
		);
		expect(
			layoutUnknown.yearBands[layoutUnknown.yearBands.length - 1]?.label,
		).toBe("—");
		const y2024 = layoutUnknown.targets.get("papers/flash3-2024")?.y ?? 0;
		const yUndated = layoutUnknown.targets.get("papers/undated")?.y ?? 0;
		expect(yUndated).toBeGreaterThan(y2024);
	});

	it("converges cleanly in force simulation and lineage spring + computes finite camera fit", () => {
		const snapshot = makeFixtureSnapshot();
		const graph = computeActiveGraph(snapshot, {
			filters: DEFAULT_GRAPH_FILTERS,
			scope: "local",
			focusNodeId: "papers/flash2-2023",
			depth: 2,
			searchQuery: "",
		});
		const sim = syncSimNodes(new Map(), graph.nodes, "papers/flash2-2023");

		let lastSpeed = Number.POSITIVE_INFINITY;
		for (let i = 0; i < 120; i++) {
			lastSpeed = stepForceLayout(sim, graph, {
				scope: "local",
				focusNodeId: "papers/flash2-2023",
				draggingNodeId: null,
			});
		}
		expect(Number.isFinite(lastSpeed)).toBe(true);
		expect(lastSpeed).toBeLessThan(1.5);

		const lineage = computeLineageLayout(graph, "papers/flash2-2023", 460, 600);
		let residual = Number.POSITIVE_INFINITY;
		for (let i = 0; i < 60; i++) {
			residual = stepLineageSpring(sim, graph, lineage.targets, null, false);
		}
		expect(residual).toBeLessThan(0.1);

		const camera = computeFitCamera(graph, lineage.targets, {
			width: 460,
			height: 600,
			inspectorHeight: 150,
			layout: "lineage",
		});
		expect(Number.isFinite(camera.x)).toBe(true);
		expect(Number.isFinite(camera.y)).toBe(true);
		expect(camera.zoom).toBeGreaterThanOrEqual(0.62);
		expect(camera.zoom).toBeLessThanOrEqual(1.22);
	});

	it("supports descending timeline direction, wraps crowded year bands into balanced sub-rows, and clears noteTrackX", () => {
		const base = makeFixtureSnapshot();
		const crowdedNodes = [...base.nodes];
		for (let i = 0; i < 8; i++) {
			crowdedNodes.push({
				kind: "paper",
				id: `papers/extra-2024-${i}`,
				path: `papers/extra-2024-${i}`,
				title: `Paper ${i}: Crowded Year`,
				authors: [`Author ${i}`],
				year: 2024,
				venue: "ICML",
				citationCount: 100 - i,
				paperNotesCount: 0,
				mainNotePath: null,
				pdfPath: null,
				tags: [],
				doi: null,
				arxivId: `2407.0000${i}`,
				excerpt: null,
			});
		}
		crowdedNodes.push({
			kind: "paper",
			id: "papers/undated-extra",
			path: "papers/undated-extra",
			title: "Undated Extra",
			authors: [],
			year: null,
			venue: null,
			citationCount: null,
			paperNotesCount: 0,
			mainNotePath: null,
			pdfPath: null,
			tags: [],
			doi: null,
			arxivId: null,
			excerpt: null,
		});
		const graph = computeActiveGraph(
			{ ...base, nodes: crowdedNodes },
			{
				filters: DEFAULT_GRAPH_FILTERS,
				scope: "global",
				focusNodeId: null,
				depth: 1,
				searchQuery: "",
			},
		);

		// Descending puts 2024 above 2023 above 2017, with undated "—" still at the bottom
		const descPill = computeLineageLayout(graph, null, 520, 480, {
			direction: "desc",
			nodeStyle: "compact-pill",
		});
		expect(descPill.yearBands.map((b) => b.year)).toEqual([
			2024,
			2023,
			2017,
			null,
		]);
		const y2024Band = descPill.yearBands[0]?.y ?? 0;
		const y2023Band = descPill.yearBands[1]?.y ?? 0;
		const y2017Band = descPill.yearBands[2]?.y ?? 0;
		const yNullBand = descPill.yearBands[3]?.y ?? 0;
		expect(y2024Band).toBeLessThan(y2023Band);
		expect(y2023Band).toBeLessThan(y2017Band);
		expect(y2017Band).toBeLessThan(yNullBand);

		// 9 papers in 2024 wrap into multiple sub-rows (compact-pill maxPerRow <= 5)
		const y2024Papers = graph.nodes
			.filter((n) => n.kind === "paper" && n.year === 2024)
			.map((n) => descPill.targets.get(n.id)?.y ?? 0);
		expect(new Set(y2024Papers).size).toBeGreaterThan(1);

		// noteTrackX clears past the rightmost paper in the widest sub-row
		let maxPaperX = Number.NEGATIVE_INFINITY;
		for (const n of graph.nodes) {
			if (n.kind === "paper" || n.kind === "ghost") {
				const x = descPill.targets.get(n.id)?.x ?? Number.NEGATIVE_INFINITY;
				if (x > maxPaperX) maxPaperX = x;
			}
		}
		expect(descPill.noteTrackX).toBeGreaterThan(maxPaperX + 90);

		// Tall multi-year lineage camera enforces readable min zoom >= 0.62
		const tallNodes = [...base.nodes];
		for (let yr = 2000; yr <= 2025; yr++) {
			tallNodes.push({
				kind: "paper",
				id: `papers/yr-${yr}`,
				path: `papers/yr-${yr}`,
				title: `Paper ${yr}`,
				authors: ["Author"],
				year: yr,
				venue: null,
				citationCount: 10,
				paperNotesCount: 0,
				mainNotePath: null,
				pdfPath: null,
				tags: [],
				doi: null,
				arxivId: null,
				excerpt: null,
			});
		}
		const tallGraph = computeActiveGraph(
			{ ...base, nodes: tallNodes },
			{
				filters: DEFAULT_GRAPH_FILTERS,
				scope: "global",
				focusNodeId: null,
				depth: 1,
				searchQuery: "",
			},
		);
		const tallLayout = computeLineageLayout(tallGraph, null, 460, 500, {
			direction: "asc",
			nodeStyle: "year-bubble",
		});
		const tallCam = computeFitCamera(tallGraph, tallLayout.targets, {
			width: 460,
			height: 500,
			layout: "lineage",
		});
		expect(tallCam.zoom).toBeGreaterThanOrEqual(0.62);
	});
});

describe("graph visual transitions — hover & selection fade-in / fade-out", () => {
	it("damps smoothly across frames, settles to target, and snaps under reduced motion", () => {
		const mid = dampValue(0, 1, 16, 1 / 60, false);
		expect(mid).toBeGreaterThan(0);
		expect(mid).toBeLessThan(1);

		// Frame-rate independence: two 1/60s steps match one 2/60s step closely
		const twoHalfSteps = dampValue(
			dampValue(0, 1, 16, 1 / 60, false),
			1,
			16,
			1 / 60,
			false,
		);
		const oneDoubleStep = dampValue(0, 1, 16, 2 / 60, false);
		expect(Math.abs(twoHalfSteps - oneDoubleStep)).toBeLessThan(1e-6);

		// Reduced motion snaps immediately
		expect(dampValue(0.16, 1, 16, 1 / 60, true)).toBe(1);
	});

	it("smoothly fades hovered neighborhood in/out, highlights hovered edge endpoints, and prunes stale entries", () => {
		const snapshot = makeFixtureSnapshot();
		const graph = computeActiveGraph(snapshot, {
			filters: {
				...DEFAULT_GRAPH_FILTERS,
				showNotes: true,
				showGhosts: true,
			},
			scope: "global",
			focusNodeId: "papers/flash2-2023",
			depth: 1,
			searchQuery: "",
		});
		const visual = createGraphVisualState();

		// Prime immediately (initial render)
		const initial = stepGraphVisualState(visual, graph, {
			hoveredNodeId: null,
			hoveredEdge: null,
			selectedNodeId: null,
			focusNodeId: "papers/flash2-2023",
			zoom: 1,
			dt: 0,
			immediate: true,
		});
		expect(initial.active).toBe(false);
		expect(visual.nodes.get("notes/isolated.md")?.displayAlpha).toBe(1);

		// Hover flash2-2023: isolated note fades gradually toward dimmed alpha instead of snapping
		const step1 = stepGraphVisualState(visual, graph, {
			hoveredNodeId: "papers/flash2-2023",
			hoveredEdge: null,
			selectedNodeId: null,
			focusNodeId: "papers/flash2-2023",
			zoom: 1,
			dt: 1 / 60,
			immediate: false,
		});
		expect(step1.active).toBe(true);
		const isolatedMid =
			visual.nodes.get("notes/isolated.md")?.displayAlpha ?? 0;
		expect(isolatedMid).toBeLessThan(1);
		expect(isolatedMid).toBeGreaterThan(NODE_DIM_ALPHA);

		const hoveredMid = visual.nodes.get("papers/flash2-2023")?.hoverAmount ?? 0;
		expect(hoveredMid).toBeGreaterThan(0);
		expect(hoveredMid).toBeLessThan(1);

		// Advance until settled (~0.8s total)
		let settled = step1;
		for (let i = 0; i < 60; i++) {
			settled = stepGraphVisualState(visual, graph, {
				hoveredNodeId: "papers/flash2-2023",
				hoveredEdge: null,
				selectedNodeId: null,
				focusNodeId: "papers/flash2-2023",
				zoom: 1,
				dt: 1 / 60,
				immediate: false,
			});
		}
		expect(settled.active).toBe(false);
		expect(visual.nodes.get("notes/isolated.md")?.displayAlpha).toBe(
			NODE_DIM_ALPHA,
		);
		expect(visual.nodes.get("papers/flash2-2023")?.hoverAmount).toBe(1);

		const citeEdge = graph.edges.find(
			(e) =>
				e.source === "papers/flash2-2023" && e.target === "papers/vaswani-2017",
		);
		const unrelatedEdge = graph.edges.find(
			(e) => e.source === "notes/survey.md" && e.target === "notes/roofline.md",
		);
		expect(citeEdge).toBeDefined();
		expect(unrelatedEdge).toBeDefined();
		if (citeEdge && unrelatedEdge) {
			expect(visual.edges.get(edgeVisualKey(citeEdge))?.edgeAlpha).toBe(
				EDGE_HIGHLIGHT_ALPHA,
			);
			expect(visual.edges.get(edgeVisualKey(citeEdge))?.edgeHighlight).toBe(1);
			expect(visual.edges.get(edgeVisualKey(unrelatedEdge))?.edgeAlpha).toBe(
				EDGE_DIM_ALPHA,
			);
		}

		// Reduced motion snaps straight back on hover-out
		const snappedOut = stepGraphVisualState(visual, graph, {
			hoveredNodeId: null,
			hoveredEdge: null,
			selectedNodeId: null,
			focusNodeId: "papers/flash2-2023",
			zoom: 1,
			dt: 1 / 60,
			immediate: true,
		});
		expect(snappedOut.active).toBe(false);
		expect(visual.nodes.get("notes/isolated.md")?.displayAlpha).toBe(1);
		expect(visual.nodes.get("papers/flash2-2023")?.hoverAmount).toBe(0);

		// Hovering an edge highlights its endpoints while dimming unrelated nodes
		if (unrelatedEdge) {
			stepGraphVisualState(visual, graph, {
				hoveredNodeId: null,
				hoveredEdge: unrelatedEdge,
				selectedNodeId: null,
				focusNodeId: "papers/flash2-2023",
				zoom: 1,
				dt: 1 / 60,
				immediate: true,
			});
			expect(visual.nodes.get("notes/survey.md")?.displayAlpha).toBe(1);
			expect(visual.nodes.get("notes/roofline.md")?.displayAlpha).toBe(1);
			expect(visual.nodes.get("notes/isolated.md")?.displayAlpha).toBe(
				NODE_DIM_ALPHA,
			);
			expect(
				visual.edges.get(edgeVisualKey(unrelatedEdge))?.edgeHighlight,
			).toBe(1);
		}

		// Filtering graph prunes stale visual entries cleanly
		const filtered = computeActiveGraph(snapshot, {
			filters: {
				...DEFAULT_GRAPH_FILTERS,
				showNotes: true,
				showGhosts: false,
			},
			scope: "global",
			focusNodeId: null,
			depth: 1,
			searchQuery: "",
		});
		stepGraphVisualState(visual, filtered, {
			hoveredNodeId: null,
			hoveredEdge: null,
			selectedNodeId: null,
			focusNodeId: null,
			zoom: 1,
			dt: 1 / 60,
			immediate: true,
		});
		expect(visual.nodes.has("ghost:milakov-2018")).toBe(false);
	});
});

describe("graph minimap — world <-> minimap projection & viewport rect clamping", () => {
	it("returns null for empty graphs or missing positions and preserves round-trip world <-> minimap mapping", () => {
		const snapshot = makeFixtureSnapshot();
		const graph = computeActiveGraph(snapshot, {
			filters: { ...DEFAULT_GRAPH_FILTERS, showNotes: true },
			scope: "global",
			focusNodeId: null,
			depth: 1,
			searchQuery: "",
		});

		expect(
			computeMinimapProjection([], new Map(), { width: 136, height: 88 }),
		).toBeNull();
		expect(
			computeMinimapProjection(graph.nodes, new Map(), {
				width: 136,
				height: 88,
			}),
		).toBeNull();

		const positions = new Map([
			["papers/vaswani-2017", { x: -200, y: -120 }],
			["papers/flash2-2023", { x: 40, y: 10 }],
			["papers/flash3-2024", { x: 240, y: 140 }],
			["notes/survey.md", { x: 180, y: -40 }],
		]);

		const proj = computeMinimapProjection(graph.nodes, positions, {
			width: 136,
			height: 88,
			padding: 8,
		});
		expect(proj).not.toBeNull();
		if (!proj) return;

		// All positioned nodes map strictly inside the padded minimap interior
		for (const pos of positions.values()) {
			const mp = worldToMinimap(proj, pos.x, pos.y);
			expect(mp.x).toBeGreaterThanOrEqual(proj.padding);
			expect(mp.x).toBeLessThanOrEqual(proj.width - proj.padding);
			expect(mp.y).toBeGreaterThanOrEqual(proj.padding);
			expect(mp.y).toBeLessThanOrEqual(proj.height - proj.padding);

			// Exact inverse round-trip
			const back = minimapToWorld(proj, mp.x, mp.y);
			expect(back.x).toBeCloseTo(pos.x, 6);
			expect(back.y).toBeCloseTo(pos.y, 6);
		}
	});

	it("handles single-node graphs with a finite minimum world span", () => {
		const snapshot = makeFixtureSnapshot();
		const single = snapshot.nodes.slice(0, 1);
		const firstId = single[0]?.id ?? "";
		const proj = computeMinimapProjection(
			single,
			new Map([[firstId, { x: 50, y: -30 }]]),
			{ width: 136, height: 88, padding: 8 },
		);
		expect(proj).not.toBeNull();
		if (!proj) return;

		// Single node maps straight to the minimap center
		const mp = worldToMinimap(proj, 50, -30);
		expect(mp.x).toBeCloseTo(68, 5);
		expect(mp.y).toBeCloseTo(44, 5);
		expect(proj.bounds.maxX - proj.bounds.minX).toBeGreaterThanOrEqual(160);
		expect(proj.bounds.maxY - proj.bounds.minY).toBeGreaterThanOrEqual(160);
	});

	it("computes accurate in-bounds viewport rect and clamps zoomed-out, zoomed-in, and off-screen cameras", () => {
		const snapshot = makeFixtureSnapshot();
		const graph = computeActiveGraph(snapshot, {
			filters: DEFAULT_GRAPH_FILTERS,
			scope: "global",
			focusNodeId: null,
			depth: 1,
			searchQuery: "",
		});
		const positions = new Map([
			["papers/vaswani-2017", { x: -400, y: -250 }],
			["papers/flash3-2024", { x: 400, y: 250 }],
		]);
		const proj = computeMinimapProjection(graph.nodes, positions, {
			width: 136,
			height: 88,
			padding: 8,
		});
		expect(proj).not.toBeNull();
		if (!proj) return;

		// 1. In-bounds centered camera
		const centered = computeMinimapViewportRect(
			proj,
			{ x: 0, y: 0, zoom: 1 },
			{ width: 320, height: 200 },
			{ inset: 2, minSize: 10 },
		);
		expect(centered.x + centered.width / 2).toBeCloseTo(68, 4);
		expect(centered.y + centered.height / 2).toBeCloseTo(44, 4);
		expect(centered.width).toBeCloseTo(320 * proj.scale, 4);
		expect(centered.height).toBeCloseTo(200 * proj.scale, 4);

		// 2. Zoomed far out: clamped cleanly to [inset, size - inset]
		const zoomedOut = computeMinimapViewportRect(
			proj,
			{ x: 0, y: 0, zoom: 0.2 },
			{ width: 600, height: 500 },
			{ inset: 2, minSize: 10 },
		);
		expect(zoomedOut).toEqual({ x: 2, y: 2, width: 132, height: 84 });

		// 3. Zoomed far in: preserves minimum readable handle size
		const zoomedIn = computeMinimapViewportRect(
			proj,
			{ x: 0, y: 0, zoom: 2.4 },
			{ width: 100, height: 80 },
			{ inset: 2, minSize: 10 },
		);
		expect(zoomedIn.width).toBeGreaterThanOrEqual(10);
		expect(zoomedIn.height).toBeGreaterThanOrEqual(10);
		expect(zoomedIn.x + zoomedIn.width / 2).toBeCloseTo(68, 4);
		expect(zoomedIn.y + zoomedIn.height / 2).toBeCloseTo(44, 4);

		// 4. Panned far off-screen to bottom-right: hugs bottom-right inset with minSize
		const offScreen = computeMinimapViewportRect(
			proj,
			{ x: 5000, y: 5000, zoom: 1 },
			{ width: 300, height: 200 },
			{ inset: 2, minSize: 10 },
		);
		expect(offScreen).toEqual({ x: 124, y: 76, width: 10, height: 10 });
	});
});

describe("graph node styles — defaults, persistence & geometry", () => {
	it("defaults to year-bubble, persists 2 styles, and falls back safely on legacy/malformed input", () => {
		expect(DEFAULT_GRAPH_NODE_STYLE).toBe("year-bubble");
		expect(GRAPH_NODE_STYLES).toEqual(["year-bubble", "compact-pill"]);
		expect(isGraphNodeStyle("year-bubble")).toBe(true);
		expect(isGraphNodeStyle("compact-pill")).toBe(true);
		expect(isGraphNodeStyle("dual-ring")).toBe(false);
		expect(isGraphNodeStyle("editorial-mono")).toBe(false);
		expect(isGraphNodeStyle("hybrid-progressive")).toBe(false);
		expect(isGraphNodeStyle(42)).toBe(false);

		expect(parseGraphNodeStyle(null)).toBe("year-bubble");
		expect(parseGraphNodeStyle("")).toBe("year-bubble");
		expect(parseGraphNodeStyle("dual-ring")).toBe("year-bubble");
		expect(parseGraphNodeStyle("editorial-mono")).toBe("year-bubble");
		expect(parseGraphNodeStyle('"editorial-mono"')).toBe("year-bubble");
		expect(parseGraphNodeStyle("hybrid-progressive")).toBe("year-bubble");
		expect(parseGraphNodeStyle("not-a-style")).toBe("year-bubble");
		expect(parseGraphNodeStyle("{bad-json")).toBe("year-bubble");
		expect(parseGraphNodeStyle("year-bubble")).toBe("year-bubble");
		expect(parseGraphNodeStyle("compact-pill")).toBe("compact-pill");
		expect(parseGraphNodeStyle('"compact-pill"')).toBe("compact-pill");

		const bag = new Map<string, string>();
		const fakeStorage = {
			getItem: (key: string) => bag.get(key) ?? null,
			setItem: (key: string, value: string) => {
				bag.set(key, value);
			},
		};
		expect(readGraphNodeStyle(fakeStorage)).toBe("year-bubble");
		writeGraphNodeStyle("compact-pill", fakeStorage);
		expect(bag.get(GRAPH_NODE_STYLE_STORAGE_KEY)).toBe("compact-pill");
		expect(readGraphNodeStyle(fakeStorage)).toBe("compact-pill");

		// Legacy dual-ring, editorial-mono, hybrid-progressive or corrupted storage falls back to year-bubble
		bag.set(GRAPH_NODE_STYLE_STORAGE_KEY, "dual-ring");
		expect(readGraphNodeStyle(fakeStorage)).toBe("year-bubble");
		bag.set(GRAPH_NODE_STYLE_STORAGE_KEY, "editorial-mono");
		expect(readGraphNodeStyle(fakeStorage)).toBe("year-bubble");
		bag.set(GRAPH_NODE_STYLE_STORAGE_KEY, "hybrid-progressive");
		expect(readGraphNodeStyle(fakeStorage)).toBe("year-bubble");
		bag.set(GRAPH_NODE_STYLE_STORAGE_KEY, "corrupted-value");
		expect(readGraphNodeStyle(fakeStorage)).toBe("year-bubble");
	});

	it("splits paper label and year suffix cleanly without duplicating 'YY", () => {
		const snapshot = makeFixtureSnapshot();
		const vaswani = snapshot.nodes[0];
		const flash2 = snapshot.nodes[1];
		const survey = snapshot.nodes[6];
		expect(vaswani && flash2 && survey).toBeTruthy();
		if (!vaswani || !flash2 || !survey) return;

		// Vaswani has no colon so nodeCanvasLabel yields "Vaswani '17" — must not duplicate '17
		expect(nodeLabelParts(vaswani, "year-bubble")).toEqual({
			label: "Vaswani",
			yearSuffix: "'17",
		});
		// Colon-prefixed title keeps concise prefix + year suffix
		expect(nodeLabelParts(flash2, "compact-pill")).toEqual({
			label: "FlashAttention-2",
			yearSuffix: "'23",
		});
		expect(nodeLabelParts(survey, "year-bubble")).toEqual({
			label: "Attention Survey",
			yearSuffix: null,
		});
	});

	it("matches hit-testing and citation arrow boundary offsets across bubble, diamond, and pill shapes", () => {
		const snapshot = makeFixtureSnapshot();
		const paper = snapshot.nodes[1]; // FlashAttention-2
		const ghost = snapshot.nodes[5]; // Milakov 2018
		const note = snapshot.nodes[6]; // Attention Survey
		expect(paper && ghost && note).toBeTruthy();
		if (!paper || !ghost || !note) return;

		const pillMetrics = computePillMetrics(paper, "compact-pill", 1);
		expect(pillMetrics.width).toBeGreaterThan(80);
		expect(pillMetrics.radius).toBe(7);

		const ghostPill = computePillMetrics(ghost, "compact-pill", 1);
		expect(ghostPill.radius).toBe(7);
		expect(ghostPill.yearSuffix).toBe("'18");

		const notePill = computePillMetrics(note, "compact-pill", 1);
		expect(notePill.radius).toBe(999);

		// Compact pill shape hits across its wide horizontal extent, not outside its vertical band
		const pillShape = resolveNodeScreenShape(paper, {
			nodeStyle: "compact-pill",
			degree: 3,
			sizeBy: "degree",
			zoom: 1,
			hoverAmount: 0,
			isSelected: false,
		});
		expect(pillShape.kind).toBe("pill");
		if (pillShape.kind !== "pill") return;
		expect(hitTestNodeShape(pillShape.halfW - 2, 0, 0, 0, pillShape, 0)).toBe(
			true,
		);
		expect(hitTestNodeShape(pillShape.halfW + 14, 0, 0, 0, pillShape, 0)).toBe(
			false,
		);
		expect(hitTestNodeShape(0, pillShape.halfH + 14, 0, 0, pillShape, 0)).toBe(
			false,
		);

		// Year-bubble (merged with dual-ring): papers have core sphere + outer ring, ghosts are circles, notes are diamonds
		const bubblePaperShape = resolveNodeScreenShape(paper, {
			nodeStyle: "year-bubble",
			degree: 3,
			sizeBy: "citations",
			zoom: 1,
			hoverAmount: 0,
			isSelected: false,
		});
		const bubbleGhostShape = resolveNodeScreenShape(ghost, {
			nodeStyle: "year-bubble",
			degree: 2,
			sizeBy: "citations",
			zoom: 1,
			hoverAmount: 0,
			isSelected: false,
		});
		const bubbleNoteShape = resolveNodeScreenShape(note, {
			nodeStyle: "year-bubble",
			degree: 3,
			sizeBy: "citations",
			zoom: 1,
			hoverAmount: 0,
			isSelected: false,
		});
		expect(bubblePaperShape.kind).toBe("circle");
		if (bubblePaperShape.kind === "circle") {
			expect(bubblePaperShape.outerRadius).toBeGreaterThan(
				bubblePaperShape.coreRadius,
			);
			expect(bubblePaperShape.radius).toBe(bubblePaperShape.outerRadius);
		}
		expect(bubbleGhostShape.kind).toBe("circle");
		expect(bubbleNoteShape.kind).toBe("diamond");

		// Citation arrowhead must stop cleanly outside wide pill (never buried inside pill rect)
		const targetCenter = { x: 240, y: 0 };
		const arrow = solveEdgeArrowEndpoint(
			{ x: 0, y: 0 },
			{ x: 120, y: -18 },
			targetCenter,
			pillShape,
			3.5,
		);
		expect(arrow).not.toBeNull();
		if (arrow) {
			expect(
				isPointInsidePaddedShape(
					arrow.x - targetCenter.x,
					arrow.y - targetCenter.y,
					pillShape,
					3.0,
				),
			).toBe(false);
			// Arrow sits near the left exterior boundary of the pill (within a few px of gap)
			expect(Math.abs(arrow.x - targetCenter.x)).toBeGreaterThan(
				pillShape.halfW + 2.5,
			);
			expect(Math.abs(arrow.x - targetCenter.x)).toBeLessThan(
				pillShape.halfW + 12,
			);
		}

		// Pill camera fit reserves more horizontal breathing room than year-bubble
		const graph = computeActiveGraph(snapshot, {
			filters: DEFAULT_GRAPH_FILTERS,
			scope: "global",
			focusNodeId: null,
			depth: 1,
			searchQuery: "",
		});
		const positions = new Map([
			["papers/vaswani-2017", { x: -160, y: 0 }],
			["papers/flash3-2024", { x: 160, y: 0 }],
		]);
		const camBubble = computeFitCamera(graph, positions, {
			width: 420,
			height: 520,
			nodeStyle: "year-bubble",
		});
		const camPill = computeFitCamera(graph, positions, {
			width: 420,
			height: 520,
			nodeStyle: "compact-pill",
		});
		expect(camPill.zoom).toBeLessThan(camBubble.zoom);
	});

	it("maps older papers to airy cyan and newer papers to deep cobalt in year-bubble mode", () => {
		const snapshot = makeFixtureSnapshot();
		const span = computeYearSpan(snapshot.nodes);
		expect(span).toEqual({ minYear: 2017, maxYear: 2024 });

		const parseHsl = (col: string) => {
			const m = col.match(/hsl\((\d+),\s*(\d+)%,\s*(\d+)%\)/);
			expect(m).not.toBeNull();
			return {
				h: Number(m?.[1] ?? 0),
				s: Number(m?.[2] ?? 0),
				l: Number(m?.[3] ?? 0),
			};
		};

		// Light mode: older paper has lower hue (cyan) & higher lightness than newer paper (deep cobalt)
		const lightOld = parseHsl(computeYearBubbleColor(2017, span, false));
		const lightNew = parseHsl(computeYearBubbleColor(2024, span, false));
		expect(lightNew.h).toBeGreaterThan(lightOld.h);
		expect(lightNew.l).toBeLessThan(lightOld.l);

		// Dark mode: same chronological progression while keeping bright dark-surface readability
		const darkOld = parseHsl(computeYearBubbleColor(2017, span, true));
		const darkNew = parseHsl(computeYearBubbleColor(2024, span, true));
		expect(darkNew.h).toBeGreaterThan(darkOld.h);
		expect(darkNew.l).toBeLessThan(darkOld.l);
		expect(darkNew.l).toBeGreaterThanOrEqual(55);

		// Single-year vault falls back to a clean 4-year span without division by zero
		const singleSpan = computeYearSpan(snapshot.nodes.slice(0, 1));
		expect(singleSpan).toEqual({ minYear: 2013, maxYear: 2017 });
		expect(computeYearBubbleColor(null, singleSpan, false)).toMatch(/^hsl\(/);
	});

	it("collapses sparse years and dynamically aggregates dense months in timeline mode", () => {
		const sparseSnapshot: VaultGraphSnapshot = {
			nodes: [
				{
					kind: "paper",
					id: "papers/jan-2025",
					path: "papers/jan-2025",
					title: "Jan 2025 Paper",
					authors: ["Alice Smith"],
					year: 2025,
					venue: null,
					citationCount: 10,
					paperNotesCount: 0,
					mainNotePath: null,
					pdfPath: null,
					tags: [],
					doi: null,
					arxivId: null,
					excerpt: null,
				},
				{
					kind: "paper",
					id: "papers/nov-2025",
					path: "papers/nov-2025",
					title: "Nov 2025 arXiv Paper",
					authors: ["Bob Lee"],
					year: 2025,
					venue: null,
					citationCount: 20,
					paperNotesCount: 0,
					mainNotePath: null,
					pdfPath: null,
					tags: [],
					doi: null,
					arxivId: "2511.01234",
					excerpt: null,
				},
				{
					kind: "paper",
					id: "papers/mar-2026",
					path: "papers/mar-2026",
					title: "Mar 2026 Paper",
					authors: ["Carol Wu"],
					year: 2026,
					venue: null,
					citationCount: 5,
					paperNotesCount: 0,
					mainNotePath: null,
					pdfPath: null,
					tags: [],
					doi: null,
					arxivId: null,
					excerpt: null,
				},
			],
			edges: [],
		};
		const sparseGraph = computeActiveGraph(sparseSnapshot, {
			filters: DEFAULT_GRAPH_FILTERS,
			scope: "global",
			focusNodeId: null,
			depth: 1,
			searchQuery: "",
		});
		const sparseMonths = new Map<string, number | null>([
			["papers/jan-2025", 1],
			["papers/mar-2026", 3],
		]);
		const sparseAsc = computeLineageLayout(sparseGraph, null, 460, 620, {
			direction: "asc",
			nodeMonths: sparseMonths,
		});
		expect(sparseAsc.yearBands.map((b) => b.label)).toEqual(["2025", "2026"]);
		expect(sparseAsc.yearBands.every((b) => b.isYearStart === true)).toBe(true);

		const sparseDesc = computeLineageLayout(sparseGraph, null, 460, 620, {
			direction: "desc",
			nodeMonths: sparseMonths,
		});
		expect(sparseDesc.yearBands.map((b) => b.label)).toEqual(["2026", "2025"]);

		// Dense year (2025 across 8 distinct months) + sparse year (2024 across 2 months)
		const makePaper = (
			id: string,
			year: number,
			arxivId: string | null = null,
		) => ({
			kind: "paper" as const,
			id,
			path: id,
			title: id,
			authors: ["Author"],
			year,
			venue: null,
			citationCount: 10,
			paperNotesCount: 0,
			mainNotePath: null,
			pdfPath: null,
			tags: [],
			doi: null,
			arxivId,
			excerpt: null,
		});

		const denseNodes = [
			makePaper("papers/2024-feb", 2024, "2402.00001"),
			makePaper("papers/2024-sep", 2024, "2409.00002"),
			makePaper("papers/2025-m01", 2025, "2501.00001"),
			makePaper("papers/2025-m02", 2025, "2502.00001"),
			makePaper("papers/2025-m04", 2025, "2504.00001"),
			makePaper("papers/2025-m06a", 2025, "2506.00001"),
			makePaper("papers/2025-m06b", 2025, "2506.00002"),
			makePaper("papers/2025-m07a", 2025, "2507.00001"),
			makePaper("papers/2025-m07b", 2025, "2507.00002"),
			makePaper("papers/2025-m10", 2025, "2510.00001"),
			makePaper("papers/2025-m11a", 2025, "2511.00001"),
			makePaper("papers/2025-m11b", 2025, "2511.00002"),
			makePaper("papers/2025-m11c", 2025, "2511.00003"),
			makePaper("papers/2025-m12", 2025, "2512.00001"),
		];
		const denseGraph = computeActiveGraph(
			{ nodes: denseNodes, edges: [] },
			{
				filters: DEFAULT_GRAPH_FILTERS,
				scope: "global",
				focusNodeId: null,
				depth: 1,
				searchQuery: "",
			},
		);

		const denseAsc = computeLineageLayout(denseGraph, null, 640, 620, {
			direction: "asc",
		});
		expect(denseAsc.yearBands.map((b) => b.label)).toEqual([
			"2024",
			"2025.01–04",
			"2025.06–10",
			"2025.11–12",
		]);
		expect(denseAsc.yearBands.map((b) => b.isYearStart)).toEqual([
			true,
			true,
			false,
			false,
		]);
		for (let i = 1; i < denseAsc.yearBands.length; i++) {
			expect(denseAsc.yearBands[i]?.y).toBeGreaterThan(
				denseAsc.yearBands[i - 1]?.y ?? Number.NEGATIVE_INFINITY,
			);
		}

		const denseDesc = computeLineageLayout(denseGraph, null, 640, 620, {
			direction: "desc",
		});
		expect(denseDesc.yearBands.map((b) => b.label)).toEqual([
			"2025.10–12",
			"2025.04–07",
			"2025.01–02",
			"2024",
		]);
		expect(denseDesc.yearBands.map((b) => b.isYearStart)).toEqual([
			true,
			false,
			false,
			true,
		]);
		for (let i = 1; i < denseDesc.yearBands.length; i++) {
			expect(denseDesc.yearBands[i]?.y).toBeGreaterThan(
				denseDesc.yearBands[i - 1]?.y ?? Number.NEGATIVE_INFINITY,
			);
		}
	});

	it("prefers paper title short-names/acronyms over author surnames across graph labels", () => {
		expect(
			extractPaperTitleShortName(
				"Poco: Parallel Online Co-Verification of Tool Calls during Accelerated Reasoning",
			),
		).toBe("Poco");
		expect(extractPaperTitleShortName("R1: Reasoning Models")).toBe("R1");
		expect(
			extractPaperTitleShortName("ParallelSpec — Fast Speculative Decoding"),
		).toBe("ParallelSpec");

		expect(
			extractPaperTitleShortName(
				"Direct Preference Optimization (DPO): Your Language Model is Secretly a Reward Model",
			),
		).toBe("DPO");
		expect(
			extractPaperTitleShortName(
				"Parallel Online Co-Verification of Tool Calls (Poco)",
			),
		).toBe("Poco");
		expect(
			extractPaperTitleShortName(
				"Scaling Large Language Models (LLMs) with Parallel Decoding (ParaDec)",
			),
		).toBe("ParaDec");
		expect(
			extractPaperTitleShortName(
				"Scaling Laws for Large Language Models (LLMs)",
			),
		).toBeNull();

		expect(
			extractPaperTitleShortName(
				"DeepSeek-R1 Incentivizes Reasoning Capability in LLMs",
			),
		).toBe("DeepSeek-R1");
		expect(
			extractPaperTitleShortName("DiffuSpec accelerates speculative decoding"),
		).toBe("DiffuSpec");
		expect(
			extractPaperTitleShortName("EAGLE-2 Faster Inference of Language Models"),
		).toBe("EAGLE-2");
		expect(extractPaperTitleShortName("vLLM for High-Throughput Serving")).toBe(
			"vLLM",
		);

		expect(extractPaperTitleShortName("Attention Is All You Need")).toBeNull();
		expect(
			extractPaperTitleShortName("Online normalizer calculation for softmax"),
		).toBeNull();
		expect(
			extractPaperTitleShortName(
				"3D Gaussian Splatting for Real-Time Radiance Field Rendering",
			),
		).toBeNull();

		const snapshot = makeFixtureSnapshot();
		const vaswani = snapshot.nodes[0];
		const flash2 = snapshot.nodes[1];
		expect(vaswani && flash2).toBeTruthy();
		if (!vaswani || !flash2) return;

		expect(nodeCanvasLabel(vaswani)).toBe("Vaswani '17");
		expect(nodeShortLabel(vaswani)).toBe("Vaswani '17");
		expect(nodeCanvasLabel(flash2)).toBe("FlashAttention-2");
		expect(nodeShortLabel(flash2)).toBe("FlashAttention-2 '23");

		const dpoPaper = {
			...vaswani,
			id: "papers/dpo-2023",
			title:
				"Direct Preference Optimization (DPO): Your Language Model is Secretly a Reward Model",
			authors: ["Rafael Rafailov"],
			year: 2023,
		};
		expect(nodeCanvasLabel(dpoPaper)).toBe("DPO");
		expect(nodeShortLabel(dpoPaper)).toBe("DPO '23");
		expect(nodeLabelParts(dpoPaper, "year-bubble")).toEqual({
			label: "DPO",
			yearSuffix: "'23",
		});
	});
});
