import {
	ChevronLeft,
	ChevronRight,
	Compass,
	LoaderCircle,
	PanelRight,
	RefreshCw,
	Square,
	Undo2,
} from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	GraphPaperCoverCard,
	type RelatedPaperItem,
} from "@/components/graph/graph-paper-cover-card";
import { PaperTitle } from "@/components/paper/paper-title";
import { Button } from "@/components/ui/button";
import type { SimilarityPaper } from "@/generated/bindings";
import { errorText } from "@/lib/core/error";
import { cn } from "@/lib/core/utils";
import { formatAuthors } from "@/lib/graph";
import { importGraphPaper } from "@/lib/graph/import-paper";
import type { PaperMetadata } from "@/lib/paper";
import { MOTION_MS } from "@/lib/platform/motion";
import { notifyError } from "@/lib/platform/notify";
import { joinVaultPath } from "@/lib/vault/path";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { openPaperNotes } from "@/lib/workspace/actions";
import { neighborhood, shortestPath } from "./model";
import { PaperMap } from "./paper-map";
import { useSimilarity } from "./use-similarity";

const PAGE = 120;
/** Matches `--motion-ease-out` in `src/index.css`. */
const MOTION_EASE_OUT = [0.25, 1, 0.5, 1] as const;
type Props = {
	vault?: string | null;
	rows: PaperMetadata[];
	compact: boolean;
	initialSelection: string | null;
	onSelection: (id: string | null) => void;
	visible: boolean;
	seed: string | null;
	onSeed: (id: string) => void;
	onOpen: (paper: PaperMetadata) => void;
	parentDir: string;
};
export function SimilarityGraphView({
	compact,
	initialSelection,
	onSelection,
	vault,
	rows,
	visible,
	seed,
	onSeed,
	onOpen,
	parentDir,
}: Props) {
	const { t } = useTranslation("sidebar", { keyPrefix: "papersLibrary.map" });
	const { t: tCommon } = useTranslation("common");
	const reduceMotion = useReducedMotion();
	const [page, setPage] = useState(() =>
		Math.max(0, Math.floor(rows.findIndex((r) => r.path === seed) / PAGE)),
	);
	const pages = Math.ceil(rows.length / PAGE);
	const index = Math.min(page, Math.max(0, pages - 1));
	const local = useMemo(
		() =>
			new Map(
				rows
					.slice(index * PAGE, (index + 1) * PAGE)
					.map((paper) => [paper.path, paper]),
			),
		[rows, index],
	);
	const remote = !vault || isRemoteVaultHandle(vault);
	const {
		graph: raw,
		progress,
		failed,
		pending,
		stop,
		run,
		exploring,
	} = useSimilarity(remote ? "" : vault, [...local.keys()], visible, compact);
	const graph = useMemo(() => neighborhood(raw), [raw]);
	const [selected, setSelected] = useState<string | undefined>(
		initialSelection ?? undefined,
	);
	const [details, setDetails] = useState(false);
	const [importing, setImporting] = useState(false);
	useEffect(() => {
		if (!details || compact) return;
		const onKeyDown = (ev: KeyboardEvent) => {
			if (ev.key === "Escape") setDetails(false);
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [details, compact]);
	const byId = new Map(graph.nodes.map((n) => [n.id, n]));
	const origin = (seed && byId.get(seed)) || graph.hub;
	const paper = (selected && byId.get(selected)) || origin;
	const busy = progress !== null;
	const muted =
		"flex flex-1 items-center justify-center p-5 text-center text-muted-foreground text-sm";
	if (remote) return <div className={muted}>{t("local")}</div>;
	if (!rows.length) return <div className={muted}>{t("empty")}</div>;
	if (!origin || !paper)
		return (
			<div className={muted}>
				{pending ? (
					<LoaderCircle className="motion-safe:animate-spin" aria-hidden />
				) : (
					<Button variant="outline" onClick={() => void run("load")}>
						{t("retry")}
					</Button>
				)}
			</div>
		);
	const path = shortestPath(graph, paper.id, origin.id);
	const record = local.get(paper.id);
	const choose = (id: string) => {
		if (!seed || !byId.has(seed)) onSeed(origin.id);
		setSelected(id);
		onSelection(id);
		setDetails(true);
	};
	const topRelated: RelatedPaperItem[] = [
		...(graph.adjacent.get(paper.id) ?? []),
	]
		.sort((a, b) => b[1].score - a[1].score)
		.slice(0, 3)
		.flatMap(([id]) => {
			const peer = byId.get(id);
			if (!peer) return [];
			const peerRecord = local.get(peer.id);
			const subtitle = [formatAuthors(peer.authors, 2), peer.year]
				.filter(Boolean)
				.join(" · ");
			return [
				{
					id,
					title: peer.title,
					subtitle,
					onClick: () => choose(id),
					onOpen: peerRecord ? () => onOpen(peerRecord) : undefined,
				},
			];
		});
	const selectFromMap = (id: string | null) => {
		if (!id) {
			setSelected(undefined);
			onSelection(null);
			setDetails(false);
			return;
		}
		choose(id);
	};
	function open(p: SimilarityPaper) {
		const row = local.get(p.id);
		if (row) onOpen(row);
		else choose(p.id);
	}
	async function add(identifier: string) {
		if (!vault) return;
		setImporting(true);
		try {
			await importGraphPaper(vault, identifier, parentDir);
		} catch (err) {
			notifyError(errorText(err));
		} finally {
			setImporting(false);
		}
	}
	return (
		<div className="paper-graph @container relative flex min-h-0 min-w-0 flex-1 flex-col bg-background">
			{!compact && (
				<div className="pointer-events-none absolute inset-x-2.5 top-2.5 z-20 flex flex-wrap items-center gap-1 text-muted-foreground text-xs">
					{pages > 1 ? (
						<div className="pointer-events-auto flex items-center gap-1">
							<Button
								size="icon-xs"
								variant="ghost"
								aria-label={t("prev")}
								disabled={!index}
								onClick={() => setPage(index - 1)}
							>
								<ChevronLeft />
							</Button>
							{index + 1}/{pages}
							<Button
								size="icon-xs"
								variant="ghost"
								aria-label={t("next")}
								disabled={index + 1 === pages}
								onClick={() => setPage(index + 1)}
							>
								<ChevronRight />
							</Button>
						</div>
					) : null}
					<div className="pointer-events-auto ml-auto flex items-center gap-1">
						{busy ? (
							<Button
								size="xs"
								variant="ghost"
								title={t("cancel")}
								aria-label={t("cancel")}
								onClick={stop}
							>
								<LoaderCircle
									className="motion-safe:animate-spin"
									aria-hidden
								/>
								{progress || ""}
								{progress ? "%" : t("updating")}
								<Square />
							</Button>
						) : (
							<>
								{failed && <span role="status">{t("offline")}</span>}
								<Button
									size="xs"
									variant="ghost"
									disabled={!exploring && !origin.query}
									title={t("discoverHint")}
									onClick={() => {
										if (exploring) {
											if (origin.external) onSeed([...local.keys()][0]);
											setSelected(undefined);
											onSelection(null);
											void run("load");
										} else {
											onSeed(origin.id);
											void run("explore", origin.query ?? undefined);
										}
									}}
								>
									{exploring ? <Undo2 /> : <Compass />}
									{exploring ? t("return") : t("explore")}
								</Button>
								<Button
									variant="ghost"
									size="icon-xs"
									aria-label={t("refresh")}
									title={t("refresh")}
									onClick={() => void run("refresh")}
								>
									<RefreshCw />
								</Button>
							</>
						)}
						<Button
							aria-pressed={details}
							variant="ghost"
							size="icon-xs"
							title={t("details")}
							aria-label={t("details")}
							className={cn(details && "bg-muted text-foreground")}
							onClick={() => setDetails((v) => !v)}
						>
							<PanelRight />
						</Button>
					</div>
				</div>
			)}
			<div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
				{compact && details && (
					<button
						type="button"
						className="truncate px-3 py-2 pr-10 text-left text-xs hover:underline"
						title={paper.title}
						onClick={() => open(paper)}
					>
						<PaperTitle text={paper.title} title="" />
					</button>
				)}
				<div className="flex min-h-0 min-w-0 flex-1 flex-col">
					{((!graph.edges.length && !busy) ||
						(exploring && !busy && !graph.nodes.some((n) => n.external))) && (
						<div className="pointer-events-none absolute top-11 left-3 z-10 space-y-1 text-muted-foreground text-xs">
							{!graph.edges.length && !busy && <p>{t("noEdges")}</p>}
							{exploring && !busy && !graph.nodes.some((n) => n.external) && (
								<p>{t("noResults")}</p>
							)}
						</div>
					)}
					<PaperMap
						visible={visible}
						key={index}
						graph={graph}
						origin={origin.id}
						selected={paper.id}
						detailsOpen={!compact && details}
						path={path}
						onSelect={selectFromMap}
						onOpen={open}
					/>
				</div>
				<AnimatePresence>
					{!compact && details && (
						<motion.aside
							key="similarity-details"
							role="dialog"
							aria-label={t("details")}
							initial={
								reduceMotion
									? { opacity: 0 }
									: { opacity: 0, y: -6, scale: 0.985 }
							}
							animate={
								reduceMotion ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }
							}
							exit={
								reduceMotion
									? { opacity: 0 }
									: { opacity: 0, y: -6, scale: 0.985 }
							}
							transition={
								reduceMotion
									? { duration: 0 }
									: {
											duration: MOTION_MS.normal / 1000,
											ease: MOTION_EASE_OUT,
										}
							}
							className="apple-glass-popover agentero-scroll absolute top-11 right-2.5 z-30 max-h-[calc(100%-154px)] w-[min(320px,calc(100%-1.25rem))] overflow-y-auto rounded-xl p-0 text-xs will-change-[transform,opacity]"
						>
							<AnimatePresence mode="wait" initial={false}>
								<motion.div
									key={paper.id}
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
									<GraphPaperCoverCard
										paperId={paper.id}
										title={paper.title}
										authors={paper.authors}
										year={paper.year ?? null}
										venue={record?.publication ?? null}
										abstract={record?.abstract ?? null}
										citationCount={paper.citationCount ?? null}
										vaultPath={vault}
										paperFolderRelPath={record?.path ?? null}
										isExternal={Boolean(paper.external)}
										statusLabel={paper.external ? t("external") : undefined}
										onOpenPdf={record ? () => open(paper) : undefined}
										openPdfLabel={t("open")}
										onOpenNotes={
											record
												? () =>
														openPaperNotes(joinVaultPath(vault, record.path))
												: undefined
										}
										openNotesLabel={t("notes")}
										onImport={
											!record
												? () => paper.identifier && void add(paper.identifier)
												: undefined
										}
										importLabel={t("import")}
										importing={importing}
										importDisabled={!paper.identifier}
										onClose={() => setDetails(false)}
										closeLabel={tCommon("close")}
										citedLabel={t("cited")}
										relatedTitle={t("related")}
										relatedPapers={topRelated}
									/>
								</motion.div>
							</AnimatePresence>
						</motion.aside>
					)}
				</AnimatePresence>
			</div>
		</div>
	);
}
