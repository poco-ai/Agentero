import { Expand } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { SimilarityGraphView } from "@/components/library/graph/library-graph";
import { Button } from "@/components/ui/button";
import { type GraphRequest, libraryStore } from "@/lib/paper/library-store";
import type { PaperMetadata } from "@/lib/paper/types";
import { setRightSidebarOpenState } from "@/lib/shell/ui-store";
import { selectLibrary } from "@/lib/workspace/actions";
import { GraphSegmentedControl } from "./graph-segmented-control";
import { KnowledgeGraph } from "./knowledge-graph";

type Props = {
	vault?: string | null;
	papers: PaperMetadata[];
	visible: boolean;
	seed: string | null;
	sidebar?: boolean;
	canCompare?: boolean;
	filtered?: boolean;
	parentDir?: string;
	request?: GraphRequest;
	onOpen: (paper: PaperMetadata) => void;
};
export function PaperGraph({
	vault,
	sidebar = false,
	canCompare = true,
	filtered,
	seed,
	request,
	papers,
	visible,
	onOpen,
	parentDir,
}: Props) {
	const { t } = useTranslation("app");
	const [mode, setMode] = useState<GraphRequest["relation"]>(
		request?.relation ?? (sidebar ? "knowledge" : "similarity"),
	);
	const knowledgeFocus = useRef(seed);
	const [origin, setOrigin] = useState(seed);
	const [selection, setSelection] = useState<string | null>(
		request?.selection ?? null,
	);
	const [previous, setPrevious] = useState({ seed, request });
	if (previous.seed !== seed || previous.request !== request) {
		setPrevious({ seed, request });
		setOrigin(seed);
		setSelection(request?.selection ?? null);
		if (request) setMode(request.relation);
	}
	const relation = canCompare ? mode : "knowledge";
	const paths = useMemo(
		() => (filtered ? new Set(papers.map((p) => p.path)) : undefined),
		[filtered, papers],
	);
	const scope = useMemo(() => {
		if (!seed || (!sidebar && !request)) return papers;
		if (!sidebar) {
			const first = papers.filter(
				(p) => p.path === seed || p.path === request?.selection,
			);
			return [...first, ...papers.filter((p) => !first.includes(p))];
		}
		const focus = papers.find((p) => p.path === seed);
		return focus
			? [focus, ...papers.filter((p) => p !== focus)].slice(0, 120)
			: [];
	}, [sidebar, seed, papers, request]);
	function expand() {
		if (!vault) return;
		libraryStore.setState({
			query: "",
			graphRequest: {
				vault,
				relation,
				seed: relation === "knowledge" ? knowledgeFocus.current : origin,
				selection,
			},
		});
		selectLibrary();
		setRightSidebarOpenState(false);
	}
	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col">
			{canCompare && (
				<div className="flex items-center justify-between gap-1 px-2 py-1">
					<GraphSegmentedControl
						surface="muted"
						value={relation}
						options={[
							{ value: "knowledge", label: t("sidebarGraph.knowledge") },
							{ value: "similarity", label: t("sidebarGraph.similarity") },
						]}
						onChange={(next) => {
							setMode(next);
							setSelection(null);
							setOrigin(seed);
						}}
					/>
					{sidebar && vault && relation === "similarity" && (
						<Button
							size="icon-xs"
							variant="ghost"
							title={t("sidebarGraph.expand")}
							aria-label={t("sidebarGraph.expand")}
							onClick={expand}
						>
							<Expand />
						</Button>
					)}
				</div>
			)}
			{relation === "knowledge" ? (
				<div className="min-h-0 flex-1">
					<KnowledgeGraph
						compact={sidebar}
						onExpand={sidebar && vault ? expand : undefined}
						onFocusChange={(id) => {
							knowledgeFocus.current = id;
						}}
						visible={visible}
						activeNodeId={origin}
						selection={selection}
						onSelection={setSelection}
						paths={paths}
						parentDir={parentDir}
					/>
				</div>
			) : (
				<SimilarityGraphView
					key={seed}
					compact={sidebar}
					vault={vault}
					rows={scope}
					visible={visible}
					seed={origin}
					onSeed={setOrigin}
					onOpen={onOpen}
					parentDir={parentDir ?? ""}
					initialSelection={selection}
					onSelection={setSelection}
				/>
			)}
		</div>
	);
}
