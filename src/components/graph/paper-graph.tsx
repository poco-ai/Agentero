import { ArrowDownNarrowWide, ArrowUpNarrowWide, Expand } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { SimilarityGraphView } from "@/components/library/graph/library-graph";
import { Button } from "@/components/ui/button";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/core/utils";
import type { GraphScope } from "@/lib/graph";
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
		request?.relation ?? "timeline",
	);
	const [graphScope, setGraphScope] = useState<GraphScope>(() =>
		sidebar || seed ? "local" : "global",
	);
	const [lineageOrder, setLineageOrder] = useState<"asc" | "desc">("asc");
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
	const relation = canCompare ? mode : "timeline";
	const showTimelineControls = Boolean(vault) && relation === "timeline";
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
				seed: relation === "timeline" ? knowledgeFocus.current : origin,
				selection,
			},
		});
		selectLibrary();
		setRightSidebarOpenState(false);
	}
	const scopeControl = showTimelineControls ? (
		<GraphSegmentedControl<GraphScope>
			surface="glass"
			value={graphScope}
			onChange={setGraphScope}
			className="pointer-events-auto whitespace-nowrap"
			itemClassName={sidebar ? "px-2" : undefined}
			options={[
				{
					value: "local",
					label: t("sidebarGraph.scopeLocal"),
					title: t("sidebarGraph.scopeLocalHint"),
				},
				{
					value: "global",
					label: t("sidebarGraph.scopeGlobal"),
					title: t("sidebarGraph.scopeGlobalHint"),
				},
			]}
		/>
	) : null;

	const orderControl = showTimelineControls ? (
		<Tooltip>
			<TooltipTrigger asChild>
				<Button
					type="button"
					variant="ghost"
					size="icon-xs"
					aria-label={
						lineageOrder === "asc"
							? t("sidebarGraph.lineageOrderAsc")
							: t("sidebarGraph.lineageOrderDesc")
					}
					onClick={() =>
						setLineageOrder((prev) => (prev === "asc" ? "desc" : "asc"))
					}
					className="apple-glass-dock pointer-events-auto size-7 shrink-0 text-muted-foreground hover:text-foreground"
				>
					{lineageOrder === "asc" ? (
						<ArrowDownNarrowWide className="size-3.5" aria-hidden />
					) : (
						<ArrowUpNarrowWide className="size-3.5" aria-hidden />
					)}
				</Button>
			</TooltipTrigger>
			<TooltipContent side="top">
				{lineageOrder === "asc"
					? t("sidebarGraph.lineageOrderAsc")
					: t("sidebarGraph.lineageOrderDesc")}
			</TooltipContent>
		</Tooltip>
	) : null;

	return (
		<div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
			{canCompare && sidebar && vault && relation === "similarity" && (
				<Button
					size="icon-xs"
					variant="ghost"
					title={t("sidebarGraph.expand")}
					aria-label={t("sidebarGraph.expand")}
					onClick={expand}
					className="apple-glass-dock absolute top-2.5 right-2.5 z-20 text-muted-foreground hover:text-foreground"
				>
					<Expand />
				</Button>
			)}
			{relation === "timeline" ? (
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
						scope={graphScope}
						onScopeChange={setGraphScope}
						lineageOrder={lineageOrder}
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
			{(canCompare || showTimelineControls) && (
				<TooltipProvider delayDuration={300}>
					{!canCompare ? (
						<div
							className={cn(
								"pointer-events-none absolute bottom-2.5 left-1/2 z-20 flex max-w-[calc(100%-1.25rem)] -translate-x-1/2 items-center",
								sidebar ? "gap-1" : "gap-1.5",
							)}
						>
							{scopeControl}
							{orderControl}
						</div>
					) : (
						<div
							className={cn(
								"pointer-events-none absolute inset-x-2.5 bottom-2.5 z-20 grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center",
								sidebar ? "gap-1" : "gap-1.5",
							)}
						>
							<div className="pointer-events-none flex min-w-0 items-center justify-end">
								{scopeControl}
							</div>
							<div className="pointer-events-none flex items-center justify-center">
								<GraphSegmentedControl
									surface="glass"
									value={relation}
									className="pointer-events-auto whitespace-nowrap"
									itemClassName={sidebar ? "px-2" : undefined}
									options={[
										{
											value: "timeline",
											label: t("sidebarGraph.layoutLineage"),
										},
										{
											value: "similarity",
											label: t("sidebarGraph.similarity"),
										},
									]}
									onChange={(next) => {
										setMode(next);
										setSelection(null);
										setOrigin(seed);
									}}
								/>
							</div>
							<div className="pointer-events-none flex min-w-0 items-center justify-start">
								{orderControl}
							</div>
						</div>
					)}
				</TooltipProvider>
			)}
		</div>
	);
}
