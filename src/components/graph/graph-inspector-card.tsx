import { Crosshair, Download, FileText, NotebookPen, X } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { QuietIconButton } from "@/components/ui/quiet-icon-button";
import { Spinner } from "@/components/ui/spinner";
import { MOTION_MS } from "@/lib/core/motion";
import {
	formatAuthors,
	formatCompactCount,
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
	onHeightChange?: (height: number) => void;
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
	onHeightChange,
}: GraphInspectorCardProps) {
	const { t } = useTranslation("app");
	const cardRef = useRef<HTMLDivElement>(null);
	const reduceMotion = useReducedMotion();

	useEffect(() => {
		const el = cardRef.current;
		if (!el || !onHeightChange) return;
		const report = () =>
			onHeightChange(Math.round(el.getBoundingClientRect().height));
		report();
		const observer = new ResizeObserver(report);
		observer.observe(el);
		return () => {
			observer.disconnect();
			onHeightChange(0);
		};
	}, [onHeightChange]);

	return (
		<motion.div
			ref={cardRef}
			initial={
				reduceMotion ? { opacity: 0 } : { opacity: 0, y: 12, scale: 0.985 }
			}
			animate={reduceMotion ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
			exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 10, scale: 0.985 }}
			transition={
				reduceMotion
					? { duration: 0 }
					: {
							duration: MOTION_MS.normal / 1000,
							ease: MOTION_EASE_OUT,
						}
			}
			className="apple-glass-popover absolute inset-x-2.5 bottom-2.5 z-20 rounded-xl p-3 text-xs will-change-[transform,opacity]"
		>
			<motion.div
				key={node.id}
				initial={reduceMotion ? false : { opacity: 0, y: 3 }}
				animate={{ opacity: 1, y: 0 }}
				transition={
					reduceMotion
						? { duration: 0 }
						: {
								duration: MOTION_MS.fast / 1000,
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
	t,
}: {
	node: GraphPaperNode;
	relationships: NodeRelationships;
	isFocused: boolean;
	onClose: () => void;
	onRecenter: (nodeId: string) => void;
	onOpenPaperPdf?: (node: GraphPaperNode) => void;
	onOpenPaperNote?: (node: GraphPaperNode | GraphPaperNoteNode) => void;
	t: AppT;
}) {
	const authorsText = formatAuthors(node.authors);
	const metaParts = [
		node.venue,
		node.year !== null ? String(node.year) : null,
	].filter(Boolean);

	return (
		<>
			<div className="flex items-start justify-between gap-2">
				<div className="flex min-w-0 flex-wrap items-center gap-1.5">
					<span className="rounded bg-[#2563eb]/12 px-1.5 py-0.5 font-semibold text-[10px] text-[#2563eb] dark:bg-[#60a5fa]/18 dark:text-[#60a5fa]">
						{t("sidebarGraph.kindPaper")}
					</span>
					{metaParts.length > 0 ? (
						<span className="truncate font-medium text-[11px] text-muted-foreground">
							{metaParts.join(" · ")}
						</span>
					) : null}
					{node.citationCount !== null ? (
						<span className="font-mono text-[11px] text-muted-foreground tabular-nums">
							·{" "}
							{t("sidebarGraph.citationsCount", {
								count: formatCompactCount(
									node.citationCount,
								) as unknown as number,
							})}
						</span>
					) : null}
				</div>
				<CloseButton
					onClose={onClose}
					label={t("sidebarGraph.closeInspector")}
				/>
			</div>

			<div className="mt-1.5 line-clamp-2 font-semibold text-[13px] text-foreground leading-snug">
				{node.title}
			</div>
			{authorsText ? (
				<div className="mt-0.5 truncate text-[11px] text-muted-foreground">
					{authorsText}
				</div>
			) : null}

			<div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
				<span className="apple-surface-card rounded-md px-1.5 py-0.5 tabular-nums">
					↑ {t("sidebarGraph.statRefs", { count: relationships.citesOut })}
				</span>
				<span className="apple-surface-card rounded-md px-1.5 py-0.5 tabular-nums">
					↓ {t("sidebarGraph.statCitedBy", { count: relationships.citedIn })}
				</span>
				<span className="apple-surface-card rounded-md px-1.5 py-0.5 tabular-nums">
					{t("sidebarGraph.statLinkedNotes", { count: relationships.bridges })}
				</span>
				{node.paperNotesCount > 0 ? (
					<span className="apple-surface-card rounded-md px-1.5 py-0.5 tabular-nums">
						{t("sidebarGraph.statPaperNotes", { count: node.paperNotesCount })}
					</span>
				) : null}
			</div>

			<div className="mt-2.5 flex flex-wrap items-center justify-end gap-1.5">
				<Button
					type="button"
					size="sm"
					onClick={() => onOpenPaperPdf?.(node)}
					className="apple-press h-7 cursor-pointer gap-1 bg-brand text-white hover:bg-brand/90 active:bg-brand/85"
				>
					<FileText className="size-3.5" aria-hidden />
					<span>{t("sidebarGraph.openPdf")}</span>
				</Button>
				<Button
					type="button"
					variant="outline"
					size="sm"
					onClick={() => onOpenPaperNote?.(node)}
					className="apple-press h-7 cursor-pointer gap-1 bg-card"
				>
					<NotebookPen className="size-3.5" aria-hidden />
					<span>{t("sidebarGraph.openPaperNote")}</span>
				</Button>
				{!isFocused ? (
					<Button
						type="button"
						variant="outline"
						size="icon-sm"
						onClick={() => onRecenter(node.id)}
						title={t("sidebarGraph.recenter")}
						aria-label={t("sidebarGraph.recenter")}
						className="apple-press h-7 w-7 cursor-pointer bg-card"
					>
						<Crosshair className="size-3.5" aria-hidden />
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
	const subMeta = [
		authorsText,
		node.venue,
		node.year !== null ? `(${node.year})` : null,
	]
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
			<div className="flex items-start justify-between gap-2">
				<div className="flex min-w-0 flex-wrap items-center gap-1.5">
					<span className="rounded border border-muted-foreground/60 border-dashed px-1.5 py-0.5 font-semibold text-[10px] text-muted-foreground">
						{t("sidebarGraph.kindGhost")}
					</span>
					<span className="rounded bg-brand/12 px-1.5 py-0.5 font-semibold text-[10px] text-brand">
						{t("sidebarGraph.coCitedByCount", { count: node.coCitedBy.length })}
					</span>
				</div>
				<CloseButton
					onClose={onClose}
					label={t("sidebarGraph.closeInspector")}
				/>
			</div>

			<div className="mt-1.5 line-clamp-2 font-semibold text-[13px] text-foreground leading-snug">
				{node.title}
			</div>
			{subMeta ? (
				<div className="mt-0.5 truncate text-[11px] text-muted-foreground">
					{subMeta}
				</div>
			) : null}

			{citers ? (
				<div className="mt-1.5 text-[11px] text-muted-foreground leading-relaxed">
					{t("sidebarGraph.coCitedByLabel")}{" "}
					<span className="font-medium text-foreground">
						{citers}
						{extraCiters}
					</span>
				</div>
			) : null}

			<div className="mt-2.5 flex flex-wrap items-center justify-end gap-1.5">
				<Button
					type="button"
					size="sm"
					disabled={isImporting}
					onClick={() => onImportGhostPaper?.(node)}
					className="apple-press h-7 cursor-pointer gap-1 bg-brand text-white hover:bg-brand/90 active:bg-brand/85"
				>
					{isImporting ? (
						<Spinner className="size-3.5 text-white" />
					) : (
						<Download className="size-3.5" aria-hidden />
					)}
					<span>
						{isImporting
							? t("sidebarGraph.importingPaper")
							: t("sidebarGraph.importPaper")}
					</span>
				</Button>
				{!isFocused ? (
					<Button
						type="button"
						variant="outline"
						size="sm"
						onClick={() => onRecenter(node.id)}
						className="apple-press h-7 cursor-pointer gap-1 bg-card"
					>
						<Crosshair className="size-3.5" aria-hidden />
						<span>{t("sidebarGraph.recenter")}</span>
					</Button>
				) : null}
			</div>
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
			<div className="flex items-start justify-between gap-2">
				<div className="flex min-w-0 flex-wrap items-center gap-1.5">
					<span
						className={
							node.kind === "paper_note"
								? "rounded bg-[#2563eb]/12 px-1.5 py-0.5 font-semibold text-[10px] text-[#2563eb] dark:bg-[#60a5fa]/18 dark:text-[#60a5fa]"
								: "rounded bg-[#6d5ce7]/12 px-1.5 py-0.5 font-semibold text-[10px] text-[#6d5ce7] dark:bg-[#a78bfa]/18 dark:text-[#a78bfa]"
						}
					>
						{node.kind === "paper_note"
							? t("sidebarGraph.kindPaperNote")
							: t("sidebarGraph.kindNote")}
					</span>
					{visibleTags.map((tag) => (
						<span
							key={tag}
							className="apple-surface-card rounded px-1.5 py-0.5 text-[10px] text-muted-foreground"
						>
							{tag.startsWith("#") ? tag : `#${tag}`}
						</span>
					))}
				</div>
				<CloseButton
					onClose={onClose}
					label={t("sidebarGraph.closeInspector")}
				/>
			</div>

			<div className="mt-1.5 line-clamp-2 font-semibold text-[13px] text-foreground leading-snug">
				{node.title}
			</div>

			{node.excerpt ? (
				<p className="mt-1 line-clamp-2 text-[11px] text-muted-foreground leading-relaxed">
					{node.excerpt}
				</p>
			) : null}

			{totalLinks > 0 ? (
				<div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
					<span className="apple-surface-card rounded-md px-1.5 py-0.5 tabular-nums">
						{t("sidebarGraph.statLinks", { count: totalLinks })}
					</span>
				</div>
			) : null}

			<div className="mt-2.5 flex flex-wrap items-center justify-end gap-1.5">
				<Button
					type="button"
					size="sm"
					onClick={() => {
						if (node.kind === "paper_note") {
							onOpenPaperNote?.(node);
						} else {
							onOpenNote?.(node);
						}
					}}
					className="apple-press h-7 cursor-pointer gap-1 bg-brand text-white hover:bg-brand/90 active:bg-brand/85"
				>
					<FileText className="size-3.5" aria-hidden />
					<span>{t("sidebarGraph.openNote")}</span>
				</Button>
				{!isFocused ? (
					<Button
						type="button"
						variant="outline"
						size="sm"
						onClick={() => onRecenter(node.id)}
						className="apple-press h-7 cursor-pointer gap-1 bg-card"
					>
						<Crosshair className="size-3.5" aria-hidden />
						<span>{t("sidebarGraph.recenter")}</span>
					</Button>
				) : null}
			</div>
		</>
	);
}
