import { useCallback, useEffect, useRef, useState } from "react";
import { commands, type SimilarityGraph } from "@/generated/bindings";
import { errorText } from "@/lib/core/error";
import { callCommand } from "@/lib/platform/ipc";
import { notifyError } from "@/lib/platform/notify";

import { connectedCandidates } from "./model";

const empty: SimilarityGraph = { nodes: [], edges: [] };
const inFlight = new Map<string, Promise<unknown>>();
function enrich(vault: string, queries: string[]) {
	const id = JSON.stringify([vault, queries]);
	let work = inFlight.get(id);
	if (!work) {
		work = callCommand(() =>
			commands.libraryGraphEnrich(vault, queries),
		).finally(() => inFlight.delete(id));
		inFlight.set(id, work);
	}
	return work;
}

// A scope change invalidates the previous result, including a late response after cancellation.
export function useSimilarity(
	vault: string,
	paths: string[],
	visible: boolean,
	localOnly = false,
) {
	const scope = JSON.stringify(paths);
	const generation = useRef(0);
	const [result, setResult] = useState({ scope, graph: empty });
	const [progress, setProgress] = useState<number | null>(null);
	const [failed, setFailed] = useState(false);
	const [exploring, setExploring] = useState(false);
	const [pending, setPending] = useState(true);
	const run = useCallback(
		async (action: "load" | "refresh" | "explore", origin?: string) => {
			const ticket = ++generation.current;
			const alive = () => generation.current === ticket;
			const paths: string[] = JSON.parse(scope);
			setFailed(false);
			setProgress(0);
			setExploring(action === "explore");
			const read = async (extra: string[] = []) => {
				const graph = await callCommand(() =>
					commands.librarySimilarityGraph(vault, paths, extra),
				);
				if (alive()) {
					setResult({
						scope,
						graph:
							origin && extra.length
								? connectedCandidates(graph, origin)
								: graph,
					});
					setPending(false);
				}
				return graph;
			};
			try {
				const first = await read();
				if (!alive()) return;
				if (localOnly) return;
				const queries = first.nodes.flatMap((n) =>
					n.query && (n.stale || action === "refresh") ? [n.query] : [],
				);

				if (action === "explore" && origin) {
					if (queries.includes(origin)) await enrich(vault, [origin]);
					if (!alive()) return;
					const candidates = await callCommand(() =>
						commands.libraryGraphDiscover(vault, origin),
					);
					if (!alive()) return;
					await read(candidates);
					return;
				}
				for (let i = 0; i < queries.length && alive(); i += 8) {
					const batch = queries.slice(i, i + 8);
					await enrich(vault, batch);
					if (!alive()) return;
					setProgress(Math.round(((i + batch.length) / queries.length) * 100));
					await read();
				}
			} catch (e) {
				if (alive()) {
					setFailed(true);
					if (action !== "load") notifyError(errorText(e));
				}
			} finally {
				if (alive()) {
					setPending(false);
					setProgress(null);
				}
			}
		},
		[scope, vault, localOnly],
	);
	const stop = useCallback(() => {
		generation.current++;
		setProgress(null);
		setPending(false);
	}, []);
	useEffect(() => {
		if (!visible || !vault || scope === "[]") {
			stop();
			return;
		}
		setPending(true);
		const timer = setTimeout(() => void run("load"), 140);
		return () => {
			clearTimeout(timer);
			generation.current++;
		};
	}, [run, visible, vault, scope, stop]);
	return {
		graph: result.scope === scope ? result.graph : empty,
		pending,
		progress,
		failed,
		run,
		stop,
		exploring,
	};
}
