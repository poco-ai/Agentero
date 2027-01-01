import {
	Bookmark,
	BookOpen,
	CircleCheck,
	CircleEllipsis,
	Download,
	LoaderCircle,
	RefreshCw,
	SlidersHorizontal,
	X,
} from "lucide-react";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { PaperTitle } from "@/components/paper/paper-title";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/core/utils";
import { matchesCatalogPaper } from "@/lib/paper/paths";
import type { PaperMetadata } from "@/lib/paper/types";
import { notifyError } from "@/lib/platform/notify";
import { readJsonStorage, writeJsonStorage } from "@/lib/platform/storage";
import type { LibraryState } from "./hooks/use-mobile-papers";
import {
	emptyLibraryFilters,
	filterLibraryPapers,
	type LibraryFilters,
	libraryFilterOptions,
} from "./library-filters";
import { formatSize, MobilePaperDetails } from "./mobile-paper-details";
import { MobileSheet } from "./mobile-sheet";
import { MobileVaultResults } from "./mobile-vault-results";
import { getRecent, markRecent } from "./offline-library";

const PAGE_SIZE = 60;

export function MobileLibraryPage({
	scope,
	libraryState,
	connected,
	canWrite = true,
	papers,
	loading,
	selected,
	onSelect,
	onCollect,
	query,
	filters,
	onFiltersChange,
}: {
	scope: string;
	libraryState: LibraryState;
	connected: boolean;
	canWrite?: boolean;
	papers: PaperMetadata[];
	loading: boolean;
	selected: PaperMetadata | null;
	onSelect: (paper: PaperMetadata) => void;
	onCollect: () => void;
	query: string;
	filters: LibraryFilters;
	onFiltersChange: (filters: LibraryFilters) => void;
}) {
	const { t } = useTranslation("mobile");
	const {
		failed,
		storageFailed,
		updated,
		refresh,
		pins,
		restoring,
		shelf,
		setShelf,
		details,
		closeDetails,
		downloads,
	} = libraryState;
	const [showFilters, setShowFilters] = useState(false);
	const [limit, setLimit] = useState(PAGE_SIZE);
	const [recent, setRecent] = useState(() => getRecent(scope));
	const laterKey = `mobile-shelf:${scope}`;
	const [later, setLater] = useState<string[]>(() => {
		const ids = readJsonStorage<string[]>(laterKey, []);
		return Array.isArray(ids) ? ids : [];
	});
	const toggleLater = (id: string) => {
		const next = later.includes(id)
			? later.filter((item) => item !== id)
			: [id, ...later];
		if (writeJsonStorage(laterKey, next)) setLater(next);
		else notifyError(t("shelf.storageFailed"));
	};
	const pinMap = useMemo(
		() => new Map(pins.map((pin) => [pin.paper.id, pin])),
		[pins],
	);
	// Offline pins, history and reading progress are keyed by logical ID.
	// Prefer the pinned folder when several copies share that ID.
	const catalog = useMemo(() => {
		const byId = new Map<string, PaperMetadata>();
		for (const paper of papers) {
			const pin = pinMap.get(paper.id);
			if (pin && byId.has(paper.id) && !matchesCatalogPaper(paper, pin.paper))
				continue;
			byId.set(paper.id, paper);
		}
		return byId;
	}, [papers, pinMap]);
	const downloaded = useMemo(
		() =>
			[...pins]
				.sort((a, b) => b.pinnedAt - a.pinnedAt)
				.map((pin) => catalog.get(pin.paper.id) ?? pin.paper),
		[pins, catalog],
	);
	const all = useMemo(
		() =>
			!connected || failed
				? [...downloaded, ...papers.filter((p) => !pinMap.has(p.id))]
				: papers,
		[connected, failed, downloaded, papers, pinMap],
	);
	const rows = useMemo(() => {
		if (shelf === "saved") return downloaded;
		if (shelf === "all") return all;
		return (shelf === "recent" ? recent : later)
			.map((id) => catalog.get(id) ?? pinMap.get(id)?.paper)
			.filter((row): row is PaperMetadata => !!row);
	}, [all, catalog, pinMap, downloaded, shelf, recent, later]);
	const filtered = useMemo(
		() => filterLibraryPapers(rows, query, filters),
		[rows, query, filters],
	);
	const list = useRef<HTMLDivElement>(null);
	// Keep the list mounted while searching, including its scroll position on return from the reader.
	// biome-ignore lint/correctness/useExhaustiveDependencies: only the search context should reset pagination.
	useLayoutEffect(() => {
		if (list.current) list.current.scrollTop = 0;
		setLimit(PAGE_SIZE);
	}, [shelf, query, filters]);
	const fields = useMemo(() => {
		const options = libraryFilterOptions(all);
		const fields: {
			key: keyof LibraryFilters;
			label: string;
			choices: [string, string][];
		}[] = [
			{
				key: "folder",
				label: t("library.folder"),
				choices: options.folders.map(([id, label]) => [
					id,
					id === "papers"
						? t("library.rootFolder")
						: label.replace(/^papers\//i, ""),
				]),
			},
			{
				key: "tag",
				label: t("library.tag"),
				choices: options.tags.map((x) => [x, x]),
			},
			{
				key: "year",
				label: t("library.year"),
				choices: options.years.map((year) => [
					String(year),
					t("libraryDesign.year", { year }),
				]),
			},
			{
				key: "author",
				label: t("library.author"),
				choices: options.authors.map((x) => [x, x]),
			},
			{
				key: "read",
				label: t("library.readStatus"),
				choices: [
					["read", t("library.read")],
					["unread", t("library.unread")],
				],
			},
		];
		return fields;
	}, [all, t]);
	const active = fields.filter(({ key }) => filters[key]);
	const searching = !!query.trim();
	const initialLoading = loading && !updated && !rows.length;
	const open = (paper: PaperMetadata) => {
		markRecent(scope, paper.id);
		setRecent(getRecent(scope));
		closeDetails();
		onSelect(paper);
	};
	// The shared reader stores all page numbers in one JSON object. Parse it once per list.
	const positions = readJsonStorage<Record<string, number>>(
		"agentero-pdf-reading-pos",
		{},
	);
	const empty = !restoring && !initialLoading && filtered.length === 0;
	const unavailable = !connected || failed;
	const noCatalog = unavailable && !all.length;
	const status = (
		<div
			role="status"
			className="flex flex-wrap items-center justify-between gap-x-2 px-4 py-2 text-muted-foreground text-sm md:px-6"
		>
			<div>
				{unavailable && (
					<p>
						{connected && t("shelf.failed")}{" "}
						{t("libraryDesign.readable", { count: pins.length })}
					</p>
				)}
				{unavailable && updated && (
					<p>
						{t("shelf.updated", { time: new Date(updated).toLocaleString() })}
					</p>
				)}
				{storageFailed && <p>{t("shelf.storageFailed")}</p>}
			</div>
			{failed && connected && (
				<Button
					className="min-h-11"
					variant="secondary"
					disabled={loading}
					onClick={() => void refresh()}
				>
					{t("readerExtra.retry")}
				</Button>
			)}
		</div>
	);
	return (
		<section className="flex h-full min-h-0 min-w-0 select-none flex-col">
			<div className="@container shrink-0 px-3 md:px-6">
				<div className="flex @max-[18rem]:grid @max-[18rem]:grid-cols-2 max-w-xl items-stretch gap-0.5 rounded-2xl bg-muted p-1">
					{(["all", "recent", "later", "saved"] as const).map((key) => (
						<button
							key={key}
							type="button"
							aria-pressed={shelf === key}
							className="min-h-[44px] min-w-[44px] flex-auto rounded-xl px-1 font-medium text-muted-foreground text-sm leading-tight [overflow-wrap:anywhere] aria-pressed:bg-background aria-pressed:font-semibold aria-pressed:text-foreground aria-pressed:shadow-sm"
							onClick={() => setShelf(key)}
						>
							{t(`shelf.${key}`)}
						</button>
					))}
				</div>
			</div>
			<div className="flex shrink-0 items-center pr-2 pl-4 md:px-6">
				<div className="min-w-0 flex-1 text-muted-foreground text-sm tabular-nums">
					{!noCatalog && !initialLoading && (
						<output aria-live="polite">
							{t("library.resultCount", { count: filtered.length })}
							{shelf === "saved" &&
								!searching &&
								!active.length &&
								` · ${formatSize(pins.reduce((total, pin) => total + pin.size, 0))}`}
						</output>
					)}
				</div>
				{active.length > 0 && (
					<Button
						variant="ghost"
						className="min-h-11 px-2"
						onClick={() => onFiltersChange(emptyLibraryFilters)}
					>
						{t("library.clearFilters")}
					</Button>
				)}
				<Button
					variant="ghost"
					size="icon"
					className={cn(
						"size-11 rounded-full",
						active.length > 0 && "bg-muted",
					)}
					aria-label={t("shelf.filters")}
					aria-expanded={showFilters}
					onClick={() => setShowFilters(true)}
				>
					<SlidersHorizontal className="size-5" />
				</Button>
				<Button
					variant="ghost"
					size="icon"
					className="size-11"
					aria-label={t("shelf.refresh")}
					disabled={!connected || loading}
					onClick={() => void refresh()}
				>
					<RefreshCw
						className={cn("size-5", loading && "motion-safe:animate-spin")}
					/>
				</Button>
			</div>
			{active.length > 0 && (
				<div
					className="flex shrink-0 gap-2 overflow-x-auto px-4 md:px-6"
					data-no-swipe
				>
					{active.map(({ key, label, choices }) => {
						const value =
							choices.find(([id]) => id === filters[key])?.[1] ?? filters[key];
						return (
							<button
								type="button"
								key={key}
								className="flex min-h-11 max-w-full shrink-0 items-center py-1.5 text-sm"
								aria-label={t("libraryDesign.removeFilter", { label, value })}
								onClick={() => onFiltersChange({ ...filters, [key]: "" })}
							>
								<span className="flex min-w-0 items-center gap-1 rounded-full bg-secondary px-3 py-1.5">
									<span className="truncate">{value}</span>
									<X className="size-4 shrink-0" />
								</span>
							</button>
						);
					})}
				</div>
			)}
			<div ref={list} className="agentero-scroll min-h-0 flex-1">
				{!noCatalog && (unavailable || storageFailed) && status}
				{initialLoading ? (
					<ul aria-busy="true">
						<li className="sr-only" role="status">
							{t("library.loading")}
						</li>
						{["one", "two", "three", "four", "five", "six"].map((key) => (
							<li
								key={key}
								aria-hidden="true"
								className="space-y-3 px-4 py-5 md:px-6"
							>
								<Skeleton className="h-4 w-4/5" />
								<Skeleton className="h-3 w-1/2" />
							</li>
						))}
					</ul>
				) : (
					<>
						<ul className="px-4 md:px-6">
							{filtered.slice(0, limit).map((paper, index) => {
								const page =
									positions?.[JSON.stringify([scope, paper.id])] ?? 0;
								const pinned = pinMap.has(paper.id);
								const saved = later.includes(paper.id);
								const progress = downloads.progress.get(paper.id);
								const resume = shelf === "recent" && index === 0;
								return (
									<li
										key={paper.path || paper.id}
										className={cn(
											"relative border-(--hairline) border-b last:border-0",
											selected &&
												matchesCatalogPaper(paper, selected) &&
												"bg-muted/60",
										)}
									>
										<button
											type="button"
											onClick={() => open(paper)}
											className="block w-full min-w-0 space-y-1.5 pt-3 pb-2 text-left active:opacity-60"
										>
											<span className="line-clamp-2 break-words font-medium text-[1.0625rem] leading-snug">
												<PaperTitle text={paper.title} />
											</span>
											<span className="flex min-h-9 items-center gap-1.5 pr-22 text-muted-foreground text-sm">
												{paper.authors.length > 0 && (
													<span className="truncate">
														{paper.authors.length > 1
															? t("libraryDesign.etAl", {
																	author: paper.authors[0],
																})
															: paper.authors[0]}
													</span>
												)}
												{paper.year && (
													<span className="shrink-0 tabular-nums">
														{paper.authors.length > 0 && "· "}
														{paper.year}
													</span>
												)}
												{paper.is_read && (
													<CircleCheck
														aria-label={t("library.read")}
														className="size-4 shrink-0"
													/>
												)}
												{pinned && (
													<Download
														aria-label={t("shelf.downloaded")}
														className="size-4 shrink-0"
													/>
												)}
											</span>
											{(resume || page > 1 || progress !== undefined) && (
												<span className="flex flex-wrap items-center gap-2 pr-22 font-medium text-sm">
													{resume && (
														<span className="flex items-center gap-1">
															<BookOpen className="size-4" />
															{t("libraryDesign.resume")}
														</span>
													)}
													{page > 1 &&
														t("shelf.page", { page: Math.floor(page) })}
													{progress !== undefined && (
														<span className="flex items-center gap-1 text-muted-foreground">
															<LoaderCircle className="size-4 motion-safe:animate-spin" />
															{progress > 0
																? `${progress}%`
																: t("libraryDesign.downloading")}
														</span>
													)}
												</span>
											)}
										</button>
										<div className="absolute right-0 bottom-1 flex">
											<Button
												variant="ghost"
												size="icon"
												className="size-11 text-muted-foreground aria-pressed:text-foreground"
												aria-label={t(
													saved ? "shelf.unsaveLater" : "shelf.saveLater",
												)}
												aria-pressed={saved}
												onClick={() => toggleLater(paper.id)}
											>
												<Bookmark
													className={cn("size-5", saved && "fill-current")}
												/>
											</Button>
											<Button
												variant="ghost"
												size="icon"
												className="size-11 text-muted-foreground"
												aria-label={t("shelf.details", { title: paper.title })}
												onClick={() => libraryState.showDetails(paper)}
											>
												<CircleEllipsis className="size-5" />
											</Button>
										</div>
									</li>
								);
							})}
						</ul>
						{filtered.length > limit && (
							<Button
								className="min-h-11 w-full"
								variant="ghost"
								onClick={() => setLimit((n) => n + PAGE_SIZE)}
							>
								{t("shelf.more")}
							</Button>
						)}
						{empty && (
							<div
								className={cn(
									"flex flex-col items-center justify-center gap-3 p-5 text-center text-muted-foreground",
									searching ? "py-5" : "min-h-3/5",
								)}
							>
								{noCatalog ? (
									<>
										{status}
										{!connected && <p>{t("libraryDesign.prepare")}</p>}
									</>
								) : searching || active.length ? (
									t("library.noMatches")
								) : shelf === "saved" ? (
									t("shelf.emptySaved")
								) : shelf === "recent" ? (
									t("shelf.emptyRecent")
								) : shelf === "later" ? (
									t("shelf.emptyLater")
								) : (
									connected &&
									updated &&
									!failed && (
										<>
											<p>{t("library.empty")}</p>
											<Button className="min-h-11" onClick={onCollect}>
												{t("inbox.title")}
											</Button>
										</>
									)
								)}
							</div>
						)}
					</>
				)}
				{searching && connected && (
					<MobileVaultResults
						key={query.trim()}
						papers={papers}
						query={query.trim()}
						onOpen={open}
					/>
				)}
			</div>
			{showFilters && (
				<MobileSheet
					open
					onOpenChange={setShowFilters}
					title={t("shelf.filters")}
				>
					<div className="min-w-0 divide-y divide-border/60 rounded-2xl bg-muted/60 px-4">
						{fields.map(({ key, label, choices }) => (
							<label
								key={key}
								className="flex min-h-14 items-center justify-between gap-3 font-medium text-base"
							>
								{label}
								<select
									aria-label={label}
									value={filters[key]}
									onChange={(event) =>
										onFiltersChange({ ...filters, [key]: event.target.value })
									}
									className="min-h-11 min-w-0 flex-1 truncate bg-transparent text-right text-base text-muted-foreground"
								>
									<option value="">{t("shelf.all")}</option>
									{filters[key] &&
										!choices.some(([id]) => id === filters[key]) && (
											<option value={filters[key]}>{filters[key]}</option>
										)}
									{choices.map(([id, name]) => (
										<option key={id} value={id}>
											{name}
										</option>
									))}
								</select>
							</label>
						))}
					</div>
					<div className="flex flex-wrap justify-between gap-2">
						<Button
							disabled={!active.length}
							variant="ghost"
							className="min-h-11"
							onClick={() => onFiltersChange(emptyLibraryFilters)}
						>
							{t("library.clearFilters")}
						</Button>
						<Button
							className="min-h-12 flex-1 rounded-xl"
							onClick={() => setShowFilters(false)}
						>
							{t("library.resultCount", { count: filtered.length })}
						</Button>
					</div>
				</MobileSheet>
			)}
			{details && (
				<MobilePaperDetails
					canWrite={canWrite}
					key={JSON.stringify([details.paper.id, details.paper.path])}
					scope={scope}
					connected={connected}
					initial={
						papers.find((row) => matchesCatalogPaper(row, details.paper)) ??
						details.paper
					}
					libraryState={libraryState}
					pin={pinMap.get(details.paper.id)}
					onOpen={details.source ? undefined : open}
					onClose={closeDetails}
				/>
			)}
		</section>
	);
}
