import {
	ArrowUpRight,
	Check,
	CircleAlert,
	CircleCheck,
	Clipboard,
	FileText,
	MessageSquarePlus,
	RotateCcw,
	TextSelect,
	Users,
} from "lucide-react";
import { memo, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	deriveSwarmThreads,
	getMemberLatestSnippet,
	SwarmMemberStatusDot,
} from "@/components/agent/swarm/swarm-primitives";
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
	CodeBlockHeader,
	CodeBlockLine,
	CodeBlockTitle,
} from "@/components/ui/code-block";
import { Input } from "@/components/ui/input";
import { Marker, MarkerContent } from "@/components/ui/marker";
import {
	Message,
	MessageContent,
	MessageFooter,
} from "@/components/ui/message";
import {
	Questionnaire,
	QuestionnaireActions,
	QuestionnaireChoice,
	QuestionnaireChoices,
	QuestionnaireItem,
	QuestionnaireSubmit,
	QuestionnaireTitle,
} from "@/components/ui/questionnaire";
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
	reviewLedger,
	reviewPostText,
	reviewQuote,
} from "@/lib/agent/paper-review";
import { swarmStore } from "@/lib/agent/swarm-store";
import {
	isSwarmMemberActive,
	isTerminalSwarmStatus,
	type SwarmMemberStreamState,
	type SwarmSnapshot,
	swarmMemberStreamKey,
} from "@/lib/agent/swarm-types";
import { basenameOf } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";
import { copyTextToClipboard } from "@/lib/platform/clipboard";
import {
	errorMessage,
	notifyError,
	notifySuccess,
} from "@/lib/platform/notify";
import { joinVaultPath } from "@/lib/vault/path";
import {
	decideReview,
	preparePaperReview,
	recheckReview,
	reviewLedgerText,
} from "@/lib/workspace/agent/paper-review";
import {
	inspectReviewEvidence,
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

const choices = ["accepted", "deferred", "declined"] as const;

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
	const [revision, setRevision] = useState<{ id: string; text: string } | null>(
		null,
	);
	const [pinned, setPinned] = useState<string[]>([]);
	const running = swarm.status === "running";
	const terminal = isTerminalSwarmStatus(swarm.status);
	const pending =
		ledger?.findings.filter((item) => item.status === "pending") ?? [];
	const workersDone = threads.filter((thread) => thread.done).length;
	const latest = swarm.posts
		.slice()
		.reverse()
		.find((p) => p.from === "coordinator" && p.to.includes("user"));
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
				const snippet = getMemberLatestSnippet(member, swarm.posts, stream);
				const active = isSwarmMemberActive(member.status);
				const thread = threads.find((row) => row.memberName === member.name);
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
								{member.roleName && !member.isCoordinator
									? member.roleName
									: member.agentName}
							</TraceDescription>
						</TraceLine>
						{(member.lastError || snippet || thread?.description) && (
							<span className="line-clamp-2 w-full pl-6 text-left text-xs font-normal whitespace-normal text-muted-foreground [overflow-wrap:anywhere]">
								{member.lastError || snippet || thread?.description}
							</span>
						)}
					</Button>
				);
			})}
		</Trace>
	);

	return (
		<div
			className={cn(
				"agentero-scroll flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-auto px-3 py-3 text-[13px] leading-relaxed [overflow-wrap:anywhere] *:shrink-0",
				className,
			)}
		>
			{!review ? (
				<>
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
				</>
			) : (
				<>
					<Marker className="gap-1.5">
						<Badge variant="secondary" className="text-[11px]">
							{t("paperReview.simulation")}
						</Badge>
						<MarkerContent className="truncate text-xs" title={root}>
							{root && basenameOf(root)}
						</MarkerContent>
						{ledger && (
							<Button
								className="ml-auto"
								size="icon-xs"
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
						)}
					</Marker>
					{!ledger ? (
						<>
							<Trace>
								<TraceLine status={running ? "running" : undefined}>
									<TraceTitle>
										{threads.length === 0 && running
											? t("swarm.overview.planning")
											: threads.length && workersDone === threads.length
												? t("paperReview.synthesis")
												: t("paperReview.readers")}
									</TraceTitle>
									{!!threads.length && (
										<TraceDescription>
											{workersDone}/{threads.length}
										</TraceDescription>
									)}
								</TraceLine>
								{team}
							</Trace>
							{!running && (
								<Message>
									<MessageContent className="text-[13px]">
										<p>{t("paperReview.missing")}</p>
										{latest?.content && (
											<p className="line-clamp-4 text-xs text-muted-foreground">
												{reviewPostText(latest)}
											</p>
										)}
										<MessageFooter className="flex flex-wrap gap-1">
											<Button variant="outline" size="xs" onClick={board}>
												{t("paperReview.openBoard")}
											</Button>
											{!terminal && (
												<Button
													disabled={busy}
													size="xs"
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
										</MessageFooter>
									</MessageContent>
								</Message>
							)}
						</>
					) : (
						<>
							<Trace>
								<TraceCollapsible>
									<TraceCollapsibleTrigger>
										<TraceLine className="text-xs">
											<TraceIcon>
												<CircleCheck className="text-success" />
											</TraceIcon>
											<TraceTitle>
												{t("paperReview.readers")} ·{" "}
												{ledger.reviews.map((id) => `#${id}`).join(" · ")}
											</TraceTitle>
										</TraceLine>
									</TraceCollapsibleTrigger>
									<TraceCollapsibleContent>
										{team}
										<Button size="xs" variant="ghost" onClick={board}>
											{t("paperReview.openBoard")}
										</Button>
									</TraceCollapsibleContent>
								</TraceCollapsible>
								<TraceCollapsible>
									<TraceCollapsibleTrigger className="w-full justify-between">
										<span className="line-clamp-3 text-[13px] leading-relaxed text-foreground group-aria-expanded/trace-collapsible-trigger:line-clamp-none">
											{ledger.summary}
										</span>
									</TraceCollapsibleTrigger>
								</TraceCollapsible>
							</Trace>
							<Marker variant="border">
								<MarkerContent
									className="text-xs font-medium text-foreground"
									aria-live="polite"
								>
									{pending.length
										? t("paperReview.awaiting", { count: pending.length })
										: t("paperReview.reviewed", {
												done: ledger.findings.filter(
													(f) =>
														f.status === "resolved" &&
														locations[f.id] &&
														!locations[f.id]?.stale,
												).length,
												total: ledger.findings.length,
											})}
								</MarkerContent>
								{running && (
									<TraceLine className="ml-auto text-xs" status="running">
										<TraceTitle>{t("paperReview.reviewing")}</TraceTitle>
									</TraceLine>
								)}
							</Marker>
							{!ledger.findings.length && <p>{t("paperReview.empty")}</p>}
							{ledger.findings.map((item) => {
								const loc = locations[item.id];
								const path =
									swarm.sourcePaths?.[
										item.source.startsWith("P")
											? 0
											: Number(item.source.slice(1)) - 1
									];
								const stale = loc === null || loc?.stale;
								const expanded = selected === item.id;
								const canEdit = loc?.editable;
								const diff = canEdit || reviewQuote(item) !== item.quote;
								const canCheck = canRecheck(item) && swarm.status === "waiting";
								const needsRetry = item.status === "reviewing" && canCheck;
								const status = stale
									? t(
											item.status === "resolved"
												? "paperReview.outdated"
												: "paperReview.unknown",
										)
									: needsRetry
										? t("paperReview.checkFailed")
										: t(`paperReview.${item.status}`);
								return (
									<TraceCollapsible
										key={item.id}
										open={expanded}
										onOpenChange={(value) =>
											setSelected(value ? item.id : null)
										}
										className="gap-2 border-b pb-3 last:border-none"
									>
										<TraceCollapsibleTrigger className="w-full items-start justify-between text-left">
											<span className="flex min-w-0 flex-1 flex-col gap-1.5">
												<span className="flex w-full items-center gap-2 text-[11px]">
													<span className="font-mono font-semibold">
														{item.id}
													</span>
													<span
														className={
															item.severity === "blocking"
																? "text-destructive"
																: "text-muted-foreground"
														}
													>
														{t(`paperReview.${item.severity}`)}
													</span>
													<span
														className={cn(
															"ml-auto",
															item.status === "resolved" &&
																!stale &&
																"text-success",
														)}
													>
														{status}
													</span>
												</span>
												<span
													className={cn(
														"text-[13px] leading-relaxed font-medium text-foreground",
														!expanded && "line-clamp-2",
													)}
												>
													{item.issue}
												</span>
											</span>
										</TraceCollapsibleTrigger>
										<TraceCollapsibleContent className="ml-0 flex min-w-0 flex-col gap-2 border-l-0 px-0 text-[13px] leading-relaxed">
											<Attachment
												size="sm"
												className="w-full flex-nowrap"
												state={loc === null ? "error" : "done"}
											>
												<AttachmentMedia>
													<FileText />
												</AttachmentMedia>
												<AttachmentContent>
													<AttachmentTitle title={path}>
														{path ? basenameOf(path) : item.source}
													</AttachmentTitle>
													<AttachmentDescription>
														{loc
															? loc.page
																? t("paperReview.page", { page: loc.page })
																: t("paperReview.line", { line: loc.line })
															: t("paperReview.unknown")}
													</AttachmentDescription>
												</AttachmentContent>
												<AttachmentTrigger
													disabled={!loc}
													aria-label={t("paperReview.locate")}
													title={t("paperReview.locate")}
													onClick={() =>
														void act(() => inspectReviewEvidence(swarm, item))
													}
												/>
												<AttachmentActions className="pointer-events-none">
													{loc && !loc.page && (
														<AttachmentAction
															className="pointer-events-auto"
															title={t("paperReview.pin")}
															aria-label={t("paperReview.pin")}
															disabled={busy || pinned.includes(item.id)}
															onClick={() =>
																void act(async () => {
																	await inspectReviewEvidence(
																		swarm,
																		item,
																		true,
																	);
																	setPinned((ids) => [...ids, item.id]);
																	notifySuccess(t("paperReview.pinned"));
																})
															}
														>
															{pinned.includes(item.id) ? (
																<Check />
															) : (
																<MessageSquarePlus />
															)}
														</AttachmentAction>
													)}
													<ArrowUpRight className="size-3.5 text-muted-foreground" />
												</AttachmentActions>
											</Attachment>
											{stale && (
												<p className="flex gap-1.5 text-xs text-warning">
													<CircleAlert className="size-4 shrink-0" />
													{loc
														? t("paperReview.stale")
														: t("paperReview.unsupported")}
												</p>
											)}
											<CodeBlock size="sm" className="text-foreground">
												{diff && (
													<CodeBlockHeader>
														<CodeBlockTitle>
															{t(
																canEdit
																	? "paperReview.beforeAfter"
																	: "paperReview.current",
															)}
														</CodeBlockTitle>
													</CodeBlockHeader>
												)}
												<CodeBlockContent wrap className="text-xs">
													{diff ? (
														<>
															<CodeBlockLine variant="removed">
																{item.quote}
															</CodeBlockLine>
															<CodeBlockLine
																variant="added"
																className="text-success"
															>
																{canEdit ? item.replacement : reviewQuote(item)}
															</CodeBlockLine>
														</>
													) : (
														reviewQuote(item)
													)}
												</CodeBlockContent>
											</CodeBlock>
											<p className="text-foreground">{item.impact}</p>
											<p>
												<strong className="mr-1.5 font-medium">
													{t("paperReview.action")}
												</strong>
												{item.action}
											</p>
											<p className="text-muted-foreground">
												<strong className="mr-1.5 font-medium">
													{t("paperReview.check")}
												</strong>
												{item.check}
											</p>
											{item.reason && (
												<p className="border-l-2 pl-2">{item.reason}</p>
											)}
											{needsRetry && (
												<p role="status" className="text-xs text-warning">
													{t("paperReview.noResult")}
												</p>
											)}
											{item.note && (
												<p className="text-muted-foreground">{item.note}</p>
											)}
											{item.status === "pending" ? (
												<Questionnaire
													className="gap-2"
													items={[
														{
															name: "decision",
															required: true,
															choices: choices.map((value) => ({ value })),
														},
													]}
													onSubmit={(event) => {
														event.preventDefault();
														const data = new FormData(event.currentTarget);
														const decision = data.get(
															"decision",
														) as ReviewDecision;
														if (!decision) return;
														void act(async () => {
															await decideReview(
																swarm,
																item,
																decision,
																String(data.get("note") ?? "").trim(),
															);
															setSelected(
																decision === "accepted"
																	? item.id
																	: (pending.find((f) => f !== item)?.id ??
																			null),
															);
														});
													}}
												>
													<QuestionnaireItem
														name="decision"
														required
														className="gap-2"
													>
														<QuestionnaireTitle className="sr-only">
															{t("paperReview.decision")}
														</QuestionnaireTitle>
														<QuestionnaireChoices className="flex flex-wrap gap-1">
															{choices.map((value) => (
																<QuestionnaireChoice
																	key={value}
																	value={value}
																	disabled={busy}
																	className="min-h-7 flex-1 items-center justify-center gap-1 px-1.5 py-1 text-xs whitespace-nowrap"
																>
																	{t(`paperReview.${value}`)}
																</QuestionnaireChoice>
															))}
														</QuestionnaireChoices>
													</QuestionnaireItem>
													<QuestionnaireActions className="gap-2">
														<Input
															name="note"
															defaultValue={item.note}
															maxLength={500}
															className="h-7 min-w-0 text-xs"
															aria-label={t("paperReview.response")}
															placeholder={t("paperReview.response")}
														/>
														<QuestionnaireSubmit
															disabled={busy}
															className="h-7 shrink-0 px-2 text-xs"
														>
															{t("paperReview.submit")}
														</QuestionnaireSubmit>
													</QuestionnaireActions>
												</Questionnaire>
											) : (
												<>
													{item.status === "accepted" && !canEdit && (
														<p className="text-xs text-muted-foreground">
															{item.source.startsWith("P")
																? t("paperReview.pdfOnly")
																: t("paperReview.manual")}
														</p>
													)}
													{canCheck && revision?.id === item.id && (
														<form
															className="flex flex-col gap-2"
															onSubmit={(event) => {
																event.preventDefault();
																const passage = String(
																	new FormData(event.currentTarget).get(
																		"passage",
																	) ?? "",
																);
																void act(async () => {
																	await recheckReview(swarm, item, passage);
																	setRevision(null);
																});
															}}
														>
															<Textarea
																name="passage"
																defaultValue={revision.text}
																required
																minLength={6}
																maxLength={2400}
																className="min-h-16 text-xs"
																aria-label={t("paperReview.relink")}
																placeholder={t("paperReview.passage")}
															/>
															<p className="text-xs text-muted-foreground">
																{t("paperReview.passageHint")}
															</p>
															<MessageFooter>
																<Button size="xs" type="submit" disabled={busy}>
																	{t("paperReview.sendPassage")}
																</Button>
																<Button
																	size="xs"
																	type="button"
																	variant="ghost"
																	onClick={() => setRevision(null)}
																>
																	{t("paperReview.cancel")}
																</Button>
															</MessageFooter>
														</form>
													)}
													<MessageFooter className="flex flex-wrap gap-1">
														{item.status === "accepted" && canEdit && (
															<Button
																size="xs"
																disabled={busy || running}
																onClick={() =>
																	void act(() =>
																		decideReview(swarm, item, "applied"),
																	)
																}
															>
																{t("paperReview.apply")}
															</Button>
														)}
														{canCheck && revision?.id !== item.id && (
															<>
																{loc && (
																	<Button
																		size="xs"
																		variant="outline"
																		disabled={busy}
																		onClick={() =>
																			void act(() => recheckReview(swarm, item))
																		}
																	>
																		{t(
																			needsRetry
																				? "paperReview.rerun"
																				: "paperReview.recheck",
																		)}
																	</Button>
																)}
																<Button
																	size={loc ? "icon-xs" : "xs"}
																	variant={loc ? "ghost" : "outline"}
																	title={t("paperReview.relink")}
																	aria-label={t("paperReview.relink")}
																	disabled={busy}
																	onClick={() =>
																		void act(async () =>
																			setRevision({
																				id: item.id,
																				text: reviewSelection(swarm, item),
																			}),
																		)
																	}
																>
																	<TextSelect />
																	{!loc && t("paperReview.relink")}
																</Button>
															</>
														)}
														<Button
															variant="ghost"
															size="icon-xs"
															disabled={busy || running}
															aria-label={t("paperReview.reconsider")}
															title={t("paperReview.reconsider")}
															onClick={() =>
																void act(() =>
																	decideReview(swarm, item, "pending"),
																)
															}
														>
															<RotateCcw />
														</Button>
													</MessageFooter>
												</>
											)}
										</TraceCollapsibleContent>
									</TraceCollapsible>
								);
							})}
							{ledger.filtered.length > 0 && (
								<TraceCollapsible>
									<TraceCollapsibleTrigger>
										<TraceLine className="text-xs">
											<TraceTitle>
												{t("paperReview.filtered", {
													count: ledger.filtered.length,
												})}
											</TraceTitle>
										</TraceLine>
									</TraceCollapsibleTrigger>
									<TraceCollapsibleContent className="space-y-2 text-xs">
										{ledger.filtered.map((row) => (
											<p key={row.detail}>
												{t(`paperReview.${row.reason}`)} · {row.detail}
											</p>
										))}
									</TraceCollapsibleContent>
								</TraceCollapsible>
							)}
						</>
					)}
					{!running && root && vault && (
						<Button
							size="xs"
							variant="ghost"
							className="self-start text-muted-foreground"
							onClick={() =>
								void preparePaperReview({
									path: joinVaultPath(vault, root),
								})
							}
						>
							{t("paperReview.restart")}
						</Button>
					)}
				</>
			)}
		</div>
	);
});
