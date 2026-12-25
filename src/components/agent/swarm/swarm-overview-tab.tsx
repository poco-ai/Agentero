/**
 * Overview tab of the right-side Swarm panel (modeled after Antigravity's
 * live Swarm Overview):
 * - GOAL card (title + goal + optional final summary)
 * - Live `Running N` card (only while workers are actively working/waiting)
 * - Collapsible `X of Y tasks done` bar with multi-segment circular progress
 *   ring, waiting/open counts, and expandable task checklist
 * - `Threads` section with status labels (`Moving`/`Done`/`Not started`),
 *   progress bars, and live `Now ...` current activity line
 * - `The team` section with Coordinator card + compact horizontal `All` and
 *   worker avatar tile strip
 */

import {
	ChevronDown,
	ChevronRight,
	Circle,
	CircleAlert,
	CircleCheck,
	LoaderCircle,
} from "lucide-react";
import { memo, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentLogo } from "@/components/agent/agent-logo";
import {
	deriveSwarmThreads,
	getMemberLatestSnippet,
	SwarmHiveIcon,
	SwarmMemberAvatar,
	type SwarmThreadState,
	type SwarmThreadSummary,
} from "@/components/agent/swarm/swarm-primitives";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import {
	extractPostHeadline,
	isActiveSwarmStatus,
	isSwarmMemberActive,
	type SwarmMemberSnapshot,
	type SwarmMemberStreamState,
	type SwarmSnapshot,
	swarmMemberStreamKey,
} from "@/lib/agent/swarm-types";
import { cn } from "@/lib/core/utils";

export type SwarmOverviewTabProps = {
	swarm: SwarmSnapshot;
	streams: Record<string, SwarmMemberStreamState>;
	onSelectMember: (memberName: string) => void;
	onViewAllMembers?: () => void;
	className?: string;
};

function threadDotClass(state: SwarmThreadState): string {
	switch (state) {
		case "done":
			return "bg-success";
		case "working":
			return "bg-foreground/75";
		case "failing":
			return "bg-destructive";
		case "waiting":
			return "bg-warning";
		default:
			return "bg-muted-foreground/45";
	}
}

function threadBarClass(state: SwarmThreadState): {
	widthClass: string;
	colorClass: string;
} {
	switch (state) {
		case "done":
			return { widthClass: "w-full", colorClass: "bg-success" };
		case "working":
			return { widthClass: "w-3/5", colorClass: "bg-foreground/70" };
		case "failing":
			return { widthClass: "w-full", colorClass: "bg-destructive" };
		case "waiting":
			return { widthClass: "w-1/4", colorClass: "bg-warning" };
		default:
			return { widthClass: "w-1/6", colorClass: "bg-muted-foreground/35" };
	}
}

function memberTileDotClass(member: SwarmMemberSnapshot): string {
	switch (member.status) {
		case "running":
		case "starting":
			return "bg-success";
		case "awaiting-permission":
			return "bg-warning";
		case "failing":
			return "bg-destructive";
		case "idle":
			return "bg-success/75";
		default:
			return "bg-muted-foreground/40";
	}
}

/** Multi-segment circular progress ring matching Antigravity's tasks-done bar. */
function TaskProgressRing({
	done,
	active,
	waiting,
	total,
}: {
	done: number;
	active: number;
	waiting: number;
	total: number;
}) {
	if (total <= 0) {
		return (
			<Circle
				className="size-4 shrink-0 text-muted-foreground/55"
				aria-hidden
			/>
		);
	}
	if (done >= total) {
		return <CircleCheck className="size-4 shrink-0 text-success" aria-hidden />;
	}

	const donePct = (done / total) * 100;
	const activePct = (active / total) * 100;
	const waitingPct = (waiting / total) * 100;

	return (
		<svg viewBox="0 0 20 20" className="size-4 shrink-0 -rotate-90" aria-hidden>
			<title>{`${done}/${total}`}</title>
			<circle
				cx="10"
				cy="10"
				r="7"
				fill="none"
				strokeWidth="2.2"
				className="stroke-foreground/15"
			/>
			{donePct > 0 ? (
				<circle
					cx="10"
					cy="10"
					r="7"
					fill="none"
					strokeWidth="2.2"
					strokeLinecap="round"
					pathLength={100}
					strokeDasharray={`${donePct} ${100 - donePct}`}
					strokeDashoffset={0}
					className="stroke-success"
				/>
			) : null}
			{activePct > 0 ? (
				<circle
					cx="10"
					cy="10"
					r="7"
					fill="none"
					strokeWidth="2.2"
					strokeLinecap="round"
					pathLength={100}
					strokeDasharray={`${activePct} ${100 - activePct}`}
					strokeDashoffset={-donePct}
					className="stroke-foreground/75"
				/>
			) : null}
			{waitingPct > 0 ? (
				<circle
					cx="10"
					cy="10"
					r="7"
					fill="none"
					strokeWidth="2.2"
					strokeLinecap="round"
					pathLength={100}
					strokeDasharray={`${waitingPct} ${100 - waitingPct}`}
					strokeDashoffset={-(donePct + activePct)}
					className="stroke-warning"
				/>
			) : null}
		</svg>
	);
}

/** Resolve live current step text for an actively working thread/member. */
function getLiveNowSnippet(
	thread: SwarmThreadSummary,
	stream: SwarmMemberStreamState | undefined,
): string | null {
	if (stream?.activeToolTitle?.trim()) return stream.activeToolTitle.trim();
	if (stream?.text.trim()) {
		const head = extractPostHeadline(stream.text).headline;
		if (head && head !== thread.description) return head;
	}
	if (stream?.reasoning.trim()) {
		const head = extractPostHeadline(stream.reasoning).headline;
		if (head && head !== thread.description) return head;
	}
	return null;
}

export const SwarmOverviewTab = memo(function SwarmOverviewTab({
	swarm,
	streams,
	onSelectMember,
	onViewAllMembers,
	className,
}: SwarmOverviewTabProps) {
	const { t } = useTranslation("agent");
	const [tasksOpen, setTasksOpen] = useState(false);

	const threads = useMemo(() => deriveSwarmThreads(swarm), [swarm]);
	const doneCount = useMemo(
		() => threads.filter((item) => item.done).length,
		[threads],
	);
	const runningThreads = useMemo(
		() =>
			threads.filter(
				(item) =>
					!item.done &&
					(isSwarmMemberActive(item.member.status) ||
						item.member.status === "awaiting-permission"),
			),
		[threads],
	);
	const waitingCount = useMemo(
		() =>
			threads.filter(
				(item) => !item.done && item.member.status === "awaiting-permission",
			).length,
		[threads],
	);
	const activeWorkingCount = runningThreads.length - waitingCount;
	const totalCount = threads.length;
	const openThreadsCount = Math.max(0, totalCount - doneCount);
	const isLive = isActiveSwarmStatus(swarm.status);

	const coordinator = useMemo(
		() => swarm.members.find((m) => m.isCoordinator) ?? null,
		[swarm.members],
	);
	const workers = useMemo(() => {
		const list = swarm.members.filter((m) => !m.isCoordinator);
		return [...list].sort((a, b) => {
			const aRetired = a.status === "stopped" ? 1 : 0;
			const bRetired = b.status === "stopped" ? 1 : 0;
			if (aRetired !== bRetired) return aRetired - bRetired;
			return a.name.localeCompare(b.name);
		});
	}, [swarm.members]);

	const goalHeadline = useMemo(() => {
		const trimmedTitle = swarm.title.trim();
		if (trimmedTitle) return trimmedTitle;
		return extractPostHeadline(swarm.goal).headline || t("swarm.title");
	}, [swarm.goal, swarm.title, t]);

	const showGoalSubtitle =
		swarm.goal.trim().length > 0 && swarm.goal.trim() !== goalHeadline;

	const coordinatorSnippet = useMemo(() => {
		if (!coordinator) return "";
		const stream =
			streams[swarmMemberStreamKey(swarm.swarmId, coordinator.name)];
		return getMemberLatestSnippet(coordinator, swarm.posts, stream);
	}, [coordinator, streams, swarm.posts, swarm.swarmId]);

	const threadStatusLabel = (thread: SwarmThreadSummary): string => {
		if (thread.done) return t("swarm.status.done");
		if (thread.state === "failing") return t("swarm.overview.stateFailed");
		if (thread.member.status === "awaiting-permission") {
			return t("swarm.overview.stateWaiting");
		}
		if (thread.state === "working") return t("swarm.overview.stateMoving");
		if (thread.member.turns === 0) return t("swarm.overview.stateNotStarted");
		return t(`swarm.memberStatus.${thread.member.status}`);
	};

	return (
		<div
			className={cn(
				"agentero-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain px-3.5 py-3",
				className,
			)}
		>
			<div className="flex min-w-0 flex-col gap-3.5 pb-2">
				{/* GOAL Card */}
				<section
					aria-label={t("swarm.overview.goal")}
					className="min-w-0 rounded-xl border border-foreground/[0.08] bg-background/65 p-3.5 dark:bg-card/55"
				>
					<div className="text-[10px] font-semibold tracking-[0.07em] text-muted-foreground/80 uppercase">
						{t("swarm.overview.goal")}
					</div>
					<h3 className="mt-1 break-words text-sm font-semibold tracking-[-0.012em] text-foreground [overflow-wrap:anywhere]">
						{goalHeadline}
					</h3>
					{showGoalSubtitle ? (
						<p className="mt-1 line-clamp-3 break-words text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
							{swarm.goal}
						</p>
					) : null}
				</section>

				{/* Live Running Card (shown while workers are actively running or awaiting approval) */}
				{runningThreads.length > 0 ? (
					<section
						aria-label={t("swarm.overview.running")}
						className="min-w-0 overflow-hidden rounded-xl border border-foreground/[0.08] bg-background/60 dark:bg-card/50"
					>
						<div className="flex items-center gap-2 border-b border-foreground/[0.06] px-3.5 py-2.5">
							<span className="relative flex size-2.5 shrink-0 items-center justify-center">
								<span className="absolute size-2.5 animate-ping rounded-full bg-foreground/25 motion-reduce:hidden" />
								<span className="relative size-1.5 rounded-full bg-foreground/80" />
							</span>
							<span className="text-xs font-semibold text-foreground">
								{t("swarm.overview.running")}
							</span>
							<span className="text-caption tabular-nums text-muted-foreground">
								{runningThreads.length}
							</span>
						</div>

						<div className="divide-y divide-foreground/[0.06]">
							{runningThreads.map((thread) => {
								const stream =
									streams[
										swarmMemberStreamKey(swarm.swarmId, thread.memberName)
									];
								const isAwaitingPermission =
									thread.member.status === "awaiting-permission";
								const liveLine =
									getLiveNowSnippet(thread, stream) ||
									getMemberLatestSnippet(thread.member, swarm.posts, stream);

								return (
									<button
										key={thread.memberName}
										type="button"
										onClick={() => onSelectMember(thread.memberName)}
										className="apple-press apple-press-soft flex w-full min-w-0 flex-col gap-1 px-3.5 py-2.5 text-left transition-colors hover:bg-foreground/[0.03] outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
									>
										<div className="flex w-full min-w-0 items-center justify-between gap-2">
											<div className="flex min-w-0 flex-1 items-center gap-2">
												{isAwaitingPermission ? (
													<CircleAlert
														className="size-3.5 shrink-0 text-warning"
														aria-hidden
													/>
												) : (
													<LoaderCircle
														className="size-3.5 shrink-0 animate-spin text-muted-foreground"
														aria-hidden
													/>
												)}
												<span className="min-w-0 truncate text-xs font-semibold text-foreground">
													{thread.title}
												</span>
												{isAwaitingPermission ? (
													<span className="shrink-0 rounded-full bg-warning/12 px-1.5 py-0.5 text-[10px] font-medium text-warning">
														{t("swarm.overview.stateWaiting")}
													</span>
												) : null}
											</div>

											<span className="inline-flex max-w-32 shrink-0 items-center gap-1 rounded-full bg-foreground/[0.06] px-2 py-0.5 text-[11px] font-medium text-foreground/85">
												<AgentLogo
													template={thread.member.agentTemplate}
													plain
													className="size-3 shrink-0"
													iconClassName="size-3"
												/>
												<span className="min-w-0 truncate">
													{thread.memberName}
												</span>
											</span>
										</div>

										{liveLine ? (
											<p className="min-w-0 truncate pl-5.5 text-caption text-muted-foreground">
												{liveLine}
											</p>
										) : null}
									</button>
								);
							})}
						</div>
					</section>
				) : null}

				{/* Collapsible Tasks Progress Bar with Multi-Segment Circular Ring */}
				<div className="min-w-0 overflow-hidden rounded-xl border border-foreground/[0.08] bg-background/55 dark:bg-card/45">
					<button
						type="button"
						disabled={totalCount === 0}
						aria-expanded={totalCount > 0 ? tasksOpen : undefined}
						onClick={() => {
							if (totalCount > 0) setTasksOpen((v) => !v);
						}}
						className={cn(
							"flex w-full min-w-0 items-center justify-between gap-2 px-3.5 py-2.5 text-left transition-colors outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
							totalCount > 0
								? "apple-press apple-press-soft hover:bg-foreground/[0.03]"
								: "cursor-default",
						)}
					>
						<div className="flex min-w-0 flex-1 items-center gap-2">
							{totalCount === 0 && isLive ? (
								<LoaderCircle
									className="size-3.5 shrink-0 animate-spin text-muted-foreground"
									aria-hidden
								/>
							) : (
								<TaskProgressRing
									done={doneCount}
									active={activeWorkingCount}
									waiting={waitingCount}
									total={totalCount}
								/>
							)}
							<span className="min-w-0 truncate text-xs font-medium tabular-nums text-foreground">
								{totalCount === 0
									? t("swarm.overview.planning")
									: t("swarm.overview.tasksDone", {
											done: doneCount,
											total: totalCount,
										})}
							</span>
						</div>

						<div className="flex shrink-0 items-center gap-2 text-caption tabular-nums text-muted-foreground">
							{waitingCount > 0 ? (
								<span className="inline-flex items-center gap-1 text-warning">
									<span
										aria-hidden
										className="size-1.5 rounded-full bg-warning"
									/>
									<span>
										{t("swarm.overview.waitingCount", { count: waitingCount })}
									</span>
								</span>
							) : null}
							{openThreadsCount > 0 ? (
								<span className="whitespace-nowrap">
									{t("swarm.overview.threadsOpen", {
										count: openThreadsCount,
									})}
								</span>
							) : null}
							{totalCount > 0 ? (
								<ChevronDown
									className={cn(
										"size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
										tasksOpen && "rotate-180",
									)}
									aria-hidden
								/>
							) : null}
						</div>
					</button>

					{totalCount > 0 ? (
						<div
							className={cn(
								"grid transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none",
								tasksOpen ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
							)}
						>
							<div className="min-h-0 overflow-hidden">
								<ul className="divide-y divide-foreground/[0.06] border-t border-foreground/[0.06]">
									{threads.map((thread) => (
										<li key={thread.memberName} className="min-w-0">
											<button
												type="button"
												onClick={() => onSelectMember(thread.memberName)}
												className="flex w-full min-w-0 items-center gap-2 px-3.5 py-2 text-left text-xs transition-colors hover:bg-foreground/[0.03] outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
											>
												{thread.state === "done" ? (
													<CircleCheck
														className="size-3.5 shrink-0 text-success"
														aria-hidden
													/>
												) : thread.state === "failing" ? (
													<CircleAlert
														className="size-3.5 shrink-0 text-destructive"
														aria-hidden
													/>
												) : thread.state === "working" ? (
													<LoaderCircle
														className="size-3.5 shrink-0 animate-spin text-muted-foreground"
														aria-hidden
													/>
												) : (
													<Circle
														className="size-3.5 shrink-0 text-muted-foreground/60"
														aria-hidden
													/>
												)}
												<span className="min-w-0 flex-1 truncate text-foreground/90">
													{thread.title}
												</span>
												<span className="shrink-0 font-mono text-[10px] text-muted-foreground">
													@{thread.memberName}
												</span>
											</button>
										</li>
									))}
								</ul>
							</div>
						</div>
					) : null}
				</div>

				{/* Threads Section */}
				<section aria-label={t("swarm.overview.threads")} className="min-w-0">
					<h4 className="mb-2 px-0.5 text-xs font-semibold tracking-[-0.005em] text-foreground/90">
						{t("swarm.overview.threads")}
					</h4>
					{threads.length === 0 ? (
						<div className="rounded-xl border border-dashed border-foreground/[0.1] bg-background/35 px-3.5 py-5 text-center text-xs text-muted-foreground">
							{t("swarm.overview.noThreads")}
						</div>
					) : (
						<div className="flex min-w-0 flex-col gap-2">
							{threads.map((thread) => {
								const bar = threadBarClass(thread.state);
								const statusLabel = threadStatusLabel(thread);
								const stream =
									streams[
										swarmMemberStreamKey(swarm.swarmId, thread.memberName)
									];
								const nowLine =
									!thread.done && thread.state === "working"
										? getLiveNowSnippet(thread, stream)
										: null;

								return (
									<button
										key={thread.memberName}
										type="button"
										onClick={() => onSelectMember(thread.memberName)}
										className="apple-press apple-press-soft group flex w-full min-w-0 flex-col rounded-xl border border-foreground/[0.08] bg-background/55 px-3.5 py-2.5 text-left transition-colors hover:border-foreground/[0.15] hover:bg-background/90 outline-none focus-visible:ring-1 focus-visible:ring-ring dark:bg-card/50 dark:hover:bg-card/80"
									>
										<div className="flex w-full min-w-0 items-center justify-between gap-2">
											<div className="flex min-w-0 flex-1 items-center gap-2">
												<span
													aria-hidden
													className={cn(
														"size-2 shrink-0 rounded-full",
														threadDotClass(thread.state),
													)}
												/>
												<span className="min-w-0 truncate text-xs font-semibold text-foreground">
													{thread.title}
												</span>
												<span className="shrink-0 text-caption text-muted-foreground">
													{statusLabel}
												</span>
											</div>

											<div className="flex shrink-0 items-center gap-2">
												<span
													aria-hidden
													className="h-1 w-8 overflow-hidden rounded-full bg-foreground/[0.08]"
												>
													<span
														className={cn(
															"block h-full rounded-full transition-all duration-200 motion-reduce:transition-none",
															bar.widthClass,
															bar.colorClass,
														)}
													/>
												</span>
												<span className="text-caption tabular-nums text-muted-foreground">
													{thread.done ? "1/1" : "0/1"}
												</span>
												<ChevronRight
													className="size-3.5 text-muted-foreground/55 transition-transform duration-150 group-hover:translate-x-0.5 motion-reduce:transition-none"
													aria-hidden
												/>
											</div>
										</div>

										<p className="mt-1 line-clamp-2 w-full break-words pl-4 text-caption leading-snug text-muted-foreground [overflow-wrap:anywhere]">
											{thread.description}
										</p>

										{nowLine ? (
											<div className="mt-1.5 flex w-full min-w-0 items-baseline gap-1.5 pl-4 text-caption">
												<span className="shrink-0 font-semibold text-foreground/85">
													{t("swarm.overview.now")}
												</span>
												<span className="min-w-0 flex-1 truncate text-muted-foreground">
													{nowLine}
												</span>
											</div>
										) : null}
									</button>
								);
							})}
						</div>
					)}
				</section>

				{/* The team Section: Coordinator Card + Compact Avatar Tile Strip */}
				{coordinator || workers.length > 0 ? (
					<section aria-label={t("swarm.overview.team")} className="min-w-0">
						<h4 className="mb-2 px-0.5 text-xs font-semibold tracking-[-0.005em] text-foreground/90">
							{t("swarm.overview.team")}
						</h4>

						<div className="flex min-w-0 flex-col gap-2.5">
							{coordinator ? (
								<button
									type="button"
									onClick={() => onSelectMember(coordinator.name)}
									className="apple-press apple-press-soft group flex w-full min-w-0 items-center gap-3 rounded-xl border border-foreground/[0.08] bg-background/55 px-3 py-2.5 text-left transition-colors hover:border-foreground/[0.15] hover:bg-background/90 outline-none focus-visible:ring-1 focus-visible:ring-ring dark:bg-card/50 dark:hover:bg-card/80"
								>
									<SwarmMemberAvatar
										member={coordinator}
										size="lg"
										showStatusDot
									/>
									<div className="min-w-0 flex-1">
										<div className="flex min-w-0 items-baseline gap-1.5">
											<span className="min-w-0 truncate text-xs font-semibold text-foreground">
												{t("swarm.members.coordinator")}
											</span>
											{coordinator.modelId ? (
												<span className="min-w-0 truncate font-mono text-[10px] text-muted-foreground/75">
													{coordinator.modelId}
												</span>
											) : null}
										</div>
										{coordinatorSnippet ? (
											<p className="mt-0.5 truncate text-caption text-muted-foreground">
												{coordinatorSnippet}
											</p>
										) : null}
									</div>
									<ChevronRight
										className="size-3.5 shrink-0 text-muted-foreground/55 transition-transform duration-150 group-hover:translate-x-0.5 motion-reduce:transition-none"
										aria-hidden
									/>
								</button>
							) : null}

							{/* Compact horizontal tile strip: All + worker avatars */}
							{workers.length > 0 ? (
								<div className="flex min-w-0 flex-wrap items-start gap-2.5 px-0.5">
									<button
										type="button"
										onClick={() =>
											onViewAllMembers
												? onViewAllMembers()
												: coordinator && onSelectMember(coordinator.name)
										}
										className="apple-press group flex w-12 shrink-0 flex-col items-center gap-1 outline-none focus-visible:ring-1 focus-visible:ring-ring rounded-xl"
									>
										<span className="flex size-11 items-center justify-center rounded-xl border-2 border-foreground/75 bg-background/80 text-foreground transition-colors group-hover:bg-foreground/[0.06] dark:bg-card/70">
											<SwarmHiveIcon className="size-5" />
										</span>
										<span className="w-full truncate text-center text-[10px] font-medium text-foreground/90">
											{t("swarm.overview.allMembers")}
										</span>
									</button>

									{workers.map((member) => {
										const retired = member.status === "stopped";
										const statusText = t(`swarm.memberStatus.${member.status}`);
										return (
											<Tooltip key={member.name}>
												<TooltipTrigger asChild>
													<button
														type="button"
														onClick={() => onSelectMember(member.name)}
														className="apple-press group flex w-12 shrink-0 flex-col items-center gap-1 rounded-xl outline-none focus-visible:ring-1 focus-visible:ring-ring"
													>
														<span
															className={cn(
																"relative flex size-11 items-center justify-center rounded-xl border border-foreground/[0.1] bg-background/70 transition-colors group-hover:border-foreground/25 group-hover:bg-background dark:bg-card/55",
																retired && "opacity-55 grayscale",
															)}
														>
															<AgentLogo
																template={member.agentTemplate}
																plain
																className="size-5"
																iconClassName="size-5"
															/>
															<span
																aria-hidden
																className={cn(
																	"absolute -top-0.5 -right-0.5 size-2.5 rounded-full ring-2 ring-sidebar",
																	memberTileDotClass(member),
																)}
															/>
														</span>
														<span className="w-full truncate text-center font-mono text-[10px] text-muted-foreground group-hover:text-foreground">
															@{member.name}
														</span>
													</button>
												</TooltipTrigger>
												<TooltipContent side="bottom" className="text-xs">
													@{member.name}
													{member.roleName ? ` · ${member.roleName}` : ""} ·{" "}
													{statusText}
												</TooltipContent>
											</Tooltip>
										);
									})}
								</div>
							) : null}
						</div>
					</section>
				) : null}
			</div>
		</div>
	);
});
