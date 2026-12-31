import {
	ArrowLeft,
	ArrowRight,
	ArrowUpRight,
	Check,
	ChevronLeft,
	ChevronRight,
	Circle,
	CircleAlert,
	CircleCheck,
	Clipboard,
	Clock,
	FileText,
	ListFilter,
	MessageSquarePlus,
	MessageSquareText,
	RotateCcw,
	ScanEye,
	TextSelect,
	Users,
} from "lucide-react";
import {
	memo,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
	deriveSwarmThreads,
	getMemberLatestSnippet,
	SwarmMemberStatusDot,
} from "@/components/agent/swarm/swarm-primitives";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
	Attachment,
	AttachmentAction,
	AttachmentActions,
	AttachmentContent,
	AttachmentDescription,
	AttachmentMedia,
	AttachmentTitle,
	AttachmentTrigger,
} from "@/components/ui/attachment";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	CodeBlock,
	CodeBlockContent,
	CodeBlockFooter,
	CodeBlockHeader,
	CodeBlockLine,
	CodeBlockTitle,
} from "@/components/ui/code-block";
import {
	Empty,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Marker, MarkerContent } from "@/components/ui/marker";
import {
	Message,
	MessageContent,
	MessageFooter,
} from "@/components/ui/message";
import { Progress } from "@/components/ui/progress";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import {
	Trace,
	TraceCollapsible,
	TraceCollapsibleContent,
	TraceCollapsibleTrigger,
	TraceDescription,
	TraceIcon,
	TraceLine,
	TraceTitle,
} from "@/components/ui/trace";
import {
	canRecheck,
	isPaperReview,
	type ReviewDecision,
	type ReviewFinding,
	reviewLedger,
	reviewPostText,
	reviewQueue,
	reviewQuote,
} from "@/lib/agent/paper-review";
import { swarmStore } from "@/lib/agent/swarm-store";
import {
	isSwarmMemberActive,
	isTerminalSwarmStatus,
	parsePostSemanticTag,
	type SwarmMemberStreamState,
	type SwarmSnapshot,
	swarmMemberStreamKey,
} from "@/lib/agent/swarm-types";
import { basenameOf } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";
import { copyTextToClipboard } from "@/lib/platform/clipboard";
import {
	errorMessage,
	notifyAction,
	notifyError,
	notifySuccess,
} from "@/lib/platform/notify";
import { diffCjkInline } from "@/lib/review/cjk-diff";
import { DIFF_TONES } from "@/lib/ui/diff-tokens";
import { joinVaultPath } from "@/lib/vault/path";
import {
	decideReview,
	preparePaperReview,
	recheckReview,
	reviewLedgerText,
	reviewPosition,
	reviewStatus,
} from "@/lib/workspace/agent/paper-review";
import {
	inspectReviewEvidence,
	previewReviewEvidence,
	type ReviewLocation,
	reviewSelection,
	watchReviewLocations,
} from "@/lib/workspace/agent/review-source";

export type SwarmOverviewTabProps = {
	swarm: SwarmSnapshot;
	streams: Record<string, SwarmMemberStreamState>;
	onSelectMember: (memberName: string) => void;
	onViewAllMembers?: () => void;
	className?: string;
};

const reviewPanel =
	"flex min-h-0 min-w-0 flex-1 flex-col text-[13px] leading-relaxed [overflow-wrap:anywhere]";
const scrollArea =
	"agentero-scroll flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain p-3 *:shrink-0";

export const SwarmOverviewTab = memo(function SwarmOverviewTab({
	swarm,
	streams,
	onSelectMember,
	onViewAllMembers,
	className,
}: SwarmOverviewTabProps) {
	const { t } = useTranslation("agent");
	const review = isPaperReview(swarm);
	const ledger = useMemo(() => reviewLedger(swarm), [swarm]);
	const threads = useMemo(() => deriveSwarmThreads(swarm), [swarm]);
	const [busy, setBusy] = useState(false);
	const [locations, setLocations] = useState<
		Record<string, ReviewLocation | null>
	>({});
	const [selected, setSelected] = useState<string | null>(null);
	const [notes, setNotes] = useState<Record<string, string>>({});
	const [revisions, setRevisions] = useState<Record<string, string>>({});
	const [onlyOpen, setOnlyOpen] = useState(false);
	const back = useRef<HTMLButtonElement>(null);
	const list = useRef<HTMLDivElement>(null);
	const lastOpened = useRef<string | null>(null);
	const moveFocus = useRef(false);
	const [pinned, setPinned] = useState<string[]>([]);
	const running = swarm.status === "running";
	const terminal = isTerminalSwarmStatus(swarm.status);
	const items = ledger?.findings ?? [];
	const { remaining, verifiedCount, decidedCount, next } = reviewQueue(
		items,
		locations,
		selected,
	);
	const decided = t("paperReview.decided", {
		done: decidedCount,
		total: items.length,
	});
	const detail = useRef<HTMLDivElement>(null);
	const item = items.find((f) => f.id === selected);
	// A fresh verdict must not pull the current item out from under the author.
	const hasFilter = onlyOpen && remaining.length > 0;
	const shown = hasFilter
		? items.filter((f) => remaining.includes(f) || f === item)
		: items;
	const active = item ? shown.indexOf(item) : -1;
	const openItem = (target?: ReviewFinding) => {
		if (target) {
			lastOpened.current = target.id;
			if (locations[target.id]) {
				try {
					previewReviewEvidence(swarm, target);
				} catch (error) {
					notifyError(t("paperReview.changed"), {
						description: errorMessage(error),
					});
				}
			}
		}
		moveFocus.current = true;
		setSelected(target?.id ?? null);
	};
	useLayoutEffect(() => {
		if (busy || !moveFocus.current) return;
		moveFocus.current = false;
		if (selected) back.current?.focus({ preventScroll: true });
		else {
			const rows = list.current;
			const row =
				rows?.querySelector<HTMLButtonElement>(
					`[data-finding="${lastOpened.current}"]`,
				) ?? rows?.querySelector<HTMLButtonElement>("[data-finding]");
			row?.focus({ preventScroll: true });
			row?.scrollIntoView({ block: "nearest" });
		}
	}, [selected, busy]);
	const passageInput = useRef<HTMLTextAreaElement>(null);
	const editing = !!item && revisions[item.id] !== undefined;
	useLayoutEffect(() => {
		if (editing && !busy) passageInput.current?.focus();
	}, [editing, busy]);
	const status = item?.status;
	// Return to the evidence after deciding, or the verdict after a check.
	useLayoutEffect(() => {
		if (status) detail.current?.scrollTo({ top: 0 });
	}, [status]);
	const workersDone = threads.filter((thread) => thread.done).length;
	const root = swarm.sourcePaths?.[0];
	const vault = swarm.vaultPath;
	const board = () => swarmStore.getState().setSidePaneTab("board");
	const act = async (work: () => Promise<unknown>) => {
		if (busy) return;
		setBusy(true);
		try {
			await work();
		} catch (error) {
			notifyError(t("paperReview.operationError"), {
				description: errorMessage(error),
			});
		} finally {
			setBusy(false);
		}
	};
	useEffect(() => {
		if (!ledger?.findings.length) return;
		return watchReviewLocations(swarm, ledger.findings, setLocations);
	}, [swarm, ledger]);

	const team = (
		<Trace className="gap-1">
			{swarm.members.map((member) => {
				const stream =
					streams[swarmMemberStreamKey(swarm.swarmId, member.name)];
				const snippet = review
					? null
					: getMemberLatestSnippet(member, swarm.posts, stream);
				const active = isSwarmMemberActive(member.status);
				const thread = threads.find((row) => row.memberName === member.name);
				const description =
					member.lastError || snippet || (!review && thread?.description);
				return (
					<Button
						key={member.name}
						variant="ghost"
						className="h-auto w-full min-w-0 flex-col items-start gap-1 px-1.5 py-1.5 font-normal"
						onClick={() => onSelectMember(member.name)}
					>
						<TraceLine
							className="w-full text-xs"
							status={
								member.lastError ? "error" : active ? "running" : undefined
							}
						>
							<TraceIcon>
								{thread?.done ? (
									<CircleCheck className="text-success" />
								) : (
									<SwarmMemberStatusDot status={member.status} />
								)}
							</TraceIcon>
							<TraceTitle className="font-medium text-foreground">
								{member.isCoordinator
									? t("swarm.members.coordinator")
									: member.name}
							</TraceTitle>
							<TraceDescription className="ml-auto max-w-[45%] truncate">
								{review
									? thread?.done
										? t("paperReview.reportReady")
										: t(`swarm.memberStatus.${member.status}`)
									: member.roleName && !member.isCoordinator
										? member.roleName
										: member.agentName}
							</TraceDescription>
						</TraceLine>
						{description && (
							<span className="line-clamp-2 w-full pl-6 text-left text-xs font-normal whitespace-normal text-muted-foreground [overflow-wrap:anywhere]">
								{description}
							</span>
						)}
					</Button>
				);
			})}
		</Trace>
	);

	if (!review)
		return (
			<div className={cn(reviewPanel, scrollArea, className)}>
				<Marker variant="border">
					<MarkerContent className="text-xs">
						{t("swarm.overview.goal")}
					</MarkerContent>
				</Marker>
				<p className="whitespace-pre-wrap">{swarm.goal}</p>
				{swarm.summary && (
					<Message>
						<MessageContent className="whitespace-pre-wrap text-[13px]">
							{swarm.summary}
						</MessageContent>
					</Message>
				)}
				<Marker variant="border">
					<MarkerContent className="text-xs">
						{threads.length
							? t("swarm.overview.tasksDone", {
									done: workersDone,
									total: threads.length,
								})
							: t("swarm.overview.team")}
					</MarkerContent>
					<Button
						variant="ghost"
						size="icon-xs"
						className="ml-auto"
						onClick={onViewAllMembers}
						aria-label={t("swarm.overview.allMembers")}
					>
						<Users />
					</Button>
				</Marker>
				{team}
				{!threads.length && running && (
					<p className="text-xs text-muted-foreground">
						{t("swarm.overview.planning")}
					</p>
				)}
			</div>
		);

	const restart = !running && root && vault && (
		<Button
			size="sm"
			variant="ghost"
			className="text-muted-foreground"
			onClick={() =>
				void preparePaperReview({ path: joinVaultPath(vault, root) })
			}
		>
			<ScanEye />
			{t("paperReview.restart")}
		</Button>
	);
	const fileName = root && basenameOf(root);
	if (!ledger) {
		const latest = swarm.posts
			.slice()
			.reverse()
			.find((p) => p.from === "coordinator" && p.to.includes("user"));
		const reading = threads.length > 0;
		const synthesizing = reading && workersDone === threads.length;
		return (
			<div className={cn(reviewPanel, scrollArea, className)}>
				<Attachment className="w-full flex-nowrap" size="sm">
					<AttachmentMedia>
						<FileText />
					</AttachmentMedia>
					<AttachmentContent>
						<AttachmentTitle title={root}>{fileName}</AttachmentTitle>
						<AttachmentDescription>
							{t("paperReview.simulation")}
						</AttachmentDescription>
					</AttachmentContent>
				</Attachment>
				<Trace className="gap-3 py-1">
					{(["plan", "readers", "synthesis"] as const).map((phase, i) => {
						const step = synthesizing ? 2 : reading ? 1 : 0;
						const activeStep = running && i === step;
						return (
							<TraceLine
								key={phase}
								status={
									activeStep ? "running" : i > step ? "pending" : undefined
								}
								className="w-full"
							>
								<TraceIcon>
									{i < step ? (
										<CircleCheck className="text-success" />
									) : activeStep ? (
										<Spinner />
									) : (
										<Circle />
									)}
								</TraceIcon>
								<TraceTitle
									className={cn(activeStep && "font-medium text-foreground")}
								>
									{t(`paperReview.${phase}`)}
								</TraceTitle>
								{i === 1 && reading && (
									<TraceDescription className="ml-auto text-xs">
										{workersDone} / {threads.length}
									</TraceDescription>
								)}
							</TraceLine>
						);
					})}
				</Trace>
				{running ? (
					<p className="text-xs text-muted-foreground">
						{t("paperReview.keepWorking")}
					</p>
				) : (
					<Alert>
						<CircleAlert />
						<AlertDescription className="text-xs">
							{t("paperReview.missing")}
						</AlertDescription>
						{latest?.content && (
							<p className="col-start-2 line-clamp-4 text-xs">
								{reviewPostText(latest)}
							</p>
						)}
						<MessageFooter className="col-start-2 mt-2 flex-wrap gap-1 px-0">
							{!terminal && (
								<Button
									size="sm"
									disabled={busy}
									onClick={() =>
										void act(() =>
											swarmStore
												.getState()
												.sendMessage(
													swarm.swarmId,
													t("paperReview.retryPrompt"),
												),
										)
									}
								>
									{t("paperReview.retry")}
								</Button>
							)}
							<Button size="sm" variant="outline" onClick={board}>
								{t("paperReview.openBoard")}
							</Button>
						</MessageFooter>
					</Alert>
				)}
				<Marker variant="border">
					<MarkerContent className="text-xs">
						{t("swarm.overview.team")}
					</MarkerContent>
				</Marker>
				{team}
				{restart}
			</div>
		);
	}

	const meta = (finding: ReviewFinding) => {
		const location = locations[finding.id];
		const resolved =
			finding.status === "resolved" && location && !location.stale;
		return (
			<span className="flex w-full min-w-0 flex-wrap items-center gap-1.5 text-xs font-normal text-muted-foreground">
				<span className="font-mono font-medium tabular-nums">{finding.id}</span>
				<Badge
					shape="chip"
					variant={
						finding.severity === "blocking" && !resolved
							? "destructive"
							: "secondary"
					}
					className={cn(
						"text-[11px]",
						finding.severity === "major" &&
							!resolved &&
							DIFF_TONES.modified.badge,
					)}
				>
					{t(`paperReview.${finding.severity}`)}
				</Badge>
				{!item && (
					<span
						className={cn(
							"truncate tabular-nums",
							location === null && "text-warning",
						)}
					>
						{reviewPosition(location)}
					</span>
				)}
				<span
					className={cn(
						"ml-auto inline-flex items-center gap-1 whitespace-nowrap",
						resolved && "text-success",
						(finding.status === "open" ||
							(finding.status === "resolved" &&
								!resolved &&
								location !== undefined)) &&
							"text-warning",
					)}
				>
					{resolved ? (
						<CircleCheck className="size-3.5" />
					) : finding.status === "deferred" ? (
						<Clock className="size-3.5" />
					) : finding.status === "reviewing" && running ? (
						<Spinner className="size-3.5" />
					) : null}
					{reviewStatus(finding, location, running)}
				</span>
			</span>
		);
	};

	if (!item) {
		return (
			<div className={cn(reviewPanel, className)}>
				<div ref={list} className={scrollArea}>
					<Message>
						<MessageContent className="gap-1.5 text-[13px] leading-relaxed">
							<Marker>
								<MarkerContent
									className="flex min-w-0 items-center gap-1.5 text-xs"
									title={root}
								>
									<FileText className="size-3.5 shrink-0" />
									<span className="truncate">{fileName}</span>
								</MarkerContent>
								<Button
									className="ml-auto"
									size="icon-sm"
									variant="ghost"
									title={t("paperReview.copy")}
									aria-label={t("paperReview.copy")}
									onClick={() =>
										void copyTextToClipboard(
											reviewLedgerText(swarm, ledger, locations),
											{
												successMessage: t("copied"),
												errorMessage: t("copyFailed"),
											},
										)
									}
								>
									<Clipboard />
								</Button>
							</Marker>
							<p className="select-text">{ledger.summary}</p>
							<TraceCollapsible>
								<TraceCollapsibleTrigger className="min-h-6 text-xs">
									<CircleCheck className="size-3.5 text-success" />
									{t("paperReview.reports", { count: ledger.reviews.length })}
								</TraceCollapsibleTrigger>
								<TraceCollapsibleContent>
									{ledger.reviews.map((id) => {
										const post = swarm.posts.find((p) => p.id === id);
										if (!post) return null;
										return (
											<TraceCollapsible key={id}>
												<TraceCollapsibleTrigger className="min-h-7 text-xs">
													<span className="font-mono">#{id}</span>
													<span className="truncate text-foreground">
														{post.from}
													</span>
												</TraceCollapsibleTrigger>
												<TraceCollapsibleContent className="ml-0 border-0 pl-0">
													<MessageContent className="select-text text-[13px] whitespace-pre-wrap text-foreground">
														{parsePostSemanticTag(post.content).body}
													</MessageContent>
												</TraceCollapsibleContent>
											</TraceCollapsible>
										);
									})}
									<Button size="xs" variant="ghost" onClick={board}>
										{t("paperReview.openBoard")} <ArrowUpRight />
									</Button>
								</TraceCollapsibleContent>
							</TraceCollapsible>
						</MessageContent>
					</Message>
					{items.length ? (
						<>
							<div className="space-y-1.5">
								<Marker className="min-h-7">
									<MarkerContent
										className="text-xs font-medium text-foreground"
										aria-live="polite"
									>
										{decided}
										{verifiedCount > 0 && (
											<span className="ml-2 text-success">
												{t("paperReview.verifiedCount", {
													count: verifiedCount,
												})}
											</span>
										)}
									</MarkerContent>
									{remaining.length > 0 && remaining.length < items.length && (
										<Button
											variant={hasFilter ? "secondary" : "ghost"}
											size="xs"
											className="ml-auto"
											aria-pressed={hasFilter}
											onClick={() => setOnlyOpen(!hasFilter)}
										>
											<ListFilter />
											{t(
												hasFilter
													? "paperReview.showAll"
													: "paperReview.onlyOpen",
												{ count: remaining.length },
											)}
										</Button>
									)}
								</Marker>
								<Progress
									value={(100 * decidedCount) / items.length}
									aria-label={t("paperReview.decision")}
									aria-valuetext={decided}
									className="bg-border/70 [&_[data-slot=progress-indicator]]:motion-reduce:transition-none"
								/>
							</div>
							<div className="-mx-1 flex flex-col gap-1">
								{shown.map((finding) => (
									<Button
										key={finding.id}
										data-finding={finding.id}
										variant="ghost"
										title={finding.issue}
										onClick={() => openItem(finding)}
										className="h-auto w-full min-w-0 flex-col items-start gap-1.5 px-2 py-2.5 text-left whitespace-normal hover:bg-background focus-visible:bg-background"
									>
										{meta(finding)}
										<span className="flex w-full min-w-0 items-center gap-1.5">
											<span className="line-clamp-2 flex-1 text-[13px] leading-relaxed">
												{finding.issue}
											</span>
											<ChevronRight className="size-3.5 text-muted-foreground" />
										</span>
									</Button>
								))}
							</div>
						</>
					) : (
						<Empty className="flex-none">
							<EmptyHeader>
								<EmptyMedia variant="icon">
									<CircleCheck />
								</EmptyMedia>
								<EmptyTitle>{t("paperReview.empty")}</EmptyTitle>
							</EmptyHeader>
						</Empty>
					)}
					{ledger.filtered.length > 0 && (
						<TraceCollapsible className="border-t pt-2">
							<TraceCollapsibleTrigger className="min-h-7 text-xs">
								{t("paperReview.filtered", { count: ledger.filtered.length })}
							</TraceCollapsibleTrigger>
							<TraceCollapsibleContent className="space-y-2 text-xs">
								{ledger.filtered.map((row) => (
									<p key={row.reason + row.detail}>
										<strong className="font-medium text-foreground">
											{t(`paperReview.${row.reason}`)}
										</strong>{" "}
										· {row.detail}
									</p>
								))}
							</TraceCollapsibleContent>
						</TraceCollapsible>
					)}
				</div>
				<MessageFooter className="shrink-0 flex-wrap justify-between gap-1 border-t bg-background/60 p-3 px-3!">
					{restart}
					{next && (
						<Button
							size="sm"
							className="ml-auto"
							onClick={() => openItem(next)}
						>
							{t("paperReview.continue", { id: next.id })}
							<ArrowRight />
						</Button>
					)}
				</MessageFooter>
			</div>
		);
	}

	const loc = locations[item.id];
	const path =
		swarm.sourcePaths?.[
			item.source.startsWith("P") ? 0 : Number(item.source.slice(1)) - 1
		];
	const stale = loc === null || loc?.stale;
	const editable = !!loc?.editable && !item.applied && !item.passage;
	const canCheck = canRecheck(item) && swarm.status === "waiting";
	const needsRetry = item.status === "reviewing" && canCheck;
	const proposal = editable ? item.replacement : undefined;
	const canApply = canCheck && item.status === "accepted" && !!proposal;
	const pdf = item.source.startsWith("P");
	const current = reviewQuote(item);
	const revision = canCheck ? revisions[item.id] : undefined;
	const preview = revision && revision.length <= 2400 ? revision.trim() : "";
	const after =
		revision !== undefined ? preview || current : proposal || current;
	const diff = after !== item.quote ? diffCjkInline(item.quote, after) : null;
	const relink = stale && canCheck;
	const manualOnly =
		!pdf &&
		loc &&
		item.edit === "prose" &&
		item.replacement &&
		!proposal &&
		!item.applied &&
		!item.passage;
	const note = notes[item.id] ?? item.note;
	const clearRevision = () =>
		setRevisions(({ [item.id]: _, ...other }) => other);
	const decide = (decision: ReviewDecision) =>
		void act(async () => {
			await decideReview(swarm, item, decision, note?.trim());
			moveFocus.current = true;
			clearRevision();
			if (decision === "deferred" || decision === "declined") {
				openItem(next);
				notifyAction(`${item.id} · ${t(`paperReview.${decision}`)}`, {
					id: `review-decision-${swarm.swarmId}`,
					actionLabel: t("paperReview.reconsider"),
					duration: 5000,
					onAction: () =>
						void act(async () => {
							await decideReview(
								swarm,
								{ ...item, status: decision },
								"pending",
								note,
							);
							openItem(item);
						}),
				});
			}
		});
	return (
		<section
			aria-label={t("paperReview.ledger")}
			className={cn(reviewPanel, className)}
			onKeyDown={(event) => {
				if (
					event.defaultPrevented ||
					event.nativeEvent.isComposing ||
					event.altKey ||
					event.metaKey ||
					event.ctrlKey ||
					event.shiftKey ||
					busy ||
					(event.target instanceof Element &&
						event.target.closest("input,textarea,[contenteditable=true]"))
				)
					return;
				if (event.key === "Escape") openItem();
				else if (event.key === "ArrowLeft" && active > 0)
					openItem(shown[active - 1]);
				else if (event.key === "ArrowRight" && active < shown.length - 1)
					openItem(shown[active + 1]);
				else return;
				event.preventDefault();
				event.stopPropagation();
			}}
		>
			<Marker className="shrink-0 gap-1 border-b px-2 py-1.5">
				<Button
					ref={back}
					size="sm"
					variant="ghost"
					disabled={busy}
					aria-keyshortcuts="Escape"
					title={`${t("paperReview.back")} (Esc)`}
					onClick={() => openItem()}
				>
					<ArrowLeft />
					{t("paperReview.back")}
				</Button>
				<span className="ml-auto mr-1 text-xs tabular-nums" aria-live="polite">
					{active + 1} / {shown.length}
				</span>
				<Button
					size="icon-sm"
					variant="ghost"
					disabled={busy || active <= 0}
					aria-label={t("paperReview.prev")}
					aria-keyshortcuts="ArrowLeft"
					title={`${t("paperReview.prev")} (←)`}
					onClick={() => openItem(shown[active - 1])}
				>
					<ChevronLeft />
				</Button>
				<Button
					size="icon-sm"
					variant="ghost"
					disabled={busy || active >= shown.length - 1}
					aria-label={t("paperReview.next")}
					aria-keyshortcuts="ArrowRight"
					title={`${t("paperReview.next")} (→)`}
					onClick={() => openItem(shown[active + 1])}
				>
					<ChevronRight />
				</Button>
			</Marker>

			<div ref={detail} key={item.id} className={cn(scrollArea, "select-text")}>
				<div className="space-y-1.5">
					{meta(item)}
					<h3
						className="text-sm leading-relaxed font-semibold"
						aria-live="polite"
					>
						{item.issue}
					</h3>
				</div>
				{preview ? null : stale ? (
					<Alert role="status">
						{relink ? <TextSelect /> : <CircleAlert className="text-warning" />}
						<AlertDescription className="text-xs">
							{t(
								relink
									? pdf
										? "paperReview.pdfOnly"
										: "paperReview.selectRevision"
									: loc
										? "paperReview.stale"
										: "paperReview.unsupported",
							)}
						</AlertDescription>
					</Alert>
				) : (
					loc &&
					item.reason && (
						<Alert role="status" className="border-0 bg-background/80">
							{item.status === "resolved" ? (
								<CircleCheck className="text-success" />
							) : (
								<CircleAlert className="text-warning" />
							)}
							<AlertTitle>{reviewStatus(item, loc, running)}</AlertTitle>
							<AlertDescription className="text-[13px] leading-relaxed text-foreground">
								{item.reason}
							</AlertDescription>
						</Alert>
					)
				)}
				<div className="flex flex-col gap-1.5">
					<Attachment
						size="xs"
						className="w-full flex-nowrap"
						state={relink ? "idle" : loc === null ? "error" : "done"}
					>
						<AttachmentMedia>
							{loc === undefined ? <Spinner /> : <FileText />}
						</AttachmentMedia>
						<AttachmentContent>
							<AttachmentTitle title={path}>
								{path ? basenameOf(path) : item.source}
							</AttachmentTitle>
							<AttachmentDescription>
								{reviewPosition(loc)}
							</AttachmentDescription>
						</AttachmentContent>
						<AttachmentTrigger
							disabled={busy || !loc}
							aria-label={t("paperReview.locate")}
							title={t("paperReview.locate")}
							onClick={() => void act(() => inspectReviewEvidence(swarm, item))}
						/>
						<AttachmentActions className="pointer-events-none gap-1 pr-1">
							{loc && !loc.page && (
								<AttachmentAction
									className="pointer-events-auto"
									title={t("paperReview.pin")}
									aria-label={t("paperReview.pin")}
									disabled={busy || pinned.includes(item.id)}
									onClick={() =>
										void act(async () => {
											await inspectReviewEvidence(swarm, item, true);
											setPinned((ids) => [...ids, item.id]);
											notifySuccess(t("paperReview.pinned"));
										})
									}
								>
									{pinned.includes(item.id) ? <Check /> : <MessageSquarePlus />}
								</AttachmentAction>
							)}
							{loc && (
								<ArrowUpRight className="size-3.5 text-muted-foreground" />
							)}
						</AttachmentActions>
					</Attachment>
					<CodeBlock size="sm" className="bg-background/50">
						{diff && (
							<CodeBlockHeader>
								<CodeBlockTitle>
									{t(
										preview
											? "paperReview.previewChange"
											: proposal && revision === undefined
												? "paperReview.beforeAfter"
												: "paperReview.current",
									)}
								</CodeBlockTitle>
							</CodeBlockHeader>
						)}
						<CodeBlockContent wrap className="text-[13px] leading-relaxed">
							{diff ? (
								(["delete", "insert"] as const).map((kind) => {
									let offset = 0;
									return (
										<CodeBlockLine
											key={kind}
											variant={kind === "delete" ? "removed" : "added"}
											className={cn(
												"py-1.5 font-sans after:top-1.5 after:left-1 group-data-[size=sm]/code-block:pl-5",
												DIFF_TONES[kind].block,
											)}
										>
											{diff
												.filter((s) => s.kind === "equal" || s.kind === kind)
												.map((seg) => {
													offset += seg.text.length;
													return (
														<span
															key={offset}
															className={
																seg.kind === kind
																	? DIFF_TONES[kind].inline
																	: undefined
															}
														>
															{seg.text}
														</span>
													);
												})}
										</CodeBlockLine>
									);
								})
							) : (
								<CodeBlockLine className="font-sans">{after}</CodeBlockLine>
							)}
						</CodeBlockContent>
						{manualOnly &&
							!editing &&
							(item.status === "pending" || item.status === "accepted") && (
								<CodeBlockFooter className="text-xs text-muted-foreground">
									{t("paperReview.protectedText")}
								</CodeBlockFooter>
							)}
						{canApply && revision === undefined && (
							<CodeBlockFooter className="flex-wrap justify-end">
								<span className="mr-auto flex-1 text-xs text-muted-foreground">
									{t("paperReview.applyHint")}
								</span>
								<Button
									size="sm"
									disabled={busy}
									onClick={() => decide("applied")}
								>
									<Check />
									{t("paperReview.apply")}
								</Button>
							</CodeBlockFooter>
						)}
					</CodeBlock>
				</div>
				<Message>
					<MessageContent className="gap-3 text-[13px] leading-relaxed">
						{(
							[
								[t("paperReview.impact"), item.impact],
								[t("paperReview.action"), item.action],
								[t("paperReview.check"), item.check],
							] as const
						).map(([label, body]) => (
							<div key={label}>
								<h4 className="mb-0.5 text-xs font-medium text-muted-foreground">
									{label}
								</h4>
								<p>{body}</p>
							</div>
						))}
						{item.note && item.status !== "pending" && (
							<p className="border-l-2 pl-2 text-muted-foreground">
								<MessageSquareText className="mr-1 inline size-3.5" />
								{item.note}
							</p>
						)}
					</MessageContent>
				</Message>
			</div>

			<div className="agentero-scroll max-h-[60%] shrink-0 space-y-2 overflow-y-auto overscroll-contain border-t bg-background/80 p-3 text-xs">
				{item.status === "pending" ? (
					<>
						<Input
							name="note"
							value={note ?? ""}
							maxLength={500}
							disabled={busy}
							className="h-8 min-w-0 text-xs"
							onChange={(event) =>
								setNotes({ ...notes, [item.id]: event.currentTarget.value })
							}
							aria-label={t("paperReview.response")}
							placeholder={t("paperReview.response")}
						/>
						<MessageFooter className="flex-wrap gap-1.5 px-0">
							<Button
								variant="ghost"
								size="sm"
								disabled={busy}
								onClick={() => decide("declined")}
							>
								{t("paperReview.decline")}
							</Button>
							<Button
								variant="outline"
								size="sm"
								disabled={busy}
								onClick={() => decide("deferred")}
							>
								{t("paperReview.defer")}
							</Button>
							<Button
								size="sm"
								className="ml-auto"
								disabled={busy}
								onClick={() => decide("accepted")}
							>
								<Check />
								{t("paperReview.accepted")}
							</Button>
						</MessageFooter>
						<p className="text-muted-foreground">
							{t("paperReview.localDecision")}
						</p>
					</>
				) : revision !== undefined ? (
					<form
						className="flex flex-col gap-2"
						onSubmit={(event) => {
							event.preventDefault();
							void act(async () => {
								await recheckReview(swarm, item, revision);
								moveFocus.current = true;
								clearRevision();
							});
						}}
					>
						<Textarea
							ref={passageInput}
							name="passage"
							value={revision}
							required
							minLength={6}
							maxLength={2400}
							onChange={(event) =>
								setRevisions({
									...revisions,
									[item.id]: event.currentTarget.value,
								})
							}
							className="h-24 field-sizing-fixed resize-none text-xs"
							aria-label={t(
								pdf ? "paperReview.pastePassage" : "paperReview.relink",
							)}
							placeholder={t(
								pdf ? "paperReview.pagePassage" : "paperReview.passage",
							)}
						/>
						<p className="text-xs text-muted-foreground">
							{t(
								revision.length > 2400
									? "paperReview.tooLong"
									: "paperReview.passageHint",
							)}
						</p>
						<MessageFooter className="flex-wrap justify-end gap-2 px-0">
							<Button
								size="sm"
								type="button"
								variant="ghost"
								disabled={busy}
								onClick={clearRevision}
							>
								{t("paperReview.cancel")}
							</Button>
							<Button
								size="sm"
								type="submit"
								disabled={busy || preview.length < 6}
							>
								{t("paperReview.sendPassage")}
							</Button>
						</MessageFooter>
					</form>
				) : (
					<>
						{needsRetry ? (
							<p role="status" className="text-warning">
								{t("paperReview.noResult")}
							</p>
						) : terminal ? (
							<p className="text-muted-foreground">{t("paperReview.ended")}</p>
						) : !proposal &&
							!relink &&
							(item.status === "accepted" || item.status === "open") ? (
							<p className="text-muted-foreground">
								{t(pdf ? "paperReview.pdfOnly" : "paperReview.manual")}
							</p>
						) : null}
						{canCheck && (
							<MessageFooter className="flex-wrap gap-1.5 px-0">
								{loc && !canApply && (
									<Button
										size="sm"
										variant={
											item.status === "applied" || needsRetry
												? "default"
												: "outline"
										}
										disabled={busy}
										title={t("paperReview.sendHint")}
										onClick={() =>
											void act(async () => {
												await recheckReview(swarm, item);
												moveFocus.current = true;
											})
										}
									>
										{t(
											needsRetry ? "paperReview.rerun" : "paperReview.recheck",
										)}
									</Button>
								)}
								<Button
									size="sm"
									variant={
										!loc ||
										(!editable &&
											(item.status === "accepted" || item.status === "open"))
											? "default"
											: "ghost"
									}
									disabled={busy}
									onClick={() =>
										void act(async () =>
											setRevisions({
												...revisions,
												[item.id]: reviewSelection(swarm, item),
											}),
										)
									}
								>
									<TextSelect />
									{t(pdf ? "paperReview.pastePassage" : "paperReview.relink")}
								</Button>
							</MessageFooter>
						)}
						{running && item.status === "reviewing" && (
							<TraceLine role="status" status="running">
								<Spinner />
								<TraceTitle>{t("paperReview.reviewing")}</TraceTitle>
							</TraceLine>
						)}
						<MessageFooter className="flex-wrap justify-between gap-1 px-0">
							<Button
								variant="ghost"
								size="sm"
								disabled={busy || running}
								onClick={() => decide("pending")}
							>
								<RotateCcw />
								{t("paperReview.reconsider")}
							</Button>
							{next && (
								<Button
									variant={
										item.status === "resolved" && !stale ? "default" : "ghost"
									}
									size="sm"
									disabled={busy}
									onClick={() => openItem(next)}
								>
									{t("paperReview.continue", { id: next.id })}
									<ArrowRight />
								</Button>
							)}
						</MessageFooter>
					</>
				)}
			</div>
		</section>
	);
});
