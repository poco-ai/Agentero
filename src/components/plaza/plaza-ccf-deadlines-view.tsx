/**
 * Native 广场 panel: upcoming CCF conference deadlines.
 *
 * A flat "what's due next" list sourced entirely from the upstream
 * ccf-deadlines dataset (see `lib/plaza/ccf-deadlines.ts`). Each row keeps only
 * the CCF rank, the submission deadline and the official site link.
 */
import {
	ExternalLink,
	LoaderCircle,
	Search,
	Settings2,
	Star,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { EmptyState } from "@/components/shared/empty-state";
import { SegmentedControl } from "@/components/shared/segmented-control";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
	InputGroup,
	InputGroupAddon,
	InputGroupInput,
} from "@/components/ui/input-group";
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
import { notifyError } from "@/lib/platform/notify";
import {
	type CcfCategory,
	type CcfDeadlineItem,
	type CcfRank,
	ccfCategoriesOf,
	loadCcfDeadlines,
} from "@/lib/plaza/ccf-deadlines";
import { openWebLink } from "@/lib/workspace/open-web-link";

const RANKS: readonly CcfRank[] = ["A", "B", "C", "N"];
type RankFilterValue = "all" | CcfRank;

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
 * Subtle semantic-tinted rank badges matching the quiet neutral grammar:
 * A carries a soft destructive tint, B a soft brand tint, C/N stay neutral.
 */
const RANK_CLASS: Record<CcfRank, string> = {
	A: "border-destructive-border bg-destructive-surface text-destructive-ink",
	B: "border-brand-border bg-brand-surface text-brand-ink",
	C: "border-(--hairline) bg-muted/70 text-muted-foreground",
	N: "border-transparent text-muted-foreground/70",
};

export function PlazaCcfDeadlinesView({ className }: { className?: string }) {
	const { t } = useTranslation("sidebar");
	const [items, setItems] = useState<CcfDeadlineItem[]>([]);
	const [busy, setBusy] = useState(true);
	const [error, setError] = useState(false);
	const [rankFilter, setRankFilter] = useState<RankFilterValue>("all");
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
		setRankFilter("all");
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
			(rankFilter === "all" || item.rank === rankFilter) &&
			(category === null || item.sub === category) &&
			(!starredOnly || starredKeys.includes(item.key)) &&
			item.title.toLowerCase().includes(normalizedQuery),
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
					className="sticky top-0 z-(--z-sticky) flex flex-wrap items-center gap-x-2 gap-y-1.5 bg-(--surface-header) px-2.5 py-2 shadow-scroll-edge backdrop-blur-xl backdrop-saturate-150 after:pointer-events-none after:absolute after:inset-x-0 after:top-full after:h-4 after:bg-gradient-to-b after:from-background/80 after:to-transparent after:content-['']"
				>
					<SegmentedControl<RankFilterValue>
						size="xs"
						ariaLabel={t("plaza.ccfDeadlines.filterLabel")}
						value={rankFilter}
						onChange={setRankFilter}
						options={[
							{ value: "all", label: t("plaza.ccfDeadlines.rankAll") },
							...RANKS.map((rank) => ({ value: rank, label: rank })),
						]}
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
							"rounded-lg border",
							starredOnly
								? "border-foreground/15 bg-foreground/[0.075] text-foreground"
								: "border-(--hairline) bg-card text-muted-foreground shadow-xs hover:border-border hover:text-foreground",
						)}
					>
						<Star aria-hidden fill={starredOnly ? "currentColor" : "none"} />
					</Button>
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button
								type="button"
								variant="ghost"
								size="icon-sm"
								className="text-muted-foreground"
								aria-label={t("plaza.ccfDeadlines.displayOptions")}
								title={t("plaza.ccfDeadlines.displayOptions")}
							>
								<Settings2 aria-hidden />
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
					<InputGroup className="h-7 w-28 max-w-full shrink-0 border-(--hairline) bg-card shadow-xs">
						<InputGroupAddon>
							<Search
								aria-hidden="true"
								className="size-3.5 text-muted-foreground"
							/>
						</InputGroupAddon>
						<InputGroupInput
							type="search"
							value={searchQuery}
							onChange={(event) => setSearchQuery(event.target.value)}
							placeholder={t("plaza.ccfDeadlines.searchPlaceholder")}
							aria-label={t("plaza.ccfDeadlines.searchLabel")}
							className="h-full pr-2 text-xs [&::-webkit-search-cancel-button]:grayscale [&::-webkit-search-cancel-button]:opacity-50"
						/>
					</InputGroup>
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
									"ml-auto h-7 max-w-44 min-w-0 gap-1 rounded-lg border border-(--hairline) bg-card py-0 pr-1.5 pl-2 text-caption shadow-xs hover:border-border",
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
						<EmptyState
							compact
							className="py-10"
							icon={<LoaderCircle className="animate-spin" aria-hidden />}
						/>
					) : visible.length === 0 ? (
						<EmptyState
							compact
							className="py-10"
							description={
								items.length === 0
									? t(
											error
												? "plaza.ccfDeadlines.loadFailed"
												: "plaza.ccfDeadlines.empty",
										)
									: t("plaza.ccfDeadlines.emptyFiltered")
							}
						/>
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
		<div className="group flex items-center gap-2 border-(--hairline) border-b px-2 py-1.5 transition-colors duration-(--motion-duration-micro) last:border-b-0 hover:bg-muted/50 motion-reduce:transition-none">
			<span
				className={cn(
					"inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-md border px-1 font-mono font-semibold text-caption tabular-nums",
					RANK_CLASS[item.rank],
				)}
				title={`CCF ${item.rank}`}
			>
				{item.rank}
			</span>
			<span className="min-w-0 truncate text-sm font-medium">{item.title}</span>
			{item.estimated ? (
				<span
					className="shrink-0 rounded border border-(--hairline) px-1 text-caption text-muted-foreground/75"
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
								onClick={(event) => openWebLink(item.link, event)}
							>
								<ExternalLink className="size-3.5" aria-hidden />
							</Button>
						</TooltipTrigger>
						<TooltipContent>
							{t("plaza.ccfDeadlines.openOfficial")}
						</TooltipContent>
					</Tooltip>
				) : (
					<span className="size-7 shrink-0" aria-hidden />
				)}
			</span>
		</div>
	);
}
