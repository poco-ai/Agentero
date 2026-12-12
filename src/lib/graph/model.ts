import {
	type ActiveGraph,
	DEFAULT_GRAPH_FILTERS,
	type GraphDepth,
	type GraphEdge,
	type GraphFilters,
	type GraphNode,
	type GraphScope,
	type NodeRelationships,
	type VaultGraphSnapshot,
} from "./types";

function normalizeRelPath(raw: string): string {
	return raw.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
}

function truncateText(text: string, maxLen: number): string {
	const trimmed = text.trim();
	if (trimmed.length <= maxLen) return trimmed;
	return `${trimmed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function firstAuthorSurname(authors: readonly string[]): string | null {
	const first = authors[0]?.trim();
	if (!first) return null;
	if (first.includes(",")) {
		const surname = first.split(",")[0]?.trim();
		return surname || null;
	}
	const parts = first.split(/\s+/).filter(Boolean);
	return parts[parts.length - 1] ?? null;
}

/** Short label painted below a node on the canvas. */
export function nodeCanvasLabel(node: GraphNode): string {
	if (node.kind === "note") {
		const clean = node.title.replace(/\.md$/i, "");
		return truncateText(clean || node.id, 20);
	}
	if (node.kind === "paper_note") {
		const clean = node.title.replace(/\.md$/i, "");
		return truncateText(clean || node.id, 18);
	}
	// Paper or ghost: prefer compact prefix before colon if short & meaningful,
	// otherwise surname + year or truncated title.
	const title = node.title.trim();
	const colonIdx = title.indexOf(":");
	if (colonIdx >= 3 && colonIdx <= 20) {
		return title.slice(0, colonIdx).trim();
	}
	const surname = firstAuthorSurname(node.authors);
	if (surname && node.year != null) {
		return truncateText(`${surname} '${String(node.year).slice(-2)}`, 18);
	}
	return truncateText(title || node.id, 20);
}

/** Short citation-style label used in edge hover tooltips and ghost citer lists. */
export function nodeShortLabel(node: GraphNode): string {
	if (node.kind === "paper" || node.kind === "ghost") {
		const surname = firstAuthorSurname(node.authors);
		if (surname && node.year != null) {
			return `${surname} '${String(node.year).slice(-2)}`;
		}
		return nodeCanvasLabel(node);
	}
	return nodeCanvasLabel(node);
}

/** Compact author list for the inspector card. */
export function formatAuthors(
	authors: readonly string[],
	maxShown = 3,
): string {
	const clean = authors.map((a) => a.trim()).filter(Boolean);
	if (clean.length === 0) return "";
	if (clean.length <= maxShown) return clean.join(", ");
	return `${clean.slice(0, maxShown).join(", ")} et al.`;
}

/** Compact citation count formatter (e.g. 138400 -> "138.4k"). */
export function formatCompactCount(count: number): string {
	if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
	if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
	return String(count);
}

/** Check whether any filter or search differs from defaults. */
export function hasNonDefaultFilters(
	filters: GraphFilters,
	searchQuery: string,
): boolean {
	if (searchQuery.trim().length > 0) return true;
	return (
		filters.showNotes !== DEFAULT_GRAPH_FILTERS.showNotes ||
		filters.showPapers !== DEFAULT_GRAPH_FILTERS.showPapers ||
		filters.showGhosts !== DEFAULT_GRAPH_FILTERS.showGhosts ||
		filters.expandPaperNotes !== DEFAULT_GRAPH_FILTERS.expandPaperNotes ||
		filters.showWikilinks !== DEFAULT_GRAPH_FILTERS.showWikilinks ||
		filters.showCitations !== DEFAULT_GRAPH_FILTERS.showCitations ||
		filters.showBridges !== DEFAULT_GRAPH_FILTERS.showBridges
	);
}

/**
 * Resolve an active main-pane path or node ID to a graph node ID in `snapshot`.
 * - Exact node ID match wins (folding `paper_note` to `parentPaperId` when
 *   `expandPaperNotes` is false).
 * - Otherwise matches a paper's `pdfPath`, `mainNotePath`, or enclosing paper
 *   directory so opening any file inside a paper folder focuses that paper.
 */
export function resolveFocusNodeId(
	snapshot: VaultGraphSnapshot,
	candidateId: string | null | undefined,
	expandPaperNotes: boolean,
): string | null {
	if (!candidateId) return null;
	const normalized = normalizeRelPath(candidateId);
	if (!normalized) return null;

	const byId = new Map<string, GraphNode>();
	for (const node of snapshot.nodes) {
		byId.set(normalizeRelPath(node.id), node);
	}

	const exact = byId.get(normalized);
	if (exact) {
		if (exact.kind === "paper_note" && !expandPaperNotes) {
			return byId.has(normalizeRelPath(exact.parentPaperId))
				? exact.parentPaperId
				: exact.id;
		}
		return exact.id;
	}

	// Match paper pdfPath, mainNotePath, or file nested inside a paper folder
	let bestPaperMatch: { id: string; len: number } | null = null;
	for (const node of snapshot.nodes) {
		if (node.kind !== "paper") continue;
		if (node.pdfPath && normalizeRelPath(node.pdfPath) === normalized) {
			return node.id;
		}
		if (
			node.mainNotePath &&
			normalizeRelPath(node.mainNotePath) === normalized
		) {
			return node.id;
		}
		const paperPrefix = `${normalizeRelPath(node.path)}/`;
		if (normalized.startsWith(paperPrefix)) {
			if (!bestPaperMatch || paperPrefix.length > bestPaperMatch.len) {
				bestPaperMatch = { id: node.id, len: paperPrefix.length };
			}
		}
	}

	return bestPaperMatch?.id ?? null;
}

export interface ComputeActiveGraphOptions {
	filters: GraphFilters;
	scope: GraphScope;
	focusNodeId: string | null;
	depth: GraphDepth;
	searchQuery: string;
}

/**
 * Compute the currently visible subgraph from a backend `VaultGraphSnapshot`:
 * 1. Fold or unfold paper sub-notes & rewire `viaPaperNote` bridge edges.
 * 2. Filter nodes and edges by active layer/edge toggles.
 * 3. Apply Local 1-hop / 2-hop BFS when `scope === "local"` and a valid focus
 *    node is present in the allowed set.
 * 4. Compute per-node degrees and search matches.
 */
export function computeActiveGraph(
	snapshot: VaultGraphSnapshot,
	options: ComputeActiveGraphOptions,
): ActiveGraph {
	const { filters, scope, focusNodeId, depth, searchQuery } = options;

	const allNodeMap = new Map<string, GraphNode>();
	for (const node of snapshot.nodes) {
		allNodeMap.set(node.id, node);
	}

	const resolvedFocusId = resolveFocusNodeId(
		snapshot,
		focusNodeId,
		filters.expandPaperNotes,
	);

	// Step 1: Allowed node layers
	const allowedNodes = new Set<string>();
	for (const node of snapshot.nodes) {
		if (node.kind === "note" && !filters.showNotes) continue;
		if (node.kind === "paper" && !filters.showPapers) continue;
		if (node.kind === "ghost" && !filters.showGhosts) continue;
		if (node.kind === "paper_note" && !filters.expandPaperNotes) continue;
		allowedNodes.add(node.id);
	}

	// Step 2: Resolve & fold/unfold edges
	const resolvedEdges: GraphEdge[] = [];
	const foldedEdgeIndex = new Map<string, number>();

	for (const edge of snapshot.edges) {
		if (edge.kind === "paper_note_link") {
			if (!filters.expandPaperNotes) continue;
			if (allowedNodes.has(edge.source) && allowedNodes.has(edge.target)) {
				resolvedEdges.push({ ...edge });
			}
			continue;
		}
		if (edge.kind === "wikilink" && !filters.showWikilinks) continue;
		if (edge.kind === "citation" && !filters.showCitations) continue;
		if (edge.kind === "bridge" && !filters.showBridges) continue;

		let target = edge.target;
		if (
			edge.kind === "bridge" &&
			filters.expandPaperNotes &&
			edge.viaPaperNote &&
			allNodeMap.has(edge.viaPaperNote)
		) {
			target = edge.viaPaperNote;
		}

		if (edge.source === target) continue;
		if (!allowedNodes.has(edge.source) || !allowedNodes.has(target)) continue;

		// Dedupe parallel edges of the same (source, target, kind) when folded
		const key = `${edge.source}\0${target}\0${edge.kind}`;
		const existingIdx = foldedEdgeIndex.get(key);
		if (existingIdx !== undefined) {
			const existing = resolvedEdges[existingIdx];
			if (existing) {
				existing.weight += edge.weight;
				if (!existing.label && edge.label) {
					existing.label = edge.label;
				}
			}
		} else {
			foldedEdgeIndex.set(key, resolvedEdges.length);
			resolvedEdges.push({
				...edge,
				target,
			});
		}
	}

	// Step 3: Local BFS vs Global
	let visibleIds = new Set<string>(allowedNodes);
	if (
		scope === "local" &&
		resolvedFocusId &&
		allowedNodes.has(resolvedFocusId)
	) {
		visibleIds = new Set<string>([resolvedFocusId]);
		let frontier = new Set<string>([resolvedFocusId]);
		for (let hop = 0; hop < depth; hop++) {
			const next = new Set<string>();
			for (const edge of resolvedEdges) {
				if (frontier.has(edge.source) && !visibleIds.has(edge.target)) {
					visibleIds.add(edge.target);
					next.add(edge.target);
				}
				if (frontier.has(edge.target) && !visibleIds.has(edge.source)) {
					visibleIds.add(edge.source);
					next.add(edge.source);
				}
			}
			if (next.size === 0) break;
			frontier = next;
		}
	}

	const nodes = snapshot.nodes.filter((n) => visibleIds.has(n.id));
	const edges = resolvedEdges.filter(
		(e) => visibleIds.has(e.source) && visibleIds.has(e.target),
	);

	const nodeMap = new Map<string, GraphNode>();
	const degreeMap = new Map<string, number>();
	for (const node of nodes) {
		nodeMap.set(node.id, node);
		degreeMap.set(node.id, 0);
	}
	for (const edge of edges) {
		degreeMap.set(edge.source, (degreeMap.get(edge.source) ?? 0) + 1);
		degreeMap.set(edge.target, (degreeMap.get(edge.target) ?? 0) + 1);
	}

	// Step 4: Search match highlighting
	const query = searchQuery.trim().toLowerCase();
	const searchMatches = new Set<string>();
	if (query.length > 0) {
		for (const node of nodes) {
			if (matchesSearchQuery(node, query)) {
				searchMatches.add(node.id);
			}
		}
	}

	return {
		nodes,
		edges,
		nodeMap,
		degreeMap,
		searchMatches,
		resolvedFocusId,
	};
}

function matchesSearchQuery(node: GraphNode, lowerQuery: string): boolean {
	if (node.title.toLowerCase().includes(lowerQuery)) return true;
	if (node.id.toLowerCase().includes(lowerQuery)) return true;
	if (node.kind === "paper" || node.kind === "ghost") {
		if (node.authors.some((a) => a.toLowerCase().includes(lowerQuery))) {
			return true;
		}
		if (node.venue?.toLowerCase().includes(lowerQuery)) return true;
		if (node.year != null && String(node.year).includes(lowerQuery)) {
			return true;
		}
		if (node.doi?.toLowerCase().includes(lowerQuery)) return true;
		if (node.arxivId?.toLowerCase().includes(lowerQuery)) return true;
	}
	if (
		"tags" in node &&
		node.tags.some((t) => t.toLowerCase().includes(lowerQuery))
	) {
		return true;
	}
	return false;
}

/** Count relationships for a node across the full snapshot for the inspector card. */
export function countNodeRelationships(
	snapshot: VaultGraphSnapshot,
	nodeId: string,
): NodeRelationships {
	let citesOut = 0;
	let citedIn = 0;
	let wikis = 0;
	let bridges = 0;

	const seenWikis = new Set<string>();
	const seenBridges = new Set<string>();

	for (const edge of snapshot.edges) {
		if (edge.kind === "citation") {
			if (edge.source === nodeId) citesOut += 1;
			if (edge.target === nodeId) citedIn += 1;
		} else if (edge.kind === "wikilink") {
			if (edge.source === nodeId) seenWikis.add(edge.target);
			else if (edge.target === nodeId) seenWikis.add(edge.source);
		} else if (edge.kind === "bridge") {
			if (edge.source === nodeId) {
				seenBridges.add(edge.target);
			} else if (edge.target === nodeId || edge.viaPaperNote === nodeId) {
				seenBridges.add(edge.source);
			}
		}
	}

	wikis = seenWikis.size;
	bridges = seenBridges.size;
	return { citesOut, citedIn, wikis, bridges };
}
