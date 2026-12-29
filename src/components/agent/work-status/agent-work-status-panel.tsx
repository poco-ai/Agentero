/** Work status for wide Agent sessions. Only reported metrics occupy space. */

import {
	Activity,
	Check,
	ChevronRight,
	CircleAlert,
	Clock,
	ListChecks,
	ShieldQuestion,
	SlidersHorizontal,
	Wrench,
} from "lucide-react";
import { memo, type ReactNode, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { collectSubagentsFromLines } from "@/components/agent/subagent-card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Card,
	CardAction,
	CardContent,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
	Item,
	ItemContent,
	ItemDescription,
	ItemMedia,
	ItemTitle,
} from "@/components/ui/item";
import { Progress } from "@/components/ui/progress";
import { Spinner } from "@/components/ui/spinner";
import { useAgentSessionStore } from "@/hooks/use-agent-scope";
import { useSessionMetaStore } from "@/hooks/use-app-stores";
import { getActiveLines } from "@/lib/agent/agent-session-store";
import type { ChatLine, ToolUiState } from "@/lib/agent/chat-state";
import {
	computeCacheHitPercent,
	formatCompactTokens,
	formatCostUsd,
	formatDurationMs,
	formatTps,
	lookupSessionMeta,
} from "@/lib/agent/session-meta-store";
import { cn } from "@/lib/core/utils";
import { type McpStatus, mcpGetStatus } from "@/lib/mcp/status";
import { vaultDisplayName } from "@/lib/vault";
import { WORK_STATUS_SECTIONS, type WorkStatusSectionId } from "./sections";
import {
	useCollapsedWorkStatusSections,
	useHiddenWorkStatusSections,
	workStatusPrefsStore,
} from "./work-status-prefs";

export type AgentWorkStatusPanelProps = {
	agentId: string | null;
	sessionId: string | null;
	providerSessionId: string | null;
	modelName: string | null;
	vaultPath: string | null;
	liveUsage: { used: number; size: number } | null;
	running: boolean;
	onOpenChildSession?: (childSessionId: string, label: string) => void;
	className?: string;
};

function lastMeasuredReply(lines: ChatLine[]) {
	for (let index = lines.length - 1; index >= 0; index -= 1) {
		const line = lines[index];
		if (line.kind === "agent" && line.telemetry) return line;
	}
	return null;
}

// Project only a live plan step or tool title. A previous turn's unfinished
// tools and the model's reasoning should never become the current task.
function currentWork(lines: ChatLine[]): {
	task: string;
	completed?: number;
	total?: number;
} | null {
	const line = lines.at(-1);
	if (line?.kind !== "agent" || !line.streaming) return null;
	const plan = line.parts.find((part) => part.type === "plan");
	const step = plan?.entries.find((entry) => entry.status === "in_progress");
	if (plan && step?.content.trim()) {
		return {
			task: step.content.trim(),
			completed: plan.entries.filter((entry) => entry.status === "completed")
				.length,
			total: plan.entries.length,
		};
	}
	for (let i = line.parts.length - 1; i >= 0; i--) {
		const part = line.parts[i];
		if (
			part.type === "tool" &&
			part.tool.status === "in_progress" &&
			part.tool.title.trim()
		) {
			return { task: part.tool.title.trim() };
		}
	}
	return null;
}

function SubagentRow({
	tool,
	onOpen,
}: {
	tool: ToolUiState;
	onOpen?: AgentWorkStatusPanelProps["onOpenChildSession"];
}) {
	const { t } = useTranslation(["agent", "aiElements"]);
	const label =
		tool.subagent?.description?.trim() ||
		tool.title?.trim() ||
		t("subagents.task");
	const childSessionId = tool.subagent?.childSessionId?.trim();
	const agentType = tool.subagent?.agentType?.trim();
	const [Icon, status, color] = (
		{
			completed: [Check, "completed", "text-success"],
			failed: [CircleAlert, "error", "text-destructive"],
			pending: [Clock, "pending", "text-muted-foreground"],
			in_progress: [
				Spinner,
				"running",
				"text-brand motion-reduce:animate-none",
			],
		} as const
	)[tool.status];
	const body = (
		<>
			<Icon className={cn("size-3.5 shrink-0", color)} aria-hidden />
			<span className="sr-only">{t(`aiElements:tool.status.${status}`)}</span>
			<span className="min-w-0 flex-1 truncate" title={label}>
				{label}
			</span>
			{agentType && (
				<span
					className="max-w-[35%] truncate text-muted-foreground"
					title={agentType}
				>
					{agentType}
				</span>
			)}
		</>
	);
	return childSessionId && onOpen ? (
		<Button
			type="button"
			variant="ghost"
			size="sm"
			onClick={() => onOpen(childSessionId, label)}
			className="w-full gap-1.5 px-1.5 text-left font-normal"
		>
			{body}
			<span className="sr-only">{t("subagents.openSession")}</span>
			<ChevronRight className="size-3 text-muted-foreground" aria-hidden />
		</Button>
	) : (
		<div className="flex min-h-7 items-center gap-1.5 px-1.5 text-xs">
			{body}
		</div>
	);
}

type Metric = [label: string, value: string | null | undefined];

function metrics(rows: Metric[]) {
	const reported = rows.filter(([, value]) => value);
	if (!reported.length) return null;
	return (
		<dl className="space-y-1 text-xs leading-5">
			{reported.map(([label, value]) => (
				<div
					key={label}
					className="flex min-w-0 items-baseline justify-between gap-2"
				>
					<dt className="shrink-0 text-muted-foreground">{label}</dt>
					<dd
						className="min-w-0 truncate text-right font-medium tabular-nums"
						title={value ?? undefined}
					>
						{value}
					</dd>
				</div>
			))}
		</dl>
	);
}

export const AgentWorkStatusPanel = memo(function AgentWorkStatusPanel({
	agentId,
	sessionId,
	providerSessionId,
	modelName,
	vaultPath,
	liveUsage,
	running,
	onOpenChildSession,
	className,
}: AgentWorkStatusPanelProps) {
	const { t } = useTranslation("agent");
	const hidden = useHiddenWorkStatusSections();
	const collapsed = useCollapsedWorkStatusSections();
	const [mcp, setMcp] = useState<McpStatus | null>(null);
	const showMcp = !hidden.includes("mcp");

	// Streaming text changes the active transcript on each flush. Keep it out
	// of this panel's subscriptions, including the optional subagent list.
	const { turn, previousTurn, task, completed, total, hasLines, pending } =
		useAgentSessionStore(
			useShallow((s) => {
				const lines = getActiveLines(s.sessions, s.activeTabId, s.draftLines);
				const work = running ? currentWork(lines) : null;
				const measured = lastMeasuredReply(lines);
				return {
					turn: measured?.telemetry,
					previousTurn: running && !measured?.streaming,
					hasLines: lines.length > 0,
					pending: s.permissionRequest?.sessionId === sessionId,
					task: work?.task,
					completed: work?.completed,
					total: work?.total,
				};
			}),
		);
	const subagents = useAgentSessionStore(
		useShallow((s) =>
			hidden.includes("subagents")
				? []
				: collectSubagentsFromLines(
						getActiveLines(s.sessions, s.activeTabId, s.draftLines),
					),
		),
	);
	const telemetry = useSessionMetaStore((state) => {
		const durable = providerSessionId?.trim() || sessionId;
		return (
			lookupSessionMeta(state.entries, agentId, durable)?.telemetry ??
			(durable !== sessionId
				? lookupSessionMeta(state.entries, agentId, sessionId)?.telemetry
				: undefined)
		);
	});

	useEffect(() => {
		if (!showMcp) return;
		let disposed = false;
		const refresh = () => {
			void mcpGetStatus()
				.then((status) => {
					if (!disposed) setMcp(status);
				})
				.catch(() => {
					// The optional server probe must not interrupt a conversation.
					if (!disposed) setMcp(null);
				});
		};
		refresh();
		window.addEventListener("focus", refresh);
		return () => {
			disposed = true;
			window.removeEventListener("focus", refresh);
		};
	}, [showMcp]);

	if (sessionId === null && !hasLines) return null;

	const used = liveUsage?.used ?? telemetry?.lastContextUsed;
	const size = liveUsage?.size ?? telemetry?.lastContextSize;
	const percent =
		size && size > 0 && used != null && Number.isFinite(used) && used >= 0
			? Math.min(100, (used / size) * 100)
			: null;
	const contextLabel =
		percent != null ? `${Number(percent.toFixed(1))}%` : undefined;
	const contextTokens = `${formatCompactTokens(used)} / ${formatCompactTokens(size)}`;
	const totalCost = formatCostUsd(
		telemetry?.totalCostAmount,
		telemetry?.costCurrency,
	);
	const model = modelName?.trim() || turn?.modelId || telemetry?.lastModelId;
	const cacheHit =
		computeCacheHitPercent(
			telemetry?.totalInputTokens,
			telemetry?.totalCachedReadTokens,
		) ??
		computeCacheHitPercent(
			telemetry?.lastInputTokens,
			telemetry?.lastCachedReadTokens,
		);

	// A context-only update initializes all accumulated token counters to zero.
	// Honor explicitly reported zeros without presenting missing counters as 0.
	const tokens = (sum?: number, last?: number | null) =>
		sum || last != null ? formatCompactTokens(sum ?? last) : null;
	const tokenRows = metrics([
		[
			t("telemetry.input"),
			tokens(telemetry?.totalInputTokens, telemetry?.lastInputTokens),
		],
		[
			t("telemetry.output"),
			tokens(telemetry?.totalOutputTokens, telemetry?.lastOutputTokens),
		],
		[
			t("telemetry.cacheRead"),
			tokens(telemetry?.totalCachedReadTokens, telemetry?.lastCachedReadTokens),
		],
		[
			t("telemetry.cacheWrite"),
			tokens(
				telemetry?.totalCachedWriteTokens,
				telemetry?.lastCachedWriteTokens,
			),
		],
		[t("workStatus.cacheHitRate"), cacheHit != null ? `${cacheHit}%` : null],
	]);
	// Metadata retains each field's last reported value. Only fall back to it
	// for replayed transcripts without telemetry, never to fill a partial turn.
	const timing = turn ?? {
		elapsedMs: telemetry?.lastElapsedMs,
		llmMs: telemetry?.lastLlmMs,
		toolMs: telemetry?.lastToolMs,
		ttftMs: telemetry?.lastTtftMs,
		outputTokens: telemetry?.lastOutputTokens,
		thoughtTokens: telemetry?.lastThoughtTokens,
	};
	const elapsed = timing.elapsedMs;
	const elapsedLabel = formatDurationMs(elapsed);
	const modelTime = formatDurationMs(timing.llmMs);
	const toolTime = formatDurationMs(timing.toolMs);
	const requestTokens =
		(timing.outputTokens ?? 0) + (timing.thoughtTokens ?? 0);
	const turnRows = metrics([
		[t("workStatus.elapsed"), elapsedLabel],
		[
			t("workStatus.llmTime"),
			!toolTime && modelTime === elapsedLabel ? null : modelTime,
		],
		[t("workStatus.toolTime"), toolTime],
		[t("telemetry.ttft"), formatDurationMs(timing.ttftMs)],
		[
			t("workStatus.requestRate"),
			elapsed && elapsed > 0
				? formatTps((requestTokens / elapsed) * 1000)
				: null,
		],
	]);
	const runningSubagents = subagents.filter(
		(s) => s.status === "pending" || s.status === "in_progress",
	).length;

	const sections: Record<
		WorkStatusSectionId,
		{ summary?: string | null; body?: ReactNode }
	> = {
		usage: {
			summary: totalCost,
			body: (model || percent != null || tokenRows) && (
				<>
					{metrics([[t("workStatus.model"), model]])}
					{percent != null && (
						<div className="space-y-1.5">
							<div className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-xs tabular-nums">
								<span className="text-muted-foreground">
									{t("workStatus.context")}
								</span>
								<span className="ml-auto text-muted-foreground">
									{contextTokens}
								</span>
								<span className="font-medium">{contextLabel}</span>
							</div>
							<Progress
								value={percent}
								aria-label={t("workStatus.context")}
								aria-valuenow={percent}
								aria-valuetext={`${contextTokens} (${contextLabel})`}
								className={cn(
									"bg-foreground/10 motion-reduce:*:transition-none",
									percent >= 85
										? "*:bg-destructive"
										: percent >= 70
											? "*:bg-warning"
											: "*:bg-brand",
								)}
							/>
						</div>
					)}
					{tokenRows}
				</>
			),
		},
		project: {
			summary: vaultPath
				? vaultDisplayName(vaultPath)
				: t("workStatus.noVault"),
			body: vaultPath && (
				<p className="select-text text-xs leading-relaxed wrap-anywhere text-muted-foreground">
					{vaultPath}
				</p>
			),
		},
		turns: {
			summary: telemetry?.turnCount ? String(telemetry.turnCount) : undefined,
			body: turnRows,
		},
		subagents: {
			summary: subagents.length
				? `${runningSubagents}/${subagents.length}`
				: undefined,
			body: subagents.length ? (
				<div>
					{subagents.map((tool) => (
						<SubagentRow
							key={tool.id}
							tool={tool}
							onOpen={onOpenChildSession}
						/>
					))}
				</div>
			) : null,
		},
		mcp: {
			summary: !mcp
				? null
				: mcp.listening
					? t("workStatus.mcpRunning")
					: mcp.enabled
						? t("workStatus.mcpStarting")
						: t("workStatus.mcpOff"),
			body: mcp && (mcp.enabled || mcp.url || mcp.lastError) && (
				<>
					{metrics([
						[t("workStatus.port"), mcp.enabled ? String(mcp.port) : null],
						[t("workStatus.address"), mcp.url],
					])}
					{mcp.lastError && (
						<p
							className="truncate text-xs text-destructive"
							title={mcp.lastError}
						>
							{t("workStatus.mcpError")}
						</p>
					)}
				</>
			),
		},
	};
	const visible = WORK_STATUS_SECTIONS.filter(
		({ id }) =>
			!hidden.includes(id) && (sections[id].summary || sections[id].body),
	);

	return (
		<aside
			data-agent-work-status
			aria-label={t("workStatus.title")}
			className={cn(
				"flex min-h-0 w-80 shrink-0 flex-col py-2 pr-2 [contain:size]",
				className,
			)}
		>
			<Card size="sm" className="min-h-0 max-h-full gap-0 py-0">
				<CardHeader className="shrink-0 items-center py-2">
					<CardTitle className="flex min-w-0 items-center gap-1.5 font-medium">
						{!running && !pending && (
							<Activity
								className="size-3.5 shrink-0 text-muted-foreground"
								aria-hidden
							/>
						)}
						<span
							className={cn(
								"truncate",
								pending && "sr-only @[15rem]/card-header:not-sr-only",
							)}
						>
							{t("workStatus.title")}
						</span>
						{(pending || running) && (
							<Badge
								variant="secondary"
								className={cn(
									"px-1.5 text-xs",
									pending
										? "bg-warning/10 text-warning-ink"
										: "bg-brand/10 text-brand",
								)}
							>
								{pending ? (
									<ShieldQuestion aria-hidden />
								) : (
									<Spinner aria-hidden className="motion-reduce:animate-none" />
								)}
								{pending
									? t("history.status.pending")
									: t("workStatus.running")}
							</Badge>
						)}
					</CardTitle>
					<CardAction>
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<Button
									type="button"
									variant="ghost"
									size="icon-sm"
									aria-label={t("workStatus.chooseSections")}
									title={t("workStatus.chooseSections")}
									className="text-muted-foreground"
								>
									<SlidersHorizontal />
								</Button>
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end" sideOffset={6} className="w-44">
								<DropdownMenuLabel>
									{t("workStatus.chooseSections")}
								</DropdownMenuLabel>
								{WORK_STATUS_SECTIONS.map(({ id, labelKey }) => (
									<DropdownMenuCheckboxItem
										key={id}
										checked={!hidden.includes(id)}
										onCheckedChange={() =>
											workStatusPrefsStore.getState().toggleSection(id)
										}
										onSelect={(event) => event.preventDefault()}
									>
										{t(labelKey)}
									</DropdownMenuCheckboxItem>
								))}
								{hidden.length > 0 && (
									<>
										<DropdownMenuSeparator />
										<DropdownMenuItem
											onSelect={() =>
												workStatusPrefsStore.getState().showAllSections()
											}
										>
											{t("workStatus.showAll")}
										</DropdownMenuItem>
									</>
								)}
								<DropdownMenuSeparator />
								<DropdownMenuItem
									onSelect={() => workStatusPrefsStore.getState().hideCard()}
								>
									{t("workStatus.hideCard")}
								</DropdownMenuItem>
							</DropdownMenuContent>
						</DropdownMenu>
					</CardAction>
				</CardHeader>
				<CardContent className="agentero-scroll min-h-0 divide-y divide-border/60 overflow-y-auto overscroll-contain pb-1">
					{task && (
						<Item
							size="xs"
							variant="muted"
							className="mb-2 flex-nowrap items-start gap-1.5 px-2"
						>
							<ItemMedia className="mt-0.5 text-muted-foreground">
								{total ? (
									<ListChecks className="size-3.5" />
								) : (
									<Wrench className="size-3.5" />
								)}
							</ItemMedia>
							<ItemContent className="min-w-0">
								<ItemTitle
									title={task}
									className="line-clamp-2 w-full text-xs leading-relaxed wrap-anywhere"
								>
									{task}
								</ItemTitle>
								{total && (
									<ItemDescription>
										{t("plan.steps", { completed, total })}
									</ItemDescription>
								)}
							</ItemContent>
						</Item>
					)}
					{visible.map(({ id, labelKey, icon: Icon }) => {
						const { summary, body } = sections[id];
						// Revealing an absolute path is local to this conversation. Never
						// carry that choice into another session via shared preferences.
						const project = id === "project";
						const heading = (
							<>
								<Icon
									className="size-3.5 shrink-0 text-muted-foreground"
									aria-hidden
								/>
								<span className="shrink-0 font-medium">{t(labelKey)}</span>
								{id === "turns" && body && previousTurn && (
									<Badge variant="secondary">{t("telemetry.scopeLast")}</Badge>
								)}
								<span
									className="ml-auto min-w-0 truncate text-xs tabular-nums text-muted-foreground"
									title={summary ?? undefined}
								>
									{summary}
								</span>
							</>
						);
						return body ? (
							<Collapsible
								key={
									project ? JSON.stringify([agentId, sessionId, vaultPath]) : id
								}
								open={project ? undefined : !collapsed.includes(id)}
								onOpenChange={() => {
									if (!project)
										workStatusPrefsStore.getState().toggleCollapsed(id);
								}}
								className="py-1"
							>
								<CollapsibleTrigger className="group flex min-h-7 w-full items-center gap-1.5 rounded-md text-left outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/60">
									{heading}
									<ChevronRight
										className="size-3.5 shrink-0 text-muted-foreground transition-transform group-aria-expanded:rotate-90 motion-reduce:transition-none"
										aria-hidden
									/>
								</CollapsibleTrigger>
								<CollapsibleContent className="space-y-2 px-0.5 pt-1 pb-2">
									{body}
								</CollapsibleContent>
							</Collapsible>
						) : (
							<div key={id} className="flex min-h-9 items-center gap-1.5">
								{heading}
							</div>
						);
					})}
					{visible.length === 0 && !task && (
						<p className="px-1 py-3 text-center text-xs text-muted-foreground">
							{t(
								hidden.length === WORK_STATUS_SECTIONS.length
									? "workStatus.empty"
									: "workStatus.unavailable",
							)}
						</p>
					)}
				</CardContent>
			</Card>
		</aside>
	);
});
