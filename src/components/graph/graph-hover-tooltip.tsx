import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/core/utils";
import { type GraphNode, ghostLinkCount, nodeShortLabel } from "@/lib/graph";
import { MOTION_MS } from "@/lib/platform/motion";
import type { GraphHoverState } from "./graph-canvas";

/**
 * Floating micro-tooltip for hovered canvas nodes and edges.
 * Retains the last tooltip snapshot briefly while fading out so leaving a
 * node or edge dissolves smoothly instead of popping away abruptly.
 */
export function GraphHoverTooltip({
	hover,
	nodeMap,
	viewportWidth,
}: {
	hover: GraphHoverState;
	nodeMap: ReadonlyMap<string, GraphNode>;
	viewportWidth: number;
}) {
	const { t } = useTranslation("app");
	const [snapshot, setSnapshot] = useState<NonNullable<GraphHoverState> | null>(
		hover,
	);
	const [shown, setShown] = useState(false);

	useEffect(() => {
		if (hover) {
			setSnapshot(hover);
			// Ensure first mount transitions cleanly from opacity-0 -> opacity-100
			const rafId = requestAnimationFrame(() => setShown(true));
			return () => cancelAnimationFrame(rafId);
		}
		setShown(false);
		const timer = window.setTimeout(() => {
			setSnapshot(null);
		}, MOTION_MS.fast + 20);
		return () => window.clearTimeout(timer);
	}, [hover]);

	if (!snapshot) return null;

	const left = Math.max(122, Math.min(viewportWidth - 122, snapshot.x));
	const top = Math.max(76, snapshot.y - 10);

	return (
		<div
			style={{ left, top, transform: "translate(-50%, -100%)" }}
			className="pointer-events-none absolute z-20"
		>
			<div
				className={cn(
					"apple-glass-popover max-w-[236px] origin-bottom rounded-lg px-2.5 py-1.5 text-xs transition-[opacity,transform] duration-(--motion-duration-fast) ease-(--motion-ease-out) will-change-[transform,opacity]",
					shown
						? "translate-y-0 scale-100 opacity-100"
						: "translate-y-1 scale-[0.96] opacity-0",
				)}
			>
				{snapshot.kind === "node" ? (
					<NodeTooltipBody node={snapshot.node} t={t} />
				) : (
					<EdgeTooltipBody edge={snapshot.edge} nodeMap={nodeMap} t={t} />
				)}
			</div>
		</div>
	);
}

type AppT = ReturnType<typeof useTranslation<"app">>["t"];

function NodeTooltipBody({ node, t }: { node: GraphNode; t: AppT }) {
	let badge: string;
	if (node.kind === "paper") {
		const meta = node.venue ?? (node.year !== null ? String(node.year) : null);
		badge = meta
			? `${t("sidebarGraph.kindPaper")} · ${meta}`
			: t("sidebarGraph.kindPaper");
	} else if (node.kind === "ghost") {
		const refCount = node.coCitedBy?.length ?? 0;
		const citingCount = node.citesLibrary?.length ?? 0;
		const parts = [t("sidebarGraph.kindGhost")];
		if (refCount > 0) {
			parts.push(t("sidebarGraph.coCitedByCount", { count: refCount }));
		}
		if (citingCount > 0) {
			parts.push(t("sidebarGraph.citesLibraryCount", { count: citingCount }));
		}
		if (parts.length === 1 && node.year !== null) {
			parts.push(String(node.year));
		}
		badge = parts.join(" · ");
	} else if (node.kind === "paper_note") {
		badge = t("sidebarGraph.kindPaperNote");
	} else {
		badge = t("sidebarGraph.kindNote");
	}

	const hint =
		node.kind === "ghost" && ghostLinkCount(node) > 0
			? t("sidebarGraph.tooltipGhostHint")
			: t("sidebarGraph.tooltipHint");

	return (
		<>
			<div className="mb-0.5 truncate font-medium text-[10px] text-muted-foreground">
				{badge}
			</div>
			<div className="line-clamp-2 font-semibold text-foreground leading-snug">
				{node.title}
			</div>
			<div className="mt-1 text-[10px] text-muted-foreground/80">{hint}</div>
		</>
	);
}

function EdgeTooltipBody({
	edge,
	nodeMap,
	t,
}: {
	edge: Extract<NonNullable<GraphHoverState>, { kind: "edge" }>["edge"];
	nodeMap: ReadonlyMap<string, GraphNode>;
	t: AppT;
}) {
	const src = nodeMap.get(edge.source);
	const dst = nodeMap.get(edge.target);
	const srcLabel = src ? nodeShortLabel(src) : edge.source;
	const dstLabel = dst ? nodeShortLabel(dst) : edge.target;

	let relationLabel: string;
	let subtitle = edge.label ?? null;
	if (edge.kind === "similarity") {
		relationLabel = `${srcLabel} ↔ ${dstLabel}`;
		subtitle = `${t("sidebarGraph.similarity")} · ${(edge.weight * 100).toFixed(1)}%`;
	} else if (edge.kind === "citation") {
		relationLabel = t("sidebarGraph.edgeCites", {
			source: srcLabel,
			target: dstLabel,
		});
	} else if (edge.kind === "bridge") {
		relationLabel = t("sidebarGraph.edgeBridgeTooltip", {
			source: srcLabel,
			target: dstLabel,
		});
	} else if (edge.kind === "paper_note_link") {
		relationLabel = t("sidebarGraph.edgePaperNote");
	} else {
		relationLabel = t("sidebarGraph.edgeWikilink");
	}

	return (
		<>
			<div className="font-semibold text-[10px] text-foreground">
				{relationLabel}
			</div>
			{subtitle ? (
				<div className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">
					{subtitle}
				</div>
			) : null}
		</>
	);
}
