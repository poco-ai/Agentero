/**
 * Native 广场 panel: upcoming CCF conference deadlines.
 *
 * A flat "what's due next" list sourced entirely from the upstream
 * ccf-deadlines dataset (see `lib/plaza/ccf-deadlines.ts`). Each row keeps only
 * the CCF rank, the submission deadline and the official site link.
 */
import { ExternalLink, Loader2, Search, Settings2, Star } from "lucide-react";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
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
import { useCcfStarredStore } from "@/hooks/use-ccf-starred";
import { errorText } from "@/lib/core/error";
import { cn } from "@/lib/core/utils";
import { openExternalUrl } from "@/lib/platform/open-external";
import {
	type CcfCategory,
	type CcfDeadlineItem,
	type CcfRank,
	ccfCategoriesOf,
	loadCcfDeadlines,
} from "@/lib/plaza/ccf-deadlines";
import { notifyError } from "@/lib/platform/notify";

const RANKS: readonly CcfRank[] = ["A", "B", "C", "N"];

/** Select value for "no category filter" (Radix forbids an empty value). */
const CATEGORY_ALL = "all";

/** i18n key per known CCF sub-area; kept literal so typed `t()` accepts it. */
const CATEGORY_LABEL_KEY = {
	DS: "plaza.ccfDeadlines.categories.ds",
	NW: "plaza.ccfDeadlines.categories.nw",
	SC: "plaza.ccfDeadlines.categories.sc",
	SE: "plaza.ccfDeadlines.categories.se",
	DB: "plaza.ccfDeadlines.categories.db",
	CT: "plaza.ccfDeadlines.categories.ct",
	CG: "plaza.ccfDeadlines.categories.cg",
	AI: "plaza.ccfDeadlines.categories.ai",
	HI: "plaza.ccfDeadlines.categories.hi",
	MX: "plaza.ccfDeadlines.categories.mx",
} as const satisfies Record<CcfCategory, string>;

/**
 * Monochrome rank ramp (no colour): A carries the most weight, N the least, so
 * the list stays scannable without a rainbow of badges.
 */
const RANK_CLASS: Record<CcfRank, string> = {
	A: "bg-foreground text-background",
	B: "bg-foreground/15 text-foreground",
	C: "bg-foreground/5 text-muted-foreground",
	N: "text-muted-foreground/70",
};

const SEGMENT_CLASS =
	"inline-flex h-6 min-w-6 items-center justify-center rounded-md px-2 font-medium text-caption tabular-nums transition-[color,background-color,transform] duration-[var(--motion-duration-micro)] ease-[var(--motion-ease-out)] active:scale-[0.96] motion-reduce:transition-none";

export function PlazaCcfDeadlinesView({ className }: { className?: string }) {
	const { t } = useTranslation("sidebar");
	const [items, setItems] = useState<CcfDeadlineItem[]>([]);
	const [busy, setBusy] = useState(true);
	const [error, setError] = useState(false);
	const [rankFilter, setRankFilter] = useState<CcfRank[]>([]);
	const [searchQuery, setSearchQuery] = useState("");
	const [starredOnly, setStarredOnly] = useState(false);
	const starredKeys = useCcfStarredStore((state) => state.starredKeys);
	const cardVisible = useCcfStarredStore((state) => state.cardVisible);
	const setCardVisible = useCcfStarredStore((state) => state.setCardVisible);
	const starredViewRequest = useCcfStarredStore(
		(state) => state.starredViewRequest,
	);
	const toggleStoredStar = useCcfStarredStore((state) => state.toggleStar);
	/** Selected CCF sub-area code; null shows every category. */
	const [category, setCategory] = useState<string | null>(null);
	const loadedRef = useRef(false);
	useEffect(() => {
		if (starredViewRequest === 0) return;

		setStarredOnly(true);
		setRankFilter([]);
		setCategory(null);
		setSearchQuery("");
	}, [starredViewRequest]);

	const load = useCallback(async () => {
		setBusy(true);
		try {
			setItems(await loadCcfDeadlines());
			setError(false);
		} catch (err) {
			setError(true);
			notifyError(errorText(err) || t("plaza.ccfDeadlines.loadFailed"));
		} finally {
			setBusy(false);
		}
	}, [t]);

	// Refresh on every open.
	useEffect(() => {
		if (loadedRef.current) return;
		loadedRef.current = true;
		void load();
	}, [load]);

	const categories = useMemo(() => ccfCategoriesOf(items), [items]);
	const toggleStar = (key: string) => {
		if (!toggleStoredStar(key)) {
			notifyError(t("plaza.ccfDeadlines.saveStarredFailed"));
		}
	};
	const normalizedQuery = searchQuery.trim().toLowerCase();

	const visible = items.filter(
		(item) =>
			(rankFilter.length === 0 || rankFilter.includes(item.rank)) &&
			(category === null || item.sub === category) &&
			(!starredOnly || starredKeys.includes(item.key)) &&
			item.title.toLowerCase().includes(normalizedQuery),
	);

	const toggleRank = (rank: CcfRank) =>
		setRankFilter((prev) =>
			prev.includes(rank) ? prev.filter((r) => r !== rank) : [...prev, rank],
		);

	const categoryLabel = (code: string) =>
		code in CATEGORY_LABEL_KEY
			? t(CATEGORY_LABEL_KEY[code as CcfCategory])
			: code;

	return (
		<div className={cn("relative flex h-full min-h-0 flex-col", className)}>
			<div className="agentero-scroll min-h-0 flex-1 overflow-y-auto">
				{/* Translucent chrome: rows scroll under it (Apple material). */}
				<div
					data-plaza-header
					className="sticky top-0 z-10 flex flex-wrap items-center gap-x-2 gap-y-1.5 bg-background/72 px-2.5 py-2 shadow-[0_1px_0_0_color-mix(in_oklch,var(--border)_55%,transparent)] backdrop-blur-xl backdrop-saturate-150 supports-backdrop-blur:bg-background/60 after:pointer-events-none after:absolute after:inset-x-0 after:top-full after:h-4 after:bg-gradient-to-b after:from-background/80 after:to-transparent after:content-['']"
				>
					<RankFilter
						selected={rankFilter}
						onToggle={toggleRank}
						onClear={() => setRankFilter([])}
					/>
					<Button
						type="button"
						variant="ghost"
						size="icon-sm"
						aria-label={t("plaza.ccfDeadlines.starredFilterLabel")}
						aria-pressed={starredOnly}
						title={t(
							starredOnly
								? "plaza.ccfDeadlines.clearStarredFilter"
								: "plaza.ccfDeadlines.starredFilterLabel",
						)}
						onClick={() => setStarredOnly((previous) => !previous)}
						className={cn(
							"h-6 w-6 rounded-md",
							starredOnly
								? "bg-foreground/15 text-foreground"
								: "bg-foreground/5 text-muted-foreground",
						)}
					>
						<Star
							aria-hidden
							className="size-3.5"
							fill={starredOnly ? "currentColor" : "none"}
						/>
					</Button>
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button
								type="button"
								variant="ghost"
								size="icon-sm"
								className="h-6 w-6 text-muted-foreground"
								aria-label={t("plaza.ccfDeadlines.displayOptions")}
								title={t("plaza.ccfDeadlines.displayOptions")}
							>
								<Settings2 aria-hidden className="size-3.5" />
							</Button>
						</DropdownMenuTrigger>

						<DropdownMenuContent align="start" className="w-64">
							<DropdownMenuCheckboxItem
								checked={cardVisible}
								onCheckedChange={(checked) => {
									if (!setCardVisible(checked === true)) {
										notifyError(t("plaza.ccfDeadlines.saveDisplayFailed"));
									}
								}}
							>
								{t("plaza.ccfDeadlines.showStarredCard")}
							</DropdownMenuCheckboxItem>
						</DropdownMenuContent>
					</DropdownMenu>
					<div className="relative w-22 max-w-full shrink-0">
						<Search
							aria-hidden="true"
							className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground"
						/>
						<Input
							type="search"
							value={searchQuery}
							onChange={(event) => setSearchQuery(event.target.value)}
							placeholder={t("plaza.ccfDeadlines.searchPlaceholder")}
							aria-label={t("plaza.ccfDeadlines.searchLabel")}
							className="h-7 w-full border-border/40 bg-foreground/5 pl-7 pr-2 shadow-none focus:border-ring focus:ring-2 focus:ring-ring/10 dark:bg-foreground/2 [&::-webkit-search-cancel-button]:grayscale [&::-webkit-search-cancel-button]:opacity-50"
						/>
					</div>
					{categories.length > 0 ? (
						<Select
							value={category ?? CATEGORY_ALL}
							onValueChange={(value) =>
								setCategory(value === CATEGORY_ALL ? null : value)
							}
						>
							<SelectTrigger
								size="sm"
								aria-label={t("plaza.ccfDeadlines.categoryLabel")}
								className={cn(
									"ml-auto h-6 max-w-44 min-w-0 gap-1 rounded-md border-0 bg-foreground/5 py-0 pr-1.5 pl-2 text-caption",
									category === null && "text-muted-foreground",
								)}
							>
								<SelectValue />
							</SelectTrigger>
							<SelectContent align="end" className="max-w-64">
								<SelectItem value={CATEGORY_ALL}>
									{t("plaza.ccfDeadlines.categoryAll")}
								</SelectItem>
								{categories.map((code) => (
									<SelectItem key={code} value={code}>
										{categoryLabel(code)}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					) : null}
				</div>

				<div className="p-1.5">
					{busy && items.length === 0 ? (
						<div className="flex items-center justify-center py-10 text-muted-foreground text-xs">
							<Loader2 className="size-3.5 animate-spin" aria-hidden />
						</div>
					) : visible.length === 0 ? (
						<p className="py-10 text-center text-muted-foreground text-xs">
							{items.length === 0
								? t(
										error
											? "plaza.ccfDeadlines.loadFailed"
											: "plaza.ccfDeadlines.empty",
									)
								: t("plaza.ccfDeadlines.emptyFiltered")}
						</p>
					) : (
						visible.map((item) => (
							<DeadlineRow
								key={item.key}
								item={item}
								starred={starredKeys.includes(item.key)}
								onToggleStar={() => toggleStar(item.key)}
							/>
						))
					)}
				</div>
			</div>
		</div>
	);
}

function DeadlineRow({
	item,
	starred,
	onToggleStar,
}: {
	item: CcfDeadlineItem;
	starred: boolean;
	onToggleStar: () => void;
}) {
	const { t } = useTranslation("sidebar");
	const starLabel = t(
		starred
			? "plaza.ccfDeadlines.unstarConference"
			: "plaza.ccfDeadlines.starConference",
		{ title: item.title },
	);
	const days =
		item.at === null ? null : Math.ceil((item.at - Date.now()) / 86_400_000);
	const urgent = days !== null && days <= 3;
	const countdown =
		days === null
			? null
			: days <= 0
				? t("plaza.ccfDeadlines.today")
				: t("plaza.ccfDeadlines.daysLeft", { days });

	return (
		<div className="group flex items-center gap-2 rounded-md px-2 py-1.5 transition-colors duration-[var(--motion-duration-micro)] hover:bg-muted/60 motion-reduce:transition-none">
			<span
				className={cn(
					"inline-flex size-5 shrink-0 items-center justify-center rounded-md font-semibold text-caption tabular-nums",
					RANK_CLASS[item.rank],
				)}
				title={`CCF ${item.rank}`}
			>
				{item.rank}
			</span>
			<span className="min-w-0 truncate text-sm font-medium">{item.title}</span>
			{item.estimated ? (
				<span
					className="shrink-0 rounded border border-border/60 px-1 text-caption text-muted-foreground/70"
					title={t("plaza.ccfDeadlines.estimatedHint")}
				>
					{t("plaza.ccfDeadlines.estimated")}
				</span>
			) : null}
			{item.year ? (
				<span className="shrink-0 text-caption tabular-nums text-muted-foreground">
					{item.year}
				</span>
			) : null}
			{item.comment ? (
				<span className="hidden min-w-0 truncate text-caption text-muted-foreground/80 md:inline">
					{item.comment}
				</span>
			) : null}
			<span className="ml-auto flex shrink-0 items-center gap-2">
				<span className="font-mono text-caption tabular-nums text-muted-foreground/70">
					{item.deadline.slice(0, 16)}
					{item.timezone ? (
						<span className="ml-1 text-muted-foreground/50">
							{item.timezone}
						</span>
					) : null}
				</span>
				{countdown ? (
					<span
						className={cn(
							"w-14 whitespace-nowrap text-right text-caption tabular-nums",
							urgent
								? "font-semibold text-foreground"
								: "text-muted-foreground",
						)}
					>
						{countdown}
					</span>
				) : null}
				<Button
					type="button"
					variant="ghost"
					size="icon-sm"
					aria-label={starLabel}
					aria-pressed={starred}
					title={starLabel}
					onClick={onToggleStar}
					className={cn(
						"transition-opacity",
						starred
							? "text-foreground"
							: "text-muted-foreground opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100",
					)}
				>
					<Star
						aria-hidden
						className="size-3.5"
						fill={starred ? "currentColor" : "none"}
					/>
				</Button>
				{item.link ? (
					<Tooltip>
						<TooltipTrigger asChild>
							<Button
								type="button"
								variant="ghost"
								size="icon-sm"
								aria-label={t("plaza.ccfDeadlines.openOfficial")}
								onClick={() => openExternalUrl(item.link)}
							>
								<ExternalLink className="size-3.5" aria-hidden />
							</Button>
						</TooltipTrigger>
						<TooltipContent>
							{t("plaza.ccfDeadlines.openOfficial")}
						</TooltipContent>
					</Tooltip>
				) : (
					<span className="size-6" aria-hidden />
				)}
			</span>
		</div>
	);
}

/**
 * Segmented control for the rank filter. Multi-select: tapping a rank toggles
 * it; the leading "all" segment clears the selection. The selected segment uses
 * a foreground-alpha fill so it contrasts with the track in both themes.
 */
function RankFilter({
	selected,
	onToggle,
	onClear,
}: {
	selected: readonly CcfRank[];
	onToggle: (rank: CcfRank) => void;
	onClear: () => void;
}) {
	const { t } = useTranslation("sidebar");
	const allActive = selected.length === 0;
	return (
		<fieldset className="m-0 flex items-center gap-0.5 rounded-lg bg-foreground/5 p-0.5">
			<legend className="sr-only">{t("plaza.ccfDeadlines.filterLabel")}</legend>
			<Segment active={allActive} onClick={onClear}>
				{t("plaza.ccfDeadlines.rankAll")}
			</Segment>
			{RANKS.map((rank) => (
				<Segment
					key={rank}
					active={selected.includes(rank)}
					onClick={() => onToggle(rank)}
				>
					{rank}
				</Segment>
			))}
		</fieldset>
	);
}

function Segment({
	active,
	onClick,
	children,
}: {
	active: boolean;
	onClick: () => void;
	children: ReactNode;
}) {
	return (
		<button
			type="button"
			aria-pressed={active}
			onClick={onClick}
			className={cn(
				SEGMENT_CLASS,
				active
					? "bg-foreground/15 text-foreground"
					: "text-muted-foreground hover:text-foreground",
			)}
		>
			{children}
		</button>
	);
}
