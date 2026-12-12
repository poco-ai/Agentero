import type {
	SimilarityGraph,
	SimilarityLink,
	SimilarityPaper,
} from "@/lib/core/bindings";
import { type SimNodeState, stepForceLayout, syncSimNodes } from "@/lib/graph";
import { firstAuthorSurname } from "@/lib/graph/model";

type Link = SimilarityLink & { score: number };
export type PaperNetwork = { nodes: SimilarityPaper[]; edges: Link[] };
export function paperLabel(p: SimilarityPaper) {
	const name = firstAuthorSurname(p.authors) || p.title || p.id;
	return (
		(name.length > 17 ? `${name.slice(0, 16)}…` : name) +
		(p.year ? `, ${p.year}` : "")
	);
}

// Candidate papers can form their own island. Only show recommendations
// reachable from the seed, while retaining every library paper in scope.
export function connectedCandidates(graph: SimilarityGraph, query: string) {
	const seed = graph.nodes.find((n) => !n.external && n.query === query);
	const adjacent = new Map(
		graph.nodes
			.filter((n) => !n.external || n.title)
			.map((n) => [n.id, new Set<string>()]),
	);
	for (const link of graph.edges) {
		if (!link.score || !adjacent.has(link.source) || !adjacent.has(link.target))
			continue;
		adjacent.get(link.source)?.add(link.target);
		adjacent.get(link.target)?.add(link.source);
	}
	const seen = new Set(seed ? [seed.id] : []);
	for (const id of seen) {
		for (const neighbor of adjacent.get(id) ?? []) seen.add(neighbor);
	}
	return {
		...graph,
		nodes: graph.nodes.filter((n) => !n.external || seen.has(n.id)),
	};
}

// Include a maximum spanning forest so thinning does not break weak bridges.
export function neighborhood(graph: SimilarityGraph) {
	const adjacent = new Map(
		graph.nodes.map((p) => [p.id, new Map<string, Link>()]),
	);
	const parents = new Map<string, string>();
	function root(id: string): string {
		const parent = parents.get(id);
		if (!parent) return id;
		const top = root(parent);
		parents.set(id, top);
		return top;
	}
	const edges: Link[] = [];
	for (const edge of graph.edges
		.filter((e): e is Link => e.score !== null && e.score > 0)
		.sort((a, b) => b.score - a.score)) {
		const { source, target } = edge;
		const a = adjacent.get(source),
			b = adjacent.get(target);
		if (!a || !b || edge.score <= 0) continue;
		const x = root(source),
			y = root(target);
		if (x === y && a.size >= 5 && b.size >= 5) continue;
		if (x !== y) parents.set(x, y);
		a.set(target, edge);
		b.set(source, edge);
		edges.push(edge);
	}
	const weight = (id: string) =>
		Array.from(adjacent.get(id)?.values() ?? []).reduce(
			(sum, edge) => sum + edge.score,
			0,
		);
	const hub = graph.nodes.reduce<SimilarityPaper | undefined>(
		(best, p) => (!best || weight(p.id) > weight(best.id) ? p : best),
		undefined,
	);
	return { nodes: graph.nodes, edges, adjacent, hub };
}

export function shortestPath(
	graph: ReturnType<typeof neighborhood>,
	start: string,
	end: string,
) {
	const remaining = new Set(graph.adjacent.keys()),
		cost = new Map([[start, 0]]),
		back = new Map<string, string>();
	while (remaining.size) {
		let best = Infinity,
			id: string | undefined;
		for (const key of remaining) {
			const d = cost.get(key) ?? Infinity;
			if (d < best) {
				best = d;
				id = key;
			}
		}
		if (!id) return [];
		if (id === end) {
			const path = [end];
			let prev = back.get(end);
			while (prev) {
				path.unshift(prev);
				prev = back.get(prev);
			}
			return path;
		}
		remaining.delete(id);
		for (const [next, edge] of graph.adjacent.get(id) ?? []) {
			const value = best + 1 / edge.score;
			if (value < (cost.get(next) ?? Infinity)) {
				cost.set(next, value);
				back.set(next, id);
			}
		}
	}
	return [];
}

export function radius(p: SimilarityPaper) {
	return (
		6 +
		Math.min(26, 1.28 * Math.log10(1 + Math.max(0, p.citationCount ?? 0)) ** 2)
	);
}

export function yearColor(t: number) {
	return `color-mix(in oklab, var(--map-new) ${100 * t}%, var(--map-old))`;
}

export function colorScale(nodes: SimilarityPaper[]) {
	const years = [
		...new Set(nodes.flatMap((p) => (p.year ? [p.year] : []))),
	].sort((a, b) => a - b);
	const color = (p: SimilarityPaper) => {
		if (!p.year) return "var(--muted-foreground)";
		const t =
			years.length < 2 ? 0.5 : years.indexOf(p.year) / (years.length - 1);
		return yearColor(t);
	};
	return { color, years };
}

export function layout(
	graph: PaperNetwork,
	origin: string,
	previous: Map<string, SimNodeState>,
) {
	const radii = new Map(graph.nodes.map((p) => [p.id, radius(p)]));
	const positions = syncSimNodes(
		new Map(
			[...previous]
				.filter(([id]) => radii.has(id))
				.map(([id, p]) => [id, { ...p }]),
		),
		graph.nodes,
		origin,
	);
	for (let i = 0; i < 165; i++) {
		if (
			stepForceLayout(positions, graph, {
				scope: "local",
				focusNodeId: origin,
				draggingNodeId: null,
				radii,
			}) < 0.08
		)
			break;
	}
	return positions;
}
