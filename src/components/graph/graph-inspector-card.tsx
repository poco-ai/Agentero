import {
	BookOpen,
	Download,
	FileText,
	Loader2,
	LocateFixed,
	X,
} from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { QuietIconButton } from "@/components/ui/quiet-icon-button";
import { MOTION_MS } from "@/lib/core/motion";
import {
	formatAuthors,
	type GraphGhostNode,
	type GraphNode,
	type GraphNoteNode,
	type GraphPaperNode,
	type GraphPaperNoteNode,
	type NodeRelationships,
	nodeShortLabel,
} from "@/lib/graph";

/** Matches `--motion-ease-out` in `src/index.css`. */
const MOTION_EASE_OUT = [0.25, 1, 0.5, 1] as const;

export interface GraphInspectorCardProps {
	node: GraphNode;
	relationships: NodeRelationships;
	allNodeMap: ReadonlyMap<string, GraphNode>;
	isFocused: boolean;
	isImportingGhost: boolean;
	onClose: () => void;
	onRecenter: (nodeId: string) => void;
	onOpenPaperPdf?: (node: GraphPaperNode) => void;
	onOpenPaperNote?: (node: GraphPaperNode | GraphPaperNoteNode) => void;
	onOpenNote?: (node: GraphNoteNode) => void;
	onImportGhostPaper?: (node: GraphGhostNode) => void;
}

export function GraphInspectorCard({
	node,
	relationships,
	allNodeMap,
	isFocused,
	isImportingGhost,
	onClose,
	onRecenter,
	onOpenPaperPdf,
	onOpenPaperNote,
	onOpenNote,
	onImportGhostPaper,
}: GraphInspectorCardProps) {
	const { t } = useTranslation("app");
	const { t: tMap } = useTranslation("sidebar", {
		keyPrefix: "papersLibrary.map",
	});
	const reduceMotion = useReducedMotion();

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
			className="apple-glass-popover agentero-scroll absolute top-11 right-2.5 z-30 max-h-[min(78vh,calc(100%-3.5rem),540px)] w-[min(320px,calc(100%-1.25rem))] overflow-y-auto rounded-xl p-3.5 text-xs will-change-[transform,opacity]"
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
							relationships={relationships}
							isFocused={isFocused}
							onClose={onClose}
							onRecenter={onRecenter}
							onOpenPaperPdf={onOpenPaperPdf}
							onOpenPaperNote={onOpenPaperNote}
							citedLabel={tMap("cited")}
							t={t}
						/>
					) : node.kind === "ghost" ? (
						<GhostInspectorContent
							node={node}
							allNodeMap={allNodeMap}
							isFocused={isFocused}
							isImporting={isImportingGhost}
							onClose={onClose}
							onRecenter={onRecenter}
							onImportGhostPaper={onImportGhostPaper}
							t={t}
						/>
					) : (
						<NoteInspectorContent
							node={node}
							relationships={relationships}
							isFocused={isFocused}
							onClose={onClose}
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

function PaperInspectorContent({
	node,
	relationships,
	isFocused,
	onClose,
	onRecenter,
	onOpenPaperPdf,
	onOpenPaperNote,
	citedLabel,
	t,
}: {
	node: GraphPaperNode;
	relationships: NodeRelationships;
	isFocused: boolean;
	onClose: () => void;
	onRecenter: (nodeId: string) => void;
	onOpenPaperPdf?: (node: GraphPaperNode) => void;
	onOpenPaperNote?: (node: GraphPaperNode | GraphPaperNoteNode) => void;
	citedLabel: string;
	t: AppT;
}) {
	const authorsText = formatAuthors(node.authors);
	const metaText = [authorsText, node.year, node.venue]
		.filter(Boolean)
		.join(" · ");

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
					<span className="truncate">{t("sidebarGraph.kindPaper")}</span>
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
				{node.citationCount !== null ? (
					<span>
						{citedLabel}{" "}
						<b className="font-medium text-foreground">
							{node.citationCount.toLocaleString()}
						</b>
					</span>
				) : null}
				<span>
					{t("sidebarGraph.statRefs", { count: relationships.citesOut })}
				</span>
				<span>
					{t("sidebarGraph.statCitedBy", { count: relationships.citedIn })}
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
		</>
	);
}

function GhostInspectorContent({
	node,
	allNodeMap,
	isFocused,
	isImporting,
	onClose,
	onRecenter,
	onImportGhostPaper,
	t,
}: {
	node: GraphGhostNode;
	allNodeMap: ReadonlyMap<string, GraphNode>;
	isFocused: boolean;
	isImporting: boolean;
	onClose: () => void;
	onRecenter: (nodeId: string) => void;
	onImportGhostPaper?: (node: GraphGhostNode) => void;
	t: AppT;
}) {
	const authorsText = formatAuthors(node.authors);
	const metaText = [authorsText, node.year, node.venue]
		.filter(Boolean)
		.join(" · ");

	const citers = node.coCitedBy
		.slice(0, 4)
		.map((id) => {
			const match = allNodeMap.get(id);
			return match ? nodeShortLabel(match) : id;
		})
		.join(", ");
	const extraCiters =
		node.coCitedBy.length > 4 ? ` +${node.coCitedBy.length - 4}` : "";

	return (
		<>
			<div className="flex items-center justify-between gap-2 text-muted-foreground">
				<div className="flex min-w-0 items-center gap-2">
					<span
						aria-hidden
						className="ml-0.5 size-2.5 shrink-0 rounded-full border border-muted-foreground/75 border-dashed bg-muted-foreground/15"
					/>
					<span className="truncate">{t("sidebarGraph.kindGhost")}</span>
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

			{citers ? (
				<div className="mt-4 border-t pt-3 text-muted-foreground leading-relaxed">
					<div className="font-medium text-foreground">
						{t("sidebarGraph.coCitedByLabel")}
					</div>
					<p className="mt-1">
						{citers}
						{extraCiters}
					</p>
				</div>
			) : null}
		</>
	);
}

function NoteInspectorContent({
	node,
	relationships,
	isFocused,
	onClose,
	onRecenter,
	onOpenNote,
	onOpenPaperNote,
	t,
}: {
	node: GraphNoteNode | GraphPaperNoteNode;
	relationships: NodeRelationships;
	isFocused: boolean;
	onClose: () => void;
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
		</>
	);
}
