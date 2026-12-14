import {
	BookOpen,
	Download,
	FileText,
	Loader2,
	LocateFixed,
	X,
} from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { QuietIconButton } from "@/components/ui/quiet-icon-button";
import { MOTION_MS } from "@/lib/core/motion";
import { cn } from "@/lib/core/utils";
import {
	formatAuthors,
	type GraphEdge,
	type GraphGhostNode,
	type GraphNode,
	type GraphNoteNode,
	type GraphPaperNode,
	type GraphPaperNoteNode,
	type NodeRelationships,
	nodeShortLabel,
} from "@/lib/graph";
import type { PaperMetadata } from "@/lib/paper/types";

/** Matches `--motion-ease-out` in `src/index.css`. */
const MOTION_EASE_OUT = [0.25, 1, 0.5, 1] as const;

export interface GraphInspectorCardProps {
	node: GraphNode;
	paperRecord?: PaperMetadata;
	relationships: NodeRelationships;
	edges?: readonly GraphEdge[];
	allNodeMap: ReadonlyMap<string, GraphNode>;
	isFocused: boolean;
	isImportingGhost: boolean;
	onClose: () => void;
	onSelectNode?: (nodeId: string) => void;
	onRecenter: (nodeId: string) => void;
	onOpenPaperPdf?: (node: GraphPaperNode) => void;
	onOpenPaperNote?: (node: GraphPaperNode | GraphPaperNoteNode) => void;
	onOpenNote?: (node: GraphNoteNode) => void;
	onImportGhostPaper?: (node: GraphGhostNode) => void;
	hasMinimap?: boolean;
}

type ConnectedPeer = {
	node: GraphNode;
	relation: string;
	priority: number;
};

function peerDotClass(kind: GraphNode["kind"]) {
	if (kind === "paper")
		return "size-3 shrink-0 rounded-full bg-[#2563eb] dark:bg-[#60a5fa]";
	if (kind === "ghost")
		return "size-3 shrink-0 rounded-full border border-muted-foreground/75 border-dashed bg-muted-foreground/15";
	if (kind === "paper_note")
		return "size-3 shrink-0 rounded-full border border-[#2563eb] bg-[#2563eb]/20 dark:border-[#60a5fa] dark:bg-[#60a5fa]/25";
	return "size-3 shrink-0 rounded-full bg-[#6d5ce7] dark:bg-[#a78bfa]";
}

export function GraphInspectorCard({
	node,
	paperRecord,
	relationships,
	edges,
	allNodeMap,
	isFocused,
	isImportingGhost,
	onClose,
	onSelectNode,
	onRecenter,
	onOpenPaperPdf,
	onOpenPaperNote,
	onOpenNote,
	onImportGhostPaper,
	hasMinimap = true,
}: GraphInspectorCardProps) {
	const { t } = useTranslation("app");
	const { t: tMap } = useTranslation("sidebar", {
		keyPrefix: "papersLibrary.map",
	});
	const reduceMotion = useReducedMotion();

	const connectedPeers = useMemo<ConnectedPeer[]>(() => {
		if (!edges?.length) return [];
		const seen = new Set<string>();
		const list: ConnectedPeer[] = [];
		for (const edge of edges) {
			if (edge.source !== node.id && edge.target !== node.id) continue;
			const outgoing = edge.source === node.id;
			const peerId = outgoing ? edge.target : edge.source;
			if (peerId === node.id || seen.has(peerId)) continue;
			const peer = allNodeMap.get(peerId);
			if (!peer) continue;
			seen.add(peerId);

			let relation: string;
			let priority = 2;
			if (edge.kind === "citation") {
				const arrow = outgoing ? "→" : "←";
				const year =
					peer.kind === "paper" || peer.kind === "ghost" ? peer.year : null;
				relation = year !== null ? `${arrow} ${year}` : arrow;
				priority = peer.kind === "ghost" ? 3 : 0;
			} else if (edge.kind === "bridge") {
				relation =
					peer.kind === "paper"
						? t("sidebarGraph.kindPaper")
						: t("sidebarGraph.kindNote");
				priority = 1;
			} else if (edge.kind === "paper_note_link") {
				relation = t("sidebarGraph.kindPaperNote");
				priority = 1;
			} else {
				relation = t("sidebarGraph.kindNote");
				priority = 2;
			}
			list.push({ node: peer, relation, priority });
		}
		list.sort((a, b) => a.priority - b.priority);
		return list.slice(0, 6);
	}, [edges, node.id, allNodeMap, t]);

	return (
		<motion.div
			role="dialog"
			aria-label={node.title}
			initial={
				reduceMotion ? { opacity: 0 } : { opacity: 0, y: -6, scale: 0.985 }
			}
			animate={reduceMotion ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
			exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: -6, scale: 0.985 }}
			transition={
				reduceMotion
					? { duration: 0 }
					: {
							duration: MOTION_MS.normal / 1000,
							ease: MOTION_EASE_OUT,
						}
			}
			className={cn(
				"apple-glass-popover agentero-scroll absolute top-11 right-2.5 z-30 w-[min(320px,calc(100%-1.25rem))] overflow-y-auto rounded-xl p-3.5 text-xs will-change-[transform,opacity]",
				hasMinimap ? "max-h-[calc(100%-188px)]" : "max-h-[calc(100%-96px)]",
			)}
		>
			<AnimatePresence mode="wait" initial={false}>
				<motion.div
					key={node.id}
					aria-live="polite"
					initial={reduceMotion ? false : { opacity: 0, y: 3 }}
					animate={{ opacity: 1, y: 0 }}
					exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: -3 }}
					transition={
						reduceMotion
							? { duration: 0 }
							: {
									duration: 0.13,
									ease: MOTION_EASE_OUT,
								}
					}
				>
					{node.kind === "paper" ? (
						<PaperInspectorContent
							node={node}
							paperRecord={paperRecord}
							relationships={relationships}
							connectedPeers={connectedPeers}
							isFocused={isFocused}
							onClose={onClose}
							onSelectNode={onSelectNode}
							onRecenter={onRecenter}
							onOpenPaperPdf={onOpenPaperPdf}
							onOpenPaperNote={onOpenPaperNote}
							originLabel={tMap("origin")}
							selectionLabel={tMap("selection")}
							citedLabel={tMap("cited")}
							refsLabel={tMap("refs")}
							t={t}
						/>
					) : node.kind === "ghost" ? (
						<GhostInspectorContent
							node={node}
							allNodeMap={allNodeMap}
							isFocused={isFocused}
							isImporting={isImportingGhost}
							onClose={onClose}
							onSelectNode={onSelectNode}
							onRecenter={onRecenter}
							onImportGhostPaper={onImportGhostPaper}
							externalLabel={tMap("external")}
							t={t}
						/>
					) : (
						<NoteInspectorContent
							node={node}
							relationships={relationships}
							connectedPeers={connectedPeers}
							isFocused={isFocused}
							onClose={onClose}
							onSelectNode={onSelectNode}
							onRecenter={onRecenter}
							onOpenNote={onOpenNote}
							onOpenPaperNote={onOpenPaperNote}
							t={t}
						/>
					)}
				</motion.div>
			</AnimatePresence>
		</motion.div>
	);
}

type AppT = ReturnType<typeof useTranslation<"app">>["t"];

function CloseButton({
	onClose,
	label,
}: {
	onClose: () => void;
	label: string;
}) {
	return (
		<QuietIconButton
			aria-label={label}
			title={label}
			onClick={onClose}
			className="apple-press size-5 shrink-0 cursor-pointer"
		>
			<X className="size-3.5" aria-hidden />
		</QuietIconButton>
	);
}

function ConnectedPeerList({
	title,
	peers,
	onSelectNode,
}: {
	title: string;
	peers: readonly ConnectedPeer[];
	onSelectNode?: (nodeId: string) => void;
}) {
	if (!peers.length) return null;
	return (
		<div className="mt-4 border-t pt-4">
			<h4 className="font-medium">{title}</h4>
			{peers.map(({ node: peer, relation }) => (
				<button
					key={peer.id}
					type="button"
					title={peer.title}
					className="mt-1 flex w-full items-center gap-2 rounded-md p-1.5 text-left hover:bg-muted"
					onClick={() => onSelectNode?.(peer.id)}
				>
					<span aria-hidden className={peerDotClass(peer.kind)} />
					<span className="truncate">{nodeShortLabel(peer)}</span>
					<span className="ml-auto shrink-0 text-muted-foreground tabular-nums">
						{relation}
					</span>
				</button>
			))}
		</div>
	);
}

function PaperInspectorContent({
	node,
	paperRecord,
	relationships,
	connectedPeers,
	isFocused,
	onClose,
	onSelectNode,
	onRecenter,
	onOpenPaperPdf,
	onOpenPaperNote,
	originLabel,
	selectionLabel,
	citedLabel,
	refsLabel,
	t,
}: {
	node: GraphPaperNode;
	paperRecord?: PaperMetadata;
	relationships: NodeRelationships;
	connectedPeers: readonly ConnectedPeer[];
	isFocused: boolean;
	onClose: () => void;
	onSelectNode?: (nodeId: string) => void;
	onRecenter: (nodeId: string) => void;
	onOpenPaperPdf?: (node: GraphPaperNode) => void;
	onOpenPaperNote?: (node: GraphPaperNode | GraphPaperNoteNode) => void;
	originLabel: string;
	selectionLabel: string;
	citedLabel: string;
	refsLabel: string;
	t: AppT;
}) {
	const authorsText = formatAuthors(node.authors);
	const venue = node.venue || paperRecord?.publication || null;
	const metaText = [authorsText, node.year, venue].filter(Boolean).join(" · ");
	const abstract = paperRecord?.abstract?.trim() || node.excerpt?.trim() || "";

	return (
		<>
			<div className="flex items-center justify-between gap-2 text-muted-foreground">
				<div className="flex min-w-0 items-center gap-2">
					<span
						aria-hidden
						className="ml-0.5 size-2.5 shrink-0 rounded-full bg-[#2563eb] outline-1 outline-offset-2 dark:bg-[#60a5fa]"
						style={{
							outlineColor: isFocused ? "var(--map-origin)" : "var(--map-path)",
						}}
					/>
					<span className="truncate">
						{isFocused ? originLabel : selectionLabel}
					</span>
				</div>
				<CloseButton
					onClose={onClose}
					label={t("sidebarGraph.closeInspector")}
				/>
			</div>

			<h3 className="mt-3 font-semibold text-base text-foreground leading-snug tracking-tight [overflow-wrap:anywhere]">
				{node.title}
			</h3>
			{metaText ? (
				<p
					className="mt-2 line-clamp-3 text-muted-foreground leading-relaxed"
					title={authorsText || undefined}
				>
					{metaText}
				</p>
			) : null}

			<div className="my-3 flex flex-wrap gap-x-3 gap-y-1 text-muted-foreground tabular-nums">
				<span>
					{citedLabel}{" "}
					<b className="font-medium text-foreground">
						{node.citationCount?.toLocaleString() ?? "—"}
					</b>
				</span>
				<span>
					{refsLabel}{" "}
					<b className="font-medium text-foreground">
						{relationships.citesOut || "—"}
					</b>
				</span>
				{relationships.bridges > 0 ? (
					<span>
						{t("sidebarGraph.statLinkedNotes", {
							count: relationships.bridges,
						})}
					</span>
				) : null}
				{node.paperNotesCount > 0 ? (
					<span>
						{t("sidebarGraph.statPaperNotes", { count: node.paperNotesCount })}
					</span>
				) : null}
			</div>

			<div className="flex flex-wrap gap-1.5">
				<Button
					type="button"
					variant="outline"
					size="sm"
					className="flex-1"
					onClick={() => onOpenPaperPdf?.(node)}
				>
					<BookOpen aria-hidden />
					{t("sidebarGraph.openPdf")}
				</Button>
				<Button
					type="button"
					variant="outline"
					size="sm"
					onClick={() => onOpenPaperNote?.(node)}
				>
					<FileText aria-hidden />
					{t("sidebarGraph.openPaperNote")}
				</Button>
				{!isFocused ? (
					<Button
						type="button"
						variant="outline"
						size="sm"
						className="w-full"
						onClick={() => onRecenter(node.id)}
					>
						<LocateFixed aria-hidden />
						{t("sidebarGraph.recenter")}
					</Button>
				) : null}
			</div>

			<ConnectedPeerList
				title={t("sidebarGraph.knowledge")}
				peers={connectedPeers}
				onSelectNode={onSelectNode}
			/>

			{abstract ? (
				<p className="mt-4 border-t pt-3 text-muted-foreground leading-relaxed">
					{abstract}
				</p>
			) : null}
		</>
	);
}

function GhostInspectorContent({
	node,
	allNodeMap,
	isFocused,
	isImporting,
	onClose,
	onSelectNode,
	onRecenter,
	onImportGhostPaper,
	externalLabel,
	t,
}: {
	node: GraphGhostNode;
	allNodeMap: ReadonlyMap<string, GraphNode>;
	isFocused: boolean;
	isImporting: boolean;
	onClose: () => void;
	onSelectNode?: (nodeId: string) => void;
	onRecenter: (nodeId: string) => void;
	onImportGhostPaper?: (node: GraphGhostNode) => void;
	externalLabel: string;
	t: AppT;
}) {
	const authorsText = formatAuthors(node.authors);
	const metaText = [authorsText, node.year, node.venue]
		.filter(Boolean)
		.join(" · ");

	const citerPeers = useMemo<ConnectedPeer[]>(
		() =>
			node.coCitedBy.slice(0, 6).flatMap((id) => {
				const peer = allNodeMap.get(id);
				if (!peer) return [];
				const year =
					peer.kind === "paper" || peer.kind === "ghost" ? peer.year : null;
				return [
					{
						node: peer,
						relation: year !== null ? String(year) : "",
						priority: 0,
					},
				];
			}),
		[node.coCitedBy, allNodeMap],
	);

	return (
		<>
			<div className="flex items-center justify-between gap-2 text-muted-foreground">
				<div className="flex min-w-0 items-center gap-2">
					<span
						aria-hidden
						className="ml-0.5 size-2.5 shrink-0 rounded-full border border-muted-foreground/75 border-dashed bg-muted-foreground/15"
					/>
					<span className="truncate">{externalLabel}</span>
				</div>
				<CloseButton
					onClose={onClose}
					label={t("sidebarGraph.closeInspector")}
				/>
			</div>

			<h3 className="mt-3 font-semibold text-base text-foreground leading-snug tracking-tight [overflow-wrap:anywhere]">
				{node.title}
			</h3>
			{metaText ? (
				<p
					className="mt-2 line-clamp-3 text-muted-foreground leading-relaxed"
					title={authorsText || undefined}
				>
					{metaText}
				</p>
			) : null}

			<div className="my-3 flex flex-wrap gap-x-3 gap-y-1 text-muted-foreground tabular-nums">
				<span>
					{t("sidebarGraph.coCitedByCount", { count: node.coCitedBy.length })}
				</span>
			</div>

			<div className="flex flex-wrap gap-1.5">
				<Button
					type="button"
					variant="outline"
					size="sm"
					className="flex-1"
					disabled={isImporting}
					onClick={() => onImportGhostPaper?.(node)}
				>
					{isImporting ? (
						<Loader2 className="animate-spin" aria-hidden />
					) : (
						<Download aria-hidden />
					)}
					{isImporting
						? t("sidebarGraph.importingPaper")
						: t("sidebarGraph.importPaper")}
				</Button>
				{!isFocused ? (
					<Button
						type="button"
						variant="outline"
						size="sm"
						className="w-full"
						onClick={() => onRecenter(node.id)}
					>
						<LocateFixed aria-hidden />
						{t("sidebarGraph.recenter")}
					</Button>
				) : null}
			</div>

			<ConnectedPeerList
				title={t("sidebarGraph.coCitedByLabel")}
				peers={citerPeers}
				onSelectNode={onSelectNode}
			/>
		</>
	);
}

function NoteInspectorContent({
	node,
	relationships,
	connectedPeers,
	isFocused,
	onClose,
	onSelectNode,
	onRecenter,
	onOpenNote,
	onOpenPaperNote,
	t,
}: {
	node: GraphNoteNode | GraphPaperNoteNode;
	relationships: NodeRelationships;
	connectedPeers: readonly ConnectedPeer[];
	isFocused: boolean;
	onClose: () => void;
	onSelectNode?: (nodeId: string) => void;
	onRecenter: (nodeId: string) => void;
	onOpenNote?: (node: GraphNoteNode) => void;
	onOpenPaperNote?: (node: GraphPaperNode | GraphPaperNoteNode) => void;
	t: AppT;
}) {
	const totalLinks = relationships.wikis + relationships.bridges;
	const visibleTags = node.tags.slice(0, 3);

	return (
		<>
			<div className="flex items-center justify-between gap-2 text-muted-foreground">
				<div className="flex min-w-0 items-center gap-2">
					<span
						aria-hidden
						className={
							node.kind === "paper_note"
								? "ml-0.5 size-2.5 shrink-0 rounded-full border border-[#2563eb] bg-[#2563eb]/20 dark:border-[#60a5fa] dark:bg-[#60a5fa]/25"
								: "ml-0.5 size-2.5 shrink-0 rounded-full bg-[#6d5ce7] dark:bg-[#a78bfa]"
						}
					/>
					<span className="truncate">
						{node.kind === "paper_note"
							? t("sidebarGraph.kindPaperNote")
							: t("sidebarGraph.kindNote")}
					</span>
				</div>
				<CloseButton
					onClose={onClose}
					label={t("sidebarGraph.closeInspector")}
				/>
			</div>

			<h3 className="mt-3 font-semibold text-base text-foreground leading-snug tracking-tight [overflow-wrap:anywhere]">
				{node.title}
			</h3>

			{node.excerpt ? (
				<p className="mt-2 line-clamp-3 text-muted-foreground leading-relaxed">
					{node.excerpt}
				</p>
			) : null}

			{totalLinks > 0 || visibleTags.length > 0 ? (
				<div className="my-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground tabular-nums">
					{totalLinks > 0 ? (
						<span>{t("sidebarGraph.statLinks", { count: totalLinks })}</span>
					) : null}
					{visibleTags.map((tag) => (
						<span key={tag}>{tag.startsWith("#") ? tag : `#${tag}`}</span>
					))}
				</div>
			) : (
				<div className="mt-3" />
			)}

			<div className="flex flex-wrap gap-1.5">
				<Button
					type="button"
					variant="outline"
					size="sm"
					className="flex-1"
					onClick={() => {
						if (node.kind === "paper_note") {
							onOpenPaperNote?.(node);
						} else {
							onOpenNote?.(node);
						}
					}}
				>
					<FileText aria-hidden />
					{t("sidebarGraph.openNote")}
				</Button>
				{!isFocused ? (
					<Button
						type="button"
						variant="outline"
						size="sm"
						className="w-full"
						onClick={() => onRecenter(node.id)}
					>
						<LocateFixed aria-hidden />
						{t("sidebarGraph.recenter")}
					</Button>
				) : null}
			</div>

			<ConnectedPeerList
				title={t("sidebarGraph.knowledge")}
				peers={connectedPeers}
				onSelectNode={onSelectNode}
			/>
		</>
	);
}
