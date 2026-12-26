import {
	type ActiveGraph,
	DEFAULT_GRAPH_FILTERS,
	type GraphDepth,
	type GraphEdge,
	type GraphFilters,
	type GraphGhostNode,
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

const GENERIC_TITLE_ACRONYMS = new Set([
	"llm",
	"llms",
	"vlm",
	"vlms",
	"mllm",
	"mllms",
	"nlp",
	"ml",
	"ai",
	"cv",
	"rl",
	"dl",
	"gpu",
	"gpus",
	"cpu",
	"cpus",
	"api",
	"apis",
	"pdf",
	"qa",
	"ui",
	"ux",
	"os",
	"ir",
	"sft",
	"rlhf",
	"cot",
	"rag",
	"moe",
	"kv",
	"tp",
	"pp",
	"dp",
	"2d",
	"3d",
	"4d",
	"i",
	"ii",
	"iii",
	"iv",
]);

function isDistinctiveShortToken(token: string): boolean {
	if (token.length < 2 || token.length > 20) return false;
	if (GENERIC_TITLE_ACRONYMS.has(token.toLowerCase())) return false;
	const hasInternalCaps =
		/[a-z][A-Z]/.test(token) || /^[A-Z]{2,}[a-z]+[A-Z]/.test(token);
	const upperCount = token.match(/[A-Z]/g)?.length ?? 0;
	const isUpperAcronym =
		/^[A-Z][A-Z0-9._-]{1,15}$/.test(token) && upperCount >= 2;
	const hasLetterAndDigit =
		/^(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9._-]{2,18}$/.test(token) &&
		!/^\d+[A-Za-z]$/.test(token);
	return hasInternalCaps || isUpperAcronym || hasLetterAndDigit;
}

/**
 * Extract a concise title short-name / acronym from a paper title when one exists
 * (e.g. `Poco: ...` -> `Poco`, `... (DPO)` -> `DPO`, `DeepSeek-R1 ...` -> `DeepSeek-R1`).
 * Returns `null` for descriptive prose titles without a distinctive short name so callers
 * can fall back to author surname.
 */
export function extractPaperTitleShortName(rawTitle: string): string | null {
	const title = rawTitle.trim().replace(/\s+/g, " ");
	if (!title) return null;

	// 1. Concise prefix before subtitle separator (":", "：", or spaced dash)
	const sepMatch = title.match(/(?::|：|\s[—–-]\s)/);
	if (sepMatch && sepMatch.index !== undefined) {
		const prefix = title
			.slice(0, sepMatch.index)
			.trim()
			.replace(/^["'“‘`]+|["'”’`]+$/g, "");
		const words = prefix.split(/\s+/).filter(Boolean).length;
		if (
			prefix.length >= 2 &&
			prefix.length <= 24 &&
			(prefix.length <= 20 || words <= 3) &&
			!GENERIC_TITLE_ACRONYMS.has(prefix.toLowerCase())
		) {
			return prefix;
		}
	}

	// 2. Parenthetical short name / acronym: "(DPO)", "(Poco)", "(ParaDec)"
	for (const match of title.matchAll(/[（(]([^()（）]{2,20})[）)]/g)) {
		const inner = match[1]?.trim() ?? "";
		if (!inner || inner.includes(",")) continue;
		if (inner.split(/\s+/).filter(Boolean).length > 2) continue;
		if (GENERIC_TITLE_ACRONYMS.has(inner.toLowerCase())) continue;
		if (
			/^\d{4}$/.test(inner) ||
			/^(?:v?\d+(?:\.\d+)*|part\s+[ivx\d]+|extended|preprint|draft|survey|review|icml|neurips|iclr|acl|emnlp|cvpr|iccv|eccv|aaai|arxiv|technical\s+report)/i.test(
				inner,
			)
		) {
			continue;
		}
		if (
			isDistinctiveShortToken(inner) ||
			/^[A-Z][a-zA-Z0-9-]{1,17}$/.test(inner)
		) {
			return inner;
		}
	}

	// 3. Distinctive coined leading token without a colon
	const firstToken =
		title.split(/\s+/)[0]?.replace(/^["'“‘`(]+|[,;."”’')]+$/g, "") ?? "";
	if (isDistinctiveShortToken(firstToken)) {
		return firstToken;
	}

	// 4. Inherently concise 1–2 word title
	if (
		title.length <= 18 &&
		title.split(/\s+/).filter(Boolean).length <= 2 &&
		!GENERIC_TITLE_ACRONYMS.has(title.toLowerCase())
	) {
		return title;
	}

	return null;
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
	// Paper or ghost: prefer title short-name/acronym, otherwise surname + year or truncated title.
	const titleShort = extractPaperTitleShortName(node.title);
	if (titleShort) {
		return truncateText(titleShort, 20);
	}
	const surname = firstAuthorSurname(node.authors);
	if (surname && node.year != null) {
		return truncateText(`${surname} '${String(node.year).slice(-2)}`, 18);
	}
	return truncateText(node.title.trim() || node.id, 20);
}

/** Short citation-style label used in edge hover tooltips and ghost citer lists. */
export function nodeShortLabel(node: GraphNode): string {
	if (node.kind === "paper" || node.kind === "ghost") {
		const titleShort = extractPaperTitleShortName(node.title);
		if (titleShort) {
			const short = truncateText(titleShort, 18);
			return node.year != null
				? `${short} '${String(node.year).slice(-2)}`
				: short;
		}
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

/** Total distinct library papers connected to an unimported ghost node. */
export function ghostLinkCount(node: GraphGhostNode): number {
	const refs = node.coCitedBy ?? [];
	const citers = node.citesLibrary ?? [];
	if (citers.length === 0) return refs.length;
	if (refs.length === 0) return citers.length;
	return new Set([...refs, ...citers]).size;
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
		filters.showReferencedGhosts !==
			DEFAULT_GRAPH_FILTERS.showReferencedGhosts ||
		filters.showCitingGhosts !== DEFAULT_GRAPH_FILTERS.showCitingGhosts ||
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
		if (node.kind === "ghost") {
			if (!filters.showGhosts) continue;
			const dir = node.direction ?? "referenced";
			const matchRef =
				filters.showReferencedGhosts &&
				(dir === "referenced" || dir === "both");
			const matchCiting =
				filters.showCitingGhosts && (dir === "citing" || dir === "both");
			if (!matchRef && !matchCiting) continue;
		}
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
