import { FileText, X } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { QuietIconButton } from "@/components/shared/quiet-icon-button";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/core/utils";
import {
	formatAuthors,
	type GraphEdge,
	type GraphGhostNode,
	type GraphNode,
	type GraphNoteNode,
	type GraphPaperNode,
	type GraphPaperNoteNode,
	ghostLinkCount,
	type NodeRelationships,
	nodeShortLabel,
} from "@/lib/graph";
import type { PaperMetadata } from "@/lib/paper/types";
import { MOTION_MS } from "@/lib/platform/motion";
import {
	GraphPaperCoverCard,
	type RelatedPaperItem,
} from "./graph-paper-cover-card";

/** Matches `--motion-ease-out` in `src/index.css`. */
const MOTION_EASE_OUT = [0.25, 1, 0.5, 1] as const;

export interface GraphInspectorCardProps {
	node: GraphNode;
	vaultPath?: string | null;
	paperRecord?: PaperMetadata;
	relationships: NodeRelationships;
	edges?: readonly GraphEdge[];
	allNodeMap: ReadonlyMap<string, GraphNode>;
	isImportingGhost: boolean;
	onClose: () => void;
	onSelectNode?: (nodeId: string) => void;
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
	score: number;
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
	vaultPath = null,
	paperRecord,
	relationships,
	edges,
	allNodeMap,
	isImportingGhost,
	onClose,
	onSelectNode,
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
			let priority: number;
			if (edge.kind === "citation") {
				const arrow = outgoing ? "→" : "←";
				const year =
					peer.kind === "paper" || peer.kind === "ghost" ? peer.year : null;
				relation = year !== null ? `${arrow} ${year}` : arrow;
				priority = peer.kind === "ghost" ? 2 : 0;
			} else if (edge.kind === "bridge") {
				relation =
					peer.kind === "paper"
						? t("sidebarGraph.kindPaper")
						: t("sidebarGraph.kindNote");
				priority = peer.kind === "paper" ? 1 : 3;
			} else if (edge.kind === "paper_note_link") {
				relation = t("sidebarGraph.kindPaperNote");
				priority = 3;
			} else {
				relation = t("sidebarGraph.kindNote");
				priority = 4;
			}
			const score =
				peer.kind === "paper"
					? (peer.citationCount ?? 0)
					: peer.kind === "ghost"
						? ghostLinkCount(peer)
						: 0;
			list.push({ node: peer, relation, priority, score });
		}
		list.sort((a, b) => a.priority - b.priority || b.score - a.score);
		return list.slice(0, node.kind === "paper" ? 3 : 6);
	}, [edges, node.id, node.kind, allNodeMap, t]);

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
				"apple-glass-popover agentero-scroll absolute top-11 right-2.5 z-30 w-[min(320px,calc(100%-1.25rem))] overflow-y-auto rounded-xl text-xs will-change-[transform,opacity]",
				node.kind === "note" || node.kind === "paper_note" ? "p-3.5" : "p-0",
				hasMinimap ? "max-h-[calc(100%-154px)]" : "max-h-[calc(100%-96px)]",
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
							vaultPath={vaultPath}
							paperRecord={paperRecord}
							connectedPeers={connectedPeers}
							onClose={onClose}
							onSelectNode={onSelectNode}
							onOpenPaperPdf={onOpenPaperPdf}
							onOpenPaperNote={onOpenPaperNote}
							citedLabel={tMap("cited")}
							t={t}
						/>
					) : node.kind === "ghost" ? (
						<GhostInspectorContent
							node={node}
							allNodeMap={allNodeMap}
							isImporting={isImportingGhost}
							onClose={onClose}
							onSelectNode={onSelectNode}
							onOpenPaperPdf={onOpenPaperPdf}
							onImportGhostPaper={onImportGhostPaper}
							externalLabel={tMap("external")}
							citedLabel={tMap("cited")}
							t={t}
						/>
					) : (
						<NoteInspectorContent
							node={node}
							relationships={relationships}
							connectedPeers={connectedPeers}
							onClose={onClose}
							onSelectNode={onSelectNode}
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

function toRelatedPaperItem(
	peer: GraphNode,
	onSelectNode?: (nodeId: string) => void,
	onOpenPaperPdf?: (node: GraphPaperNode) => void,
): RelatedPaperItem {
	const subtitle =
		peer.kind === "paper" || peer.kind === "ghost"
			? [formatAuthors(peer.authors, 2), peer.year].filter(Boolean).join(" · ")
			: undefined;
	return {
		id: peer.id,
		title: peer.title,
		subtitle,
		onClick: () => onSelectNode?.(peer.id),
		onOpen:
			peer.kind === "paper" && onOpenPaperPdf
				? () => onOpenPaperPdf(peer)
				: undefined,
	};
}

function PaperInspectorContent({
	node,
	vaultPath,
	paperRecord,
	connectedPeers,
	onClose,
	onSelectNode,
	onOpenPaperPdf,
	onOpenPaperNote,
	citedLabel,
	t,
}: {
	node: GraphPaperNode;
	vaultPath?: string | null;
	paperRecord?: PaperMetadata;
	connectedPeers: readonly ConnectedPeer[];
	onClose: () => void;
	onSelectNode?: (nodeId: string) => void;
	onOpenPaperPdf?: (node: GraphPaperNode) => void;
	onOpenPaperNote?: (node: GraphPaperNode | GraphPaperNoteNode) => void;
	citedLabel: string;
	t: AppT;
}) {
	const venue = node.venue || paperRecord?.publication || null;
	const abstract = paperRecord?.abstract?.trim() || node.excerpt?.trim() || "";
	const relatedPapers = useMemo(
		() =>
			connectedPeers
				.slice(0, 3)
				.map(({ node: peer }) =>
					toRelatedPaperItem(peer, onSelectNode, onOpenPaperPdf),
				),
		[connectedPeers, onSelectNode, onOpenPaperPdf],
	);

	return (
		<GraphPaperCoverCard
			paperId={node.id}
			title={node.title}
			authors={node.authors}
			year={node.year}
			venue={venue}
			abstract={abstract || null}
			citationCount={node.citationCount}
			vaultPath={vaultPath}
			paperFolderRelPath={node.path}
			onOpenPdf={() => onOpenPaperPdf?.(node)}
			openPdfLabel={t("sidebarGraph.openPdf")}
			onOpenNotes={() => onOpenPaperNote?.(node)}
			openNotesLabel={t("sidebarGraph.openPaperNote")}
			onClose={onClose}
			closeLabel={t("sidebarGraph.closeInspector")}
			citedLabel={citedLabel}
			relatedTitle={t("sidebarGraph.relatedPapers")}
			relatedPapers={relatedPapers}
		/>
	);
}

function GhostInspectorContent({
	node,
	allNodeMap,
	isImporting,
	onClose,
	onSelectNode,
	onOpenPaperPdf,
	onImportGhostPaper,
	externalLabel,
	citedLabel,
	t,
}: {
	node: GraphGhostNode;
	allNodeMap: ReadonlyMap<string, GraphNode>;
	isImporting: boolean;
	onClose: () => void;
	onSelectNode?: (nodeId: string) => void;
	onOpenPaperPdf?: (node: GraphPaperNode) => void;
	onImportGhostPaper?: (node: GraphGhostNode) => void;
	externalLabel: string;
	citedLabel: string;
	t: AppT;
}) {
	const coCitedBy = node.coCitedBy ?? [];
	const citesLibrary = node.citesLibrary ?? [];
	const linkedPeers = useMemo<RelatedPaperItem[]>(() => {
		const seen = new Set<string>();
		const items: RelatedPaperItem[] = [];
		for (const id of [...coCitedBy, ...citesLibrary]) {
			if (seen.has(id)) continue;
			seen.add(id);
			const peer = allNodeMap.get(id);
			if (!peer) continue;
			items.push(toRelatedPaperItem(peer, onSelectNode, onOpenPaperPdf));
			if (items.length >= 3) break;
		}
		return items;
	}, [coCitedBy, citesLibrary, allNodeMap, onSelectNode, onOpenPaperPdf]);

	const relatedTitle =
		coCitedBy.length > 0 && citesLibrary.length > 0
			? t("sidebarGraph.relatedPapers")
			: citesLibrary.length > 0
				? t("sidebarGraph.citesLibraryLabel")
				: t("sidebarGraph.coCitedByLabel");

	return (
		<GraphPaperCoverCard
			paperId={node.id}
			title={node.title}
			authors={node.authors}
			year={node.year}
			venue={node.venue}
			citationCount={node.citationCount ?? null}
			isExternal
			statusLabel={externalLabel}
			extraStats={
				<>
					{coCitedBy.length > 0 ? (
						<span>
							{t("sidebarGraph.coCitedByCount", { count: coCitedBy.length })}
						</span>
					) : null}
					{citesLibrary.length > 0 ? (
						<span>
							{t("sidebarGraph.citesLibraryCount", {
								count: citesLibrary.length,
							})}
						</span>
					) : null}
				</>
			}
			openPdfLabel={t("sidebarGraph.openPdf")}
			onImport={() => onImportGhostPaper?.(node)}
			importLabel={
				isImporting
					? t("sidebarGraph.importingPaper")
					: t("sidebarGraph.importPaper")
			}
			importing={isImporting}
			onClose={onClose}
			closeLabel={t("sidebarGraph.closeInspector")}
			citedLabel={citedLabel}
			relatedTitle={relatedTitle}
			relatedPapers={linkedPeers}
		/>
	);
}

function NoteInspectorContent({
	node,
	relationships,
	connectedPeers,
	onClose,
	onSelectNode,
	onOpenNote,
	onOpenPaperNote,
	t,
}: {
	node: GraphNoteNode | GraphPaperNoteNode;
	relationships: NodeRelationships;
	connectedPeers: readonly ConnectedPeer[];
	onClose: () => void;
	onSelectNode?: (nodeId: string) => void;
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
			</div>

			<ConnectedPeerList
				title={t("sidebarGraph.knowledge")}
				peers={connectedPeers}
				onSelectNode={onSelectNode}
			/>
		</>
	);
}
