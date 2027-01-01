import {
	ArrowUp,
	BookOpen,
	Check,
	ChevronDown,
	ChevronLeft,
	ChevronRight,
	ChevronUp,
	ExternalLink,
	FileText,
	Flame,
	FolderInput,
	Globe,
	Languages,
	LoaderCircle,
	Search,
	X,
} from "lucide-react";
import {
	type ComponentProps,
	type ReactNode,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { SiGithub } from "react-icons/si";
import { PaperTitle } from "@/components/paper/paper-title";
import { SelectionSurface } from "@/components/selection/selection-surface";
import { EmptyState } from "@/components/shared/empty-state";
import { MathText } from "@/components/shared/math-text";
import { SegmentedControl } from "@/components/shared/segmented-control";
import { MoveDestinationPicker } from "@/components/sidebar/file-tree/move-destination-picker";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
	InputGroup,
	InputGroupAddon,
	InputGroupButton,
	InputGroupInput,
} from "@/components/ui/input-group";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { useLibraryStore, useVaultStore } from "@/hooks/use-app-stores";
import { errorText } from "@/lib/core/error";
import { cn } from "@/lib/core/utils";
import { currentLookupParentDir } from "@/lib/paper/library-actions";
import { notifyError } from "@/lib/platform/notify";
import {
	currentUtcIsoWeek,
	currentUtcMonth,
	filterAndSortHuggingFacePapers,
	formatCompactCount,
	HUGGING_FACE_FEED_MODES,
	HUGGING_FACE_SORTS,
	type HuggingFaceFeedMode,
	type HuggingFaceFeedRequest,
	type HuggingFacePaper,
	type HuggingFaceSort,
	loadHuggingFacePapers,
	readHuggingFacePrefs,
	shiftIsoWeek,
	shiftUtcDate,
	shiftUtcMonth,
	todayUtcDate,
	writeHuggingFacePrefs,
} from "@/lib/plaza/huggingface";
import { importPlazaPaper } from "@/lib/plaza/import";
import { matchingImportedIds } from "@/lib/plaza/imported";
import { runTranslate } from "@/lib/translate";
import { openRemoteArxivPaper } from "@/lib/workspace/actions";
import { openWebLink } from "@/lib/workspace/open-web-link";

type FeedState =
	| { status: "loading" | "error" }
	| {
			status: "ready";
			papers: HuggingFacePaper[];
			hasMore: boolean;
			resolvedDate?: string;
			page: number;
			loadingMore: boolean;
	  };

function currentFeed(mode: HuggingFaceFeedMode): HuggingFaceFeedRequest {
	switch (mode) {
		case "daily":
			return { mode, date: todayUtcDate(), autoFallback: true };
		case "weekly":
			return { mode, week: currentUtcIsoWeek() };
		case "monthly":
			return { mode, month: currentUtcMonth() };
		default:
			return { mode };
	}
}

export function PlazaHuggingFaceView({
	className,
	active = true,
}: {
	className?: string;
	active?: boolean;
}) {
	const { t } = useTranslation("sidebar");
	const [prefs] = useState(readHuggingFacePrefs);
	const [request, setRequest] = useState(() => currentFeed(prefs.mode));
	const [sort, setSort] = useState(prefs.sort);
	const [codeOnly, setCodeOnly] = useState(prefs.codeOnly);
	const [query, setQuery] = useState("");
	const [feed, setFeed] = useState<FeedState>({ status: "loading" });
	const [destinations, setDestinations] = useState(
		() => new Map<string, string>(),
	);
	const controllerRef = useRef<AbortController | null>(null);
	const generation = useRef(0);
	const vaultPath = useVaultStore((state) => state.vaultPath);
	const library = useLibraryStore((state) => state.papers);
	const mode = request.mode;
	const papers = feed.status === "ready" ? feed.papers : null;
	const visiblePapers = useMemo(
		() =>
			filterAndSortHuggingFacePapers(papers ?? [], { sort, query, codeOnly }),
		[papers, sort, query, codeOnly],
	);
	const importedIds = useMemo(
		() =>
			new Set(
				matchingImportedIds(
					papers?.map((paper) => paper.arxivId) ?? [],
					library,
				),
			),
		[papers, library],
	);

	useEffect(() => {
		writeHuggingFacePrefs({ mode, sort, codeOnly });
	}, [mode, sort, codeOnly]);

	useEffect(() => {
		const controller = new AbortController();
		controllerRef.current = controller;
		const requestGeneration = ++generation.current;
		const isCurrent = () =>
			requestGeneration === generation.current && !controller.signal.aborted;
		loadHuggingFacePapers(request, controller.signal).then(
			(next) => {
				if (isCurrent())
					setFeed({ ...next, status: "ready", page: 0, loadingMore: false });
			},
			() => {
				if (isCurrent()) setFeed({ status: "error" });
			},
		);
		return () => controller.abort();
	}, [request]);

	const editionRequest: HuggingFaceFeedRequest =
		mode === "daily" && feed.status === "ready" && feed.resolvedDate
			? { mode, date: feed.resolvedDate }
			: request;
	const editionRequestRef = useRef(editionRequest);
	editionRequestRef.current = editionRequest;
	const wasActiveRef = useRef(active);

	useEffect(() => {
		const reentered = active && !wasActiveRef.current;
		wasActiveRef.current = active;
		if (reentered) {
			controllerRef.current?.abort();
			setFeed({ status: "loading" });
			setRequest({ ...editionRequestRef.current });
		}
	}, [active]);

	function startRequest(next: HuggingFaceFeedRequest) {
		controllerRef.current?.abort();
		setFeed({ status: "loading" });
		setRequest({ ...next });
	}

	const reload = () => startRequest(editionRequest);

	async function loadMore() {
		if (feed.status !== "ready" || !feed.hasMore || feed.loadingMore) return;
		const signal = controllerRef.current?.signal;
		if (!signal || signal.aborted) return;
		const requestGeneration = generation.current;
		const isCurrent = () =>
			requestGeneration === generation.current && !signal.aborted;
		const page = feed.page + 1;
		setFeed({ ...feed, loadingMore: true });
		try {
			const next = await loadHuggingFacePapers(
				{ ...editionRequest, page },
				signal,
			);
			if (!isCurrent()) return;
			const known = new Set(feed.papers.map((paper) => paper.arxivId));
			const added = next.papers.filter((paper) => !known.has(paper.arxivId));
			setFeed({
				...feed,
				papers: [...feed.papers, ...added],
				page,
				hasMore: next.hasMore && added.length > 0,
				loadingMore: false,
			});
		} catch (error) {
			if (!isCurrent()) return;
			setFeed({ ...feed, loadingMore: false });
			notifyError(errorText(error));
		}
	}

	const loading =
		feed.status === "loading" || (feed.status === "ready" && feed.loadingMore);
	const loadMoreButton = feed.status === "ready" && feed.hasMore && (
		<Button
			type="button"
			size="sm"
			variant="outline"
			disabled={feed.loadingMore}
			onClick={() => void loadMore()}
		>
			{feed.loadingMore && (
				<LoaderCircle aria-hidden className="motion-safe:animate-spin" />
			)}
			{t("plaza.huggingfacePage.loadMore")}
		</Button>
	);

	return (
		<div className={cn("flex h-full min-h-0 flex-col", className)}>
			<div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-(--hairline) border-b bg-(--surface-header) px-3 py-2 backdrop-blur-xl">
				<SegmentedControl<HuggingFaceFeedMode>
					size="xs"
					ariaLabel={t("plaza.huggingfacePage.feedMode")}
					value={mode}
					onChange={(option) => {
						if (option !== mode) startRequest(currentFeed(option));
					}}
					options={HUGGING_FACE_FEED_MODES.map((option) => ({
						value: option,
						icon: option === "trending" ? <Flame aria-hidden /> : undefined,
						label: t(`plaza.huggingfacePage.modes.${option}`),
					}))}
				/>
				{editionRequest.mode !== "trending" && (
					<PeriodControls request={editionRequest} onChange={startRequest} />
				)}
				<div className="ml-auto flex flex-wrap items-center gap-1">
					<InputGroup className="h-7 w-44 max-w-full border-(--hairline) bg-card shadow-xs">
						<InputGroupAddon>
							<Search aria-hidden className="size-3.5 text-muted-foreground" />
						</InputGroupAddon>
						<InputGroupInput
							value={query}
							className="h-full pr-1 text-xs"
							aria-label={t("plaza.huggingfacePage.search")}
							placeholder={t("plaza.huggingfacePage.search")}
							onChange={(event) => setQuery(event.target.value)}
						/>
						{query && (
							<InputGroupAddon align="inline-end" className="pr-1">
								<InputGroupButton
									size="icon-xs"
									aria-label={t("plaza.huggingfacePage.clearSearch")}
									className="text-muted-foreground hover:text-foreground"
									onClick={() => setQuery("")}
								>
									<X aria-hidden />
								</InputGroupButton>
							</InputGroupAddon>
						)}
					</InputGroup>
					<ActionButton
						label={t("plaza.huggingfacePage.codeOnly")}
						aria-pressed={codeOnly}
						variant={codeOnly ? "secondary" : "ghost"}
						onClick={() => setCodeOnly(!codeOnly)}
					>
						<SiGithub aria-hidden />
					</ActionButton>
					<Select
						value={sort}
						onValueChange={(value: HuggingFaceSort) => setSort(value)}
					>
						<SelectTrigger
							size="sm"
							aria-label={t("plaza.huggingfacePage.sortBy")}
						>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{HUGGING_FACE_SORTS.map((option) => (
								<SelectItem key={option} value={option}>
									{t(`plaza.huggingfacePage.sorts.${option}`)}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
			</div>
			<div
				className="agentero-scroll min-h-0 flex-1 overflow-y-auto p-3"
				aria-busy={loading}
			>
				{feed.status === "loading" && (
					<EmptyState>{t("plaza.huggingfacePage.loading")}</EmptyState>
				)}
				{feed.status === "error" && (
					<EmptyState className="flex flex-col gap-2">
						{t("plaza.huggingfacePage.loadFailed")}
						<Button type="button" size="sm" variant="outline" onClick={reload}>
							{t("plaza.arxivRec.retry")}
						</Button>
					</EmptyState>
				)}
				{feed.status === "ready" && (
					<>
						{feed.papers.length === 0 ? (
							<EmptyState className="flex flex-col gap-2">
								{t("plaza.huggingfacePage.empty")}
								{editionRequest.mode === "daily" && (
									<Button
										type="button"
										size="sm"
										variant="outline"
										disabled={editionRequest.date <= FIRST_DAILY_DATE}
										onClick={() =>
											startRequest({
												mode: "daily",
												date: shiftUtcDate(editionRequest.date, -1),
											})
										}
									>
										{t("plaza.huggingfacePage.previousDay")}
									</Button>
								)}
							</EmptyState>
						) : visiblePapers.length === 0 ? (
							<EmptyState className="flex flex-col gap-2">
								{t("plaza.huggingfacePage.noMatches")}
								<div className="flex flex-wrap justify-center gap-2">
									<Button
										type="button"
										size="sm"
										variant="outline"
										onClick={() => {
											setQuery("");
											setCodeOnly(false);
										}}
									>
										{t("plaza.huggingfacePage.clearFilters")}
									</Button>
									{loadMoreButton}
								</div>
							</EmptyState>
						) : (
							<div className="mx-auto grid max-w-7xl grid-cols-[repeat(auto-fill,minmax(min(100%,21rem),1fr))] items-start gap-4">
								{visiblePapers.map((paper) => (
									<PaperCard
										key={`${vaultPath ?? ""}:${paper.arxivId}`}
										paper={paper}
										imported={importedIds.has(paper.arxivId)}
										vaultPath={vaultPath}
										lastFolder={
											vaultPath ? (destinations.get(vaultPath) ?? null) : null
										}
										rememberFolder={(folder) => {
											if (vaultPath)
												setDestinations((prev) =>
													new Map(prev).set(vaultPath, folder),
												);
										}}
									/>
								))}
							</div>
						)}
						{visiblePapers.length > 0 && loadMoreButton && (
							<div className="mt-3 flex justify-center">{loadMoreButton}</div>
						)}
					</>
				)}
			</div>
		</div>
	);
}

type PeriodRequest = Exclude<HuggingFaceFeedRequest, { mode: "trending" }>;
const FIRST_DAILY_DATE = "2023-01-01";

function PeriodControls({
	request,
	onChange,
}: {
	request: PeriodRequest;
	onChange: (request: HuggingFaceFeedRequest) => void;
}) {
	const { t } = useTranslation("sidebar");
	const dailyDate = request.mode === "daily" ? request.date : "";
	const [draftDate, setDraftDate] = useState(dailyDate);
	useEffect(() => setDraftDate(dailyDate), [dailyDate]);
	const now = new Date();
	const today = todayUtcDate(now);
	const current = {
		daily: today,
		weekly: currentUtcIsoWeek(now),
		monthly: currentUtcMonth(now),
	};
	const value =
		request.mode === "daily"
			? request.date
			: request.mode === "weekly"
				? request.week
				: request.month;
	const currentValue = current[request.mode];

	function step(delta: number) {
		switch (request.mode) {
			case "daily":
				onChange({ mode: "daily", date: shiftUtcDate(request.date, delta) });
				break;
			case "weekly":
				onChange({ mode: "weekly", week: shiftIsoWeek(request.week, delta) });
				break;
			case "monthly":
				onChange({
					mode: "monthly",
					month: shiftUtcMonth(request.month, delta),
				});
				break;
		}
	}

	return (
		<div className="inline-flex items-center gap-0.5">
			<ActionButton
				label={t("plaza.huggingfacePage.previousPeriod")}
				disabled={request.mode === "daily" && request.date <= FIRST_DAILY_DATE}
				onClick={() => step(-1)}
			>
				<ChevronLeft aria-hidden />
			</ActionButton>
			{request.mode === "daily" ? (
				<Input
					type="date"
					className="h-7 w-auto tabular-nums"
					value={draftDate}
					min={FIRST_DAILY_DATE}
					max={today}
					aria-label={t("plaza.huggingfacePage.editionDate")}
					onChange={(event) => {
						const { value } = event.currentTarget;
						setDraftDate(value);
						if (
							/^\d{4}-\d{2}-\d{2}$/.test(value) &&
							value >= FIRST_DAILY_DATE &&
							value <= today
						) {
							onChange({ mode: "daily", date: value });
						}
					}}
					onBlur={() => {
						if (draftDate !== request.date) setDraftDate(request.date);
					}}
				/>
			) : (
				<Tooltip>
					<TooltipTrigger asChild>
						<Button
							type="button"
							variant="ghost"
							size="sm"
							className="tabular-nums disabled:opacity-100"
							disabled={value === currentValue}
							onClick={() => onChange(currentFeed(request.mode))}
						>
							{value}
						</Button>
					</TooltipTrigger>
					<TooltipContent>
						{t("plaza.huggingfacePage.currentPeriod")}
					</TooltipContent>
				</Tooltip>
			)}
			<ActionButton
				label={t("plaza.huggingfacePage.nextPeriod")}
				disabled={value >= currentValue}
				onClick={() => step(1)}
			>
				<ChevronRight aria-hidden />
			</ActionButton>
		</div>
	);
}

function ActionButton({
	label,
	size = "icon-sm",
	variant = "ghost",
	children,
	...props
}: ComponentProps<typeof Button> & { label: string }) {
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<Button
					type="button"
					size={size}
					variant={variant}
					aria-label={label}
					{...props}
				>
					{children}
				</Button>
			</TooltipTrigger>
			<TooltipContent>{label}</TooltipContent>
		</Tooltip>
	);
}

function PaperCard({
	paper,
	imported,
	vaultPath,
	lastFolder,
	rememberFolder,
}: {
	paper: HuggingFacePaper;
	imported: boolean;
	vaultPath: string | null;
	lastFolder: string | null;
	rememberFolder: (folder: string) => void;
}) {
	const { t } = useTranslation("sidebar");
	const { t: tApp } = useTranslation("app");
	const popupId = useId();
	const tree = useVaultStore((state) => state.tree);
	const [expanded, setExpanded] = useState(false);
	const [translation, setTranslation] = useState<string | null>(null);
	const [showTranslation, setShowTranslation] = useState(false);
	const [translating, setTranslating] = useState(false);
	const mountedRef = useRef(true);
	const collapsedWhileTranslatingRef = useRef(false);
	const [importState, setImportState] = useState<"idle" | "pending" | "done">(
		"idle",
	);
	const [pickerOpen, setPickerOpen] = useState(false);
	const [newFolder, setNewFolder] = useState("");
	const url = `https://huggingface.co/papers/${paper.arxivId}`;
	const arxivUrl = `https://arxiv.org/abs/${paper.arxivId}`;
	const fullText = paper.abstract || paper.aiSummary;
	const summary = paper.aiSummary || paper.abstract;
	const displayDate = paper.edition ?? paper.publishedDate;
	const authors = paper.authors.join(", ");
	const isImported = imported || importState === "done";

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	async function translateAbstract() {
		if (!fullText || translating) return;
		if (translation !== null) {
			setShowTranslation(!showTranslation);
			setExpanded(true);
			return;
		}
		collapsedWhileTranslatingRef.current = false;
		setTranslating(true);
		try {
			const result = await runTranslate({
				text: fullText,
				context: {
					surface: "huggingface-daily-papers",
					paperId: paper.arxivId,
				},
			});
			if (!mountedRef.current) return;
			setTranslation(result);
			if (!collapsedWhileTranslatingRef.current) {
				setShowTranslation(true);
				setExpanded(true);
			}
		} catch (error) {
			if (mountedRef.current) notifyError(errorText(error));
		} finally {
			if (mountedRef.current) setTranslating(false);
		}
	}

	async function importTo(folder: string) {
		setPickerOpen(false);
		setImportState("pending");
		rememberFolder(folder);
		const ok = await importPlazaPaper(
			{ id: paper.arxivId, url: arxivUrl, title: paper.title },
			folder,
		);
		if (mountedRef.current) setImportState(ok ? "done" : "idle");
	}

	const importLabel = isImported
		? t("plaza.paperActions.imported")
		: importState === "pending"
			? t("plaza.huggingfacePage.importing")
			: t("plaza.paperActions.import");
	const importDisabled = isImported || importState === "pending" || !vaultPath;
	const { upvotes, githubRepo, githubStars, projectPage } = paper;

	const coverIconBtnClass =
		"size-7 shrink-0 rounded-full border-0 bg-black/55 p-0 text-white/95 backdrop-blur-md hover:bg-black/75 hover:text-white dark:hover:bg-black/75";

	return (
		<article className="group relative flex min-w-0 flex-col overflow-hidden rounded-(--radius-card) border border-(--hairline) bg-card shadow-xs transition-[border-color,box-shadow] duration-(--motion-duration-fast) ease-(--motion-ease-out) hover:border-border hover:shadow-raised motion-reduce:transition-none">
			<PaperCover key={paper.thumbnail} thumbnail={paper.thumbnail}>
				<div className="absolute inset-x-2.5 top-2.5 z-10 flex items-center justify-between gap-2">
					{upvotes !== undefined ? (
						<div className="flex shrink-0 items-center rounded-full bg-black/55 px-2.5 py-0.5 font-medium text-micro text-white/95 tabular-nums backdrop-blur-md">
							<PaperMetric
								label={t("plaza.huggingfacePage.metricCount", {
									metric: t("plaza.huggingfacePage.sorts.upvotes"),
									count: upvotes,
								})}
							>
								<ArrowUp aria-hidden className="size-3 shrink-0" />
								{formatCompactCount(upvotes)}
							</PaperMetric>
						</div>
					) : (
						<span aria-hidden />
					)}
					<div className="flex shrink-0 items-center gap-1">
						{projectPage && (
							<ActionButton
								label={t("plaza.huggingfacePage.projectPage")}
								className={coverIconBtnClass}
								onClick={(event) => openWebLink(projectPage, event)}
							>
								<Globe aria-hidden className="size-3.5" />
							</ActionButton>
						)}
						{githubRepo && (
							<ActionButton
								label={
									githubStars === undefined
										? t("plaza.huggingfacePage.repository")
										: t("plaza.huggingfacePage.repositoryStars", {
												count: githubStars,
											})
								}
								className={coverIconBtnClass}
								onClick={(event) => openWebLink(githubRepo, event)}
							>
								<SiGithub aria-hidden className="size-3.5" />
							</ActionButton>
						)}
						<ActionButton
							label={t("plaza.huggingfacePage.openHuggingFace")}
							className={coverIconBtnClass}
							onClick={(event) => openWebLink(url, event)}
						>
							<ExternalLink aria-hidden className="size-3.5" />
						</ActionButton>
						<ActionButton
							label={t("plaza.arxivRec.read")}
							className={coverIconBtnClass}
							onClick={() =>
								openRemoteArxivPaper({
									arxivId: paper.arxivId,
									title: paper.title,
									abstract: fullText || undefined,
									url: arxivUrl,
								})
							}
						>
							<BookOpen aria-hidden className="size-3.5" />
						</ActionButton>
						<Popover
							open={pickerOpen}
							onOpenChange={(open) => {
								setPickerOpen(open);
								if (!open) setNewFolder("");
							}}
						>
							<Tooltip>
								<TooltipTrigger asChild>
									<PopoverTrigger asChild>
										<Button
											type="button"
											variant="ghost"
											size="icon-sm"
											aria-label={importLabel}
											disabled={importDisabled}
											className={coverIconBtnClass}
										>
											{isImported ? (
												<Check aria-hidden className="size-3.5" />
											) : importState === "pending" ? (
												<LoaderCircle
													aria-hidden
													className="size-3.5 motion-safe:animate-spin"
												/>
											) : (
												<FolderInput aria-hidden className="size-3.5" />
											)}
										</Button>
									</PopoverTrigger>
								</TooltipTrigger>
								<TooltipContent>{importLabel}</TooltipContent>
							</Tooltip>
							{pickerOpen && (
								<MoveDestinationPicker
									vaultPath={vaultPath}
									nodes={tree}
									sourcePaths={[]}
									selectedFolder={lastFolder ?? currentLookupParentDir()}
									newFolder={newFolder}
									busy={false}
									onNewFolderChange={setNewFolder}
									onConfirm={importTo}
									title={t("plaza.importToFolder")}
									idPrefix={popupId}
									side="bottom"
								/>
							)}
						</Popover>
					</div>
				</div>
				<div className="absolute inset-x-0 bottom-0 z-10 px-3.5 pt-8 pb-3">
					<h2
						className="line-clamp-3 break-words font-semibold text-sm text-white leading-snug tracking-tight drop-shadow-sm [overflow-wrap:anywhere]"
						title={paper.title}
					>
						<PaperTitle text={paper.title} title="" />
					</h2>
				</div>
			</PaperCover>
			<div className="flex flex-1 flex-col gap-2.5 p-3.5">
				{(paper.organization || authors) && (
					<p
						className="line-clamp-2 text-muted-foreground text-xs leading-relaxed"
						title={
							[paper.organization, authors].filter(Boolean).join(" · ") ||
							undefined
						}
					>
						{paper.organization && (
							<span className="font-medium text-foreground/85">
								{paper.organization}
							</span>
						)}
						{paper.organization && authors && " · "}
						{authors}
					</p>
				)}
				{fullText ? (
					<div className="space-y-1.5">
						<div className="flex items-center justify-between gap-2">
							<h4 className="font-semibold text-caption text-muted-foreground tracking-label">
								{tApp("sidebarGraph.abstract")}
							</h4>
							<button
								type="button"
								disabled={translating}
								aria-label={t(
									translating
										? "plaza.huggingfacePage.translating"
										: showTranslation
											? "plaza.huggingfacePage.showOriginal"
											: translation !== null
												? "plaza.huggingfacePage.showTranslation"
												: "plaza.huggingfacePage.translate",
								)}
								onClick={() => void translateAbstract()}
								className={cn(
									"apple-press inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-caption text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60",
									showTranslation &&
										translation !== null &&
										"bg-muted/70 text-foreground",
								)}
							>
								{translating ? (
									<LoaderCircle
										aria-hidden
										className="size-3 motion-safe:animate-spin"
									/>
								) : (
									<Languages className="size-3" aria-hidden />
								)}
								<span>
									{translating
										? tApp("sidebarGraph.translatingAbstract")
										: showTranslation && translation !== null
											? tApp("sidebarGraph.showOriginalAbstract")
											: translation !== null
												? tApp("sidebarGraph.showTranslatedAbstract")
												: tApp("sidebarGraph.translateAbstract")}
								</span>
							</button>
						</div>
						<SelectionSurface
							source={{
								sourcePath: url,
								sourceUrl: url,
								sourceTitle: paper.title,
								origin: "markdown",
								surface: "abstract",
							}}
							className={cn(
								"whitespace-pre-wrap break-words select-text text-caption text-muted-foreground leading-relaxed",
								!expanded && "line-clamp-3 h-[3.75rem]",
							)}
						>
							<MathText
								prose
								text={
									showTranslation && translation !== null
										? translation
										: expanded
											? fullText
											: summary
								}
								title=""
							/>
						</SelectionSurface>
					</div>
				) : (
					!expanded && <div className="h-[3.75rem]" aria-hidden />
				)}
				{(fullText || displayDate) && (
					<div className="mt-auto flex items-center justify-between gap-2">
						{fullText ? (
							<ActionButton
								label={t(
									expanded
										? "plaza.huggingfacePage.collapseAbstract"
										: "plaza.huggingfacePage.expandAbstract",
								)}
								aria-expanded={expanded}
								className="-ml-1.5 text-muted-foreground hover:text-foreground"
								onClick={() => {
									if (expanded) {
										if (translating)
											collapsedWhileTranslatingRef.current = true;
										setShowTranslation(false);
									}
									setExpanded(!expanded);
								}}
							>
								{expanded ? (
									<ChevronUp aria-hidden />
								) : (
									<ChevronDown aria-hidden />
								)}
							</ActionButton>
						) : (
							<span aria-hidden />
						)}
						{displayDate ? (
							<span className="text-caption text-muted-foreground tabular-nums">
								{paper.edition &&
								paper.publishedDate &&
								paper.edition !== paper.publishedDate ? (
									<Tooltip>
										<TooltipTrigger asChild>
											{/* biome-ignore lint/a11y/noNoninteractiveTabindex: Focus opens the publication date tooltip. */}
											<time dateTime={displayDate} tabIndex={0}>
												{displayDate}
											</time>
										</TooltipTrigger>
										<TooltipContent>
											{t("plaza.huggingfacePage.publishedDate", {
												date: paper.publishedDate,
											})}
										</TooltipContent>
									</Tooltip>
								) : (
									<time dateTime={displayDate}>{displayDate}</time>
								)}
							</span>
						) : null}
					</div>
				)}
			</div>
		</article>
	);
}

function PaperMetric({
	label,
	children,
}: {
	label: string;
	children: ReactNode;
}) {
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<span className="inline-flex items-center gap-1">
					<span className="sr-only">{label}</span>
					<span aria-hidden className="inline-flex items-center gap-1">
						{children}
					</span>
				</span>
			</TooltipTrigger>
			<TooltipContent>{label}</TooltipContent>
		</Tooltip>
	);
}

function PaperCover({
	thumbnail,
	children,
}: {
	thumbnail: string | null;
	children?: ReactNode;
}) {
	const [failed, setFailed] = useState(false);
	return (
		<div className="relative h-64 w-full shrink-0 select-none overflow-hidden bg-linear-to-br from-slate-800 via-slate-900 to-zinc-950">
			{(!thumbnail || failed) && (
				<div
					aria-hidden
					className="pointer-events-none absolute inset-0 flex items-start p-3.5 pt-10"
					style={{
						backgroundImage:
							"radial-gradient(rgba(255,255,255,0.09) 1px, transparent 1px)",
						backgroundSize: "14px 14px",
					}}
				>
					<FileText className="size-8 stroke-[1.2] text-white/20" />
				</div>
			)}
			{thumbnail && !failed && (
				<img
					alt=""
					src={thumbnail}
					loading="lazy"
					decoding="async"
					referrerPolicy="no-referrer"
					className="pointer-events-none absolute inset-0 h-full w-full bg-white object-cover object-top"
					onError={() => setFailed(true)}
				/>
			)}
			<div
				aria-hidden
				className="pointer-events-none absolute inset-0 bg-linear-to-t from-black/88 via-black/42 to-black/15"
			/>
			{children}
		</div>
	);
}
