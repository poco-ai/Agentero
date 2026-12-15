import {
	BookOpen,
	ChevronLeft,
	ChevronRight,
	Compass,
	Download,
	FileText,
	Loader2,
	LocateFixed,
	PanelRight,
	RefreshCw,
	Square,
	Undo2,
	X,
} from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { QuietIconButton } from "@/components/ui/quiet-icon-button";
import type { SimilarityPaper } from "@/lib/core/bindings";
import { errorText } from "@/lib/core/error";
import { MOTION_MS } from "@/lib/core/motion";
import { notifyError } from "@/lib/core/notify";
import { cn } from "@/lib/core/utils";
import { importGraphPaper } from "@/lib/graph/import-paper";
import type { PaperMetadata } from "@/lib/paper";
import { joinVaultPath } from "@/lib/vault/path";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { openPaperNotes } from "@/lib/workspace/actions";
import { colorScale, neighborhood, paperLabel, shortestPath } from "./model";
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
					<Loader2 className="motion-safe:animate-spin" />
				) : (
					<Button variant="outline" onClick={() => void run("load")}>
						{t("retry")}
					</Button>
				)}
			</div>
		);
	const path = shortestPath(graph, paper.id, origin.id);
	const { color } = colorScale(graph.nodes);
	const record = local.get(paper.id);
	const choose = (id: string) => {
		if (!seed || !byId.has(seed)) onSeed(origin.id);
		setSelected(id);
		onSelection(id);
		setDetails(true);
	};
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
				<div className="flex flex-wrap items-center gap-1 px-3 pt-2 text-muted-foreground text-xs">
					<Button
						size="xs"
						variant="ghost"
						title={origin.title}
						onClick={() => choose(origin.id)}
					>
						<span className="size-3 rounded-full border-2 border-[var(--map-origin)]" />
						<span className="text-[var(--map-origin)]">{t("origin")}</span>
						<span className="max-w-36 truncate text-foreground">
							{paperLabel(origin)}
						</span>
					</Button>
					{pages > 1 ? (
						<>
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
						</>
					) : null}
					<span className="mr-auto tabular-nums">
						{t("total", { count: graph.nodes.length })}
					</span>
					{busy ? (
						<Button
							size="xs"
							variant="ghost"
							title={t("cancel")}
							aria-label={t("cancel")}
							onClick={stop}
						>
							<Loader2 className="motion-safe:animate-spin" />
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
			)}
			<div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
				<div className="flex min-h-0 min-w-0 flex-1 flex-col">
					{!graph.edges.length && !busy && (
						<p className="px-4 pt-2 text-muted-foreground text-xs">
							{t("noEdges")}
						</p>
					)}
					{exploring && !busy && !graph.nodes.some((n) => n.external) && (
						<p className="px-4 pt-2 text-muted-foreground text-xs">
							{t("noResults")}
						</p>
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
				{compact && details && (
					<button
						type="button"
						className="truncate px-3 py-2 text-left text-xs hover:underline"
						title={paper.title}
						onClick={() => open(paper)}
					>
						{paper.title}
					</button>
				)}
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
							className="apple-glass-popover agentero-scroll absolute top-2 right-2.5 z-30 max-h-[min(calc(100%-58px),max(140px,calc(100%-152px)))] w-[min(320px,calc(100%-1.25rem))] overflow-y-auto rounded-xl p-3.5 text-xs will-change-[transform,opacity]"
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
									<div className="flex items-center justify-between gap-2 text-muted-foreground">
										<div className="flex items-center gap-2">
											<span
												className="ml-0.5 size-2.5 rounded-full outline-1 outline-offset-2"
												style={{
													background: color(paper),
													outlineColor:
														paper.id === origin.id
															? "var(--map-origin)"
															: "var(--map-path)",
												}}
											/>
											{paper.external
												? t("external")
												: paper.id === origin.id
													? t("origin")
													: t("selection")}
										</div>
										<QuietIconButton
											aria-label={tCommon("close")}
											title={tCommon("close")}
											onClick={() => setDetails(false)}
											className="apple-press size-5 shrink-0 cursor-pointer"
										>
											<X className="size-3.5" aria-hidden />
										</QuietIconButton>
									</div>
									<h3 className="mt-3 font-semibold text-base leading-snug tracking-tight [overflow-wrap:anywhere]">
										{paper.title}
									</h3>
									<p
										className="mt-2 line-clamp-3 text-muted-foreground leading-relaxed"
										title={paper.authors.join(", ")}
									>
										{[paper.authors.join(", "), paper.year, record?.publication]
											.filter(Boolean)
											.join(" · ")}
									</p>
									<div className="my-3 flex flex-wrap gap-x-3 gap-y-1 text-muted-foreground tabular-nums">
										<span>
											{t("cited")}{" "}
											<b className="font-medium text-foreground">
												{paper.citationCount?.toLocaleString() ?? "—"}
											</b>
										</span>
										<span>
											{t("refs")}{" "}
											<b className="font-medium text-foreground">
												{paper.references || "—"}
											</b>
										</span>
									</div>
									<div className="flex flex-wrap gap-1.5">
										{record ? (
											<>
												<Button
													variant="outline"
													size="sm"
													className="flex-1"
													onClick={() => open(paper)}
												>
													<BookOpen />
													{t("open")}
												</Button>
												<Button
													variant="outline"
													size="sm"
													onClick={() =>
														openPaperNotes(joinVaultPath(vault, record.path))
													}
												>
													<FileText />
													{t("notes")}
												</Button>
											</>
										) : (
											<Button
												variant="outline"
												size="sm"
												className="flex-1"
												disabled={importing || !paper.identifier}
												onClick={() =>
													paper.identifier && void add(paper.identifier)
												}
											>
												{importing ? (
													<Loader2 className="animate-spin" />
												) : (
													<Download />
												)}
												{t("import")}
											</Button>
										)}
										{paper.id !== origin.id && (
											<Button
												variant="outline"
												size="sm"
												className="w-full"
												onClick={() => onSeed(paper.id)}
											>
												<LocateFixed />
												{t("pivot")}
											</Button>
										)}
									</div>
									<div className="mt-4 border-t pt-4">
										{paper.id === origin.id ? (
											<>
												<h4 className="font-medium">{t("related")}</h4>
												{[...(graph.adjacent.get(paper.id) ?? [])]
													.slice(0, 5)
													.map(([id, edge]) => {
														const peer = byId.get(id);
														if (!peer) return null;
														return (
															<button
																key={id}
																type="button"
																title={peer.title}
																className="mt-1 flex w-full items-center gap-2 rounded-md p-1.5 text-left hover:bg-muted"
																onClick={() => choose(id)}
															>
																<span
																	className="size-3 shrink-0 rounded-full"
																	style={{ background: color(peer) }}
																/>
																<span className="truncate">
																	{paperLabel(peer)}
																</span>
																<span className="ml-auto text-muted-foreground tabular-nums">
																	{(edge.score * 100).toFixed(1)}%
																</span>
															</button>
														);
													})}
												{!graph.adjacent.get(paper.id)?.size && (
													<p className="mt-2 text-muted-foreground">
														{t("noPath")}
													</p>
												)}
											</>
										) : (
											<>
												<h4 className="flex justify-between font-medium">
													{t("path")}
													<span className="text-muted-foreground">
														{path.length
															? t("steps", { count: path.length - 1 })
															: null}
													</span>
												</h4>
												{!path.length && (
													<p className="mt-2 text-muted-foreground">
														{t("noPath")}
													</p>
												)}
												<ol className="mt-2">
													{path.map((id, i) => {
														const node = byId.get(id);
														if (!node) return null;
														const edge = graph.adjacent
															.get(id)
															?.get(path[i + 1]);
														return (
															<li key={id}>
																<button
																	type="button"
																	className="flex w-full items-center gap-2 rounded-md p-1.5 text-left font-medium hover:bg-muted"
																	title={node.title}
																	onClick={() => choose(id)}
																>
																	<span
																		className="size-3 shrink-0 rounded-full outline-offset-2"
																		style={{
																			background: color(node),
																			outline:
																				id === origin.id
																					? "2px solid var(--map-origin)"
																					: id === paper.id
																						? "1.5px solid var(--map-path)"
																						: undefined,
																		}}
																	/>
																	{paperLabel(node)}
																	{id === origin.id && (
																		<span className="text-[var(--map-origin)]">
																			{t("origin")}
																		</span>
																	)}
																</button>
																{edge && (
																	<div className="my-0.5 ml-[11px] border-[var(--map-path)] border-l-2 py-1 pl-3 text-muted-foreground leading-relaxed">
																		{t("evidence", {
																			refs: edge.sharedReferences,
																			citers: edge.sharedCiters,
																		})}
																	</div>
																)}
															</li>
														);
													})}
												</ol>
											</>
										)}
									</div>
									{paper.partial && (
										<p className="mt-3 text-muted-foreground leading-relaxed">
											{t("partial", { count: paper.citers })}
										</p>
									)}
									{record?.abstract && (
										<p className="mt-4 border-t pt-3 text-muted-foreground leading-relaxed">
											{record.abstract}
										</p>
									)}
								</motion.div>
							</AnimatePresence>
						</motion.aside>
					)}
				</AnimatePresence>
			</div>
		</div>
	);
}
