import { useSessionMetaStore } from "@/hooks/use-app-stores";
/**
 * Work-status rail for wide Agent sessions.
 *
 * A single frosted card that answers "what is this session doing right now":
 * model and context pressure, the vault it works in, spend, turn telemetry,
 * subagents and the loopback MCP server. Mounting is decided by
 * {@link useWideWorkStatusPanel} (session width), and the header menu decides
 * which blocks participate through the persisted section preferences.
 *
 * Apple-design craft: one calm surface, hairline separators, tabular numbers,
 * icon-led section titles, and progressive disclosure through the section menu
 * instead of a settings dialog.
 */

import type { LucideIcon } from "lucide-react";
import {
	Activity,
	Bot,
	ChartNoAxesColumn,
	ChevronRight,
	Folder,
	Gauge,
	Plug,
	SlidersHorizontal,
} from "lucide-react";
import type { ReactNode } from "react";
import { memo, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ContextDonutRing } from "@/components/agent/session-telemetry-popover";
import { collectSubagentsFromLines } from "@/components/agent/subagent-card";
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useActiveChatLines } from "@/hooks/use-agent-scope";
import type { AgentTurnTelemetry } from "@/lib/agent/api";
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

function formatPercent(percent: number): string {
	if (!Number.isFinite(percent) || percent <= 0) return "0%";
	if (percent >= 100) return "100%";
	return `${percent.toFixed(1)}%`;
}

function lastPathSegment(path: string | null | undefined): string | null {
	if (!path) return null;
	const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
	return parts[parts.length - 1] ?? path;
}

function lastTurnTelemetry(lines: ChatLine[]): AgentTurnTelemetry | null {
	for (let index = lines.length - 1; index >= 0; index -= 1) {
		const line = lines[index];
		if (line.kind === "agent" && line.telemetry) return line.telemetry;
	}
	return null;
}

function WorkStatusSection({
	id,
	icon: Icon,
	title,
	value,
	children,
}: {
	id: WorkStatusSectionId;
	icon: LucideIcon;
	title: string;
	value?: ReactNode;
	children?: ReactNode;
}) {
	const collapsed = useCollapsedWorkStatusSections().includes(id);
	return (
		<section className="space-y-2">
			<button
				type="button"
				aria-expanded={!collapsed}
				onClick={() => workStatusPrefsStore.getState().toggleCollapsed(id)}
				className="group flex w-full items-center gap-2 rounded-lg text-left outline-none focus-visible:ring-1 focus-visible:ring-ring"
			>
				{/* File-tree disclosure: the section icon at rest, the same-slot
				    chevron on hover/focus. The swap is instant on purpose. */}
				<span className="relative flex size-3.5 shrink-0 items-center justify-center">
					<span className="flex items-center justify-center group-hover:invisible group-focus-visible:invisible">
						<Icon className="size-3.5 text-muted-foreground/80" aria-hidden />
					</span>
					<ChevronRight
						className={cn(
							"pointer-events-none absolute size-3.5 text-muted-foreground invisible transition-transform duration-100 ease-out group-hover:visible group-focus-visible:visible motion-reduce:transition-none",
							!collapsed && "rotate-90",
						)}
						aria-hidden
					/>
				</span>
				<span className="flex min-w-0 flex-1 items-center text-[0.8125rem] font-medium tracking-[-0.006em] text-foreground/90">
					<span className="truncate">{title}</span>
				</span>
				{value != null && value !== "" ? (
					<span
						className="max-w-40 shrink-0 truncate text-right text-xs tabular-nums text-muted-foreground"
						title={typeof value === "string" ? value : undefined}
					>
						{value}
					</span>
				) : null}
			</button>
			{!collapsed && children ? (
				<div className="space-y-1">{children}</div>
			) : null}
		</section>
	);
}

function WorkStatusRow({
	label,
	value,
	title,
}: {
	label: string;
	value: ReactNode;
	title?: string;
}) {
	return (
		<div className="flex items-center justify-between gap-2 text-xs leading-5">
			<span className="min-w-0 truncate text-muted-foreground">{label}</span>
			<span
				className="max-w-[60%] shrink-0 truncate text-right font-medium tabular-nums text-foreground/90"
				title={title ?? (typeof value === "string" ? value : undefined)}
			>
				{value}
			</span>
		</div>
	);
}

function EmptyRow({ children }: { children: ReactNode }) {
	return (
		<p className="text-[0.6875rem] leading-5 text-muted-foreground/70">
			{children}
		</p>
	);
}

function SubagentDot({ status }: { status: ToolUiState["status"] }) {
	switch (status) {
		case "completed":
			return <span className="size-1.5 shrink-0 rounded-full bg-success" />;
		case "failed":
			return <span className="size-1.5 shrink-0 rounded-full bg-destructive" />;
		default:
			return (
				<span className="relative flex size-1.5 shrink-0">
					<span className="absolute inline-flex size-full animate-ping rounded-full bg-brand/50 motion-reduce:hidden" />
					<span className="relative inline-flex size-1.5 rounded-full bg-brand" />
				</span>
			);
	}
}

function SubagentRow({
	tool,
	onOpen,
}: {
	tool: ToolUiState;
	onOpen?: (childSessionId: string, label: string) => void;
}) {
	const label = tool.subagent?.description?.trim() || tool.title?.trim() || "—";
	const childSessionId = tool.subagent?.childSessionId?.trim();
	const agentType = tool.subagent?.agentType?.trim();
	const body = (
		<>
			<SubagentDot status={tool.status} />
			<span className="min-w-0 flex-1 truncate" title={label}>
				{label}
			</span>
			{agentType ? (
				<span className="shrink-0 text-[0.625rem] text-muted-foreground/70">
					{agentType}
				</span>
			) : null}
		</>
	);
	if (!childSessionId || !onOpen) {
		return (
			<div className="flex items-center gap-1.5 px-0.5 py-0.5 text-xs text-foreground/85">
				{body}
			</div>
		);
	}
	return (
		<button
			type="button"
			onClick={() => onOpen(childSessionId, label)}
			className="apple-press flex w-full items-center gap-1.5 rounded-md px-0.5 py-0.5 text-left text-xs text-foreground/85 outline-none hover:bg-foreground/[0.05] focus-visible:ring-1 focus-visible:ring-ring"
		>
			{body}
		</button>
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
	const lines = useActiveChatLines();
	const hidden = useHiddenWorkStatusSections();
	const [mcp, setMcp] = useState<McpStatus | null>(null);

	const telemetry = useSessionMetaStore((state) => {
		const durable = providerSessionId?.trim() || sessionId;
		const meta = lookupSessionMeta(state.entries, agentId, durable);
		if (meta) return meta.telemetry;
		return providerSessionId
			? lookupSessionMeta(state.entries, agentId, sessionId)?.telemetry
			: undefined;
	});

	useEffect(() => {
		let disposed = false;
		const refresh = () => {
			void mcpGetStatus()
				.then((status) => {
					if (!disposed) setMcp(status);
				})
				.catch(() => {
					// Status is informative only; a failed probe stays silent.
				});
		};
		refresh();
		window.addEventListener("focus", refresh);
		return () => {
			disposed = true;
			window.removeEventListener("focus", refresh);
		};
	}, []);

	const subagents = useMemo(() => collectSubagentsFromLines(lines), [lines]);
	const turn = useMemo(() => lastTurnTelemetry(lines), [lines]);

	// The empty draft has no session to describe; the welcome screen owns it.
	if (sessionId === null && lines.length === 0) return null;

	const show = (id: WorkStatusSectionId) => !hidden.includes(id);
	const visibleSectionCount = WORK_STATUS_SECTIONS.length - hidden.length;

	const used = liveUsage?.used ?? telemetry?.lastContextUsed ?? 0;
	const size = liveUsage?.size ?? telemetry?.lastContextSize ?? 0;
	const hasContext = size > 0;
	const contextPercent = hasContext ? Math.min(100, (used / size) * 100) : 0;
	const totalCost = formatCostUsd(
		telemetry?.totalCostAmount,
		telemetry?.costCurrency,
	);
	const cacheHit =
		computeCacheHitPercent(
			telemetry?.totalInputTokens,
			telemetry?.totalCachedReadTokens,
		) ??
		computeCacheHitPercent(
			telemetry?.lastInputTokens,
			telemetry?.lastCachedReadTokens,
		);
	const turnElapsed = formatDurationMs(
		turn?.elapsedMs ?? telemetry?.lastElapsedMs,
	);
	const turnLlm = formatDurationMs(turn?.llmMs ?? telemetry?.lastLlmMs);
	const turnTool = formatDurationMs(turn?.toolMs ?? telemetry?.lastToolMs);
	const turnTtft = formatDurationMs(turn?.ttftMs ?? telemetry?.lastTtftMs);
	const requestElapsed = turn?.elapsedMs ?? telemetry?.lastElapsedMs ?? null;
	const requestTokens =
		(turn?.outputTokens ?? telemetry?.lastOutputTokens ?? 0) +
		(turn?.thoughtTokens ?? telemetry?.lastThoughtTokens ?? 0);
	const requestRate =
		requestElapsed && requestElapsed > 0 && requestTokens > 0
			? formatTps((requestTokens / requestElapsed) * 1000)
			: null;
	const turnCount = telemetry?.turnCount ?? 0;
	const runningSubagents = subagents.filter(
		(item) => item.status === "pending" || item.status === "in_progress",
	).length;
	const vaultName = lastPathSegment(vaultPath);

	const mcpLabel =
		mcp === null
			? "—"
			: mcp.listening
				? t("workStatus.mcpRunning")
				: mcp.enabled
					? t("workStatus.mcpStarting")
					: t("workStatus.mcpOff");

	return (
		<aside
			data-agent-work-status
			aria-label={t("workStatus.title")}
			className={cn("flex w-80 shrink-0 flex-col py-2 pr-2", className)}
		>
			<div className="flex max-h-full min-h-0 flex-col overflow-hidden rounded-[1.25rem] bg-card shadow-overlay ring-1 ring-foreground/[0.07]">
				<div className="flex items-center justify-between gap-2 border-b border-foreground/[0.06] px-4 pt-3 pb-2.5">
					<div className="flex min-w-0 items-center gap-1.5">
						<Activity
							className="size-3.5 shrink-0 text-muted-foreground/70"
							aria-hidden
						/>
						<span className="truncate text-[0.6875rem] font-semibold tracking-[0.01em] text-muted-foreground">
							{t("workStatus.title")}
						</span>
						{running ? (
							<span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-brand/12 px-1.5 py-px text-[0.625rem] font-medium leading-4 text-brand">
								<span className="relative flex size-1.5">
									<span className="absolute inline-flex size-full animate-ping rounded-full bg-brand/50 motion-reduce:hidden" />
									<span className="relative inline-flex size-1.5 rounded-full bg-brand" />
								</span>
								{t("workStatus.running")}
							</span>
						) : null}
					</div>
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<button
								type="button"
								aria-label={t("workStatus.chooseSections")}
								title={t("workStatus.chooseSections")}
								className="apple-press -mr-1.5 flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
							>
								<SlidersHorizontal className="size-3.5" />
							</button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" sideOffset={6} className="w-44">
							<DropdownMenuLabel>
								{t("workStatus.chooseSections")}
							</DropdownMenuLabel>
							{WORK_STATUS_SECTIONS.map((section) => (
								<DropdownMenuCheckboxItem
									key={section.id}
									checked={!hidden.includes(section.id)}
									onCheckedChange={() =>
										workStatusPrefsStore.getState().toggleSection(section.id)
									}
									// Keep the menu open while several blocks are toggled.
									onSelect={(event) => event.preventDefault()}
								>
									{t(section.labelKey)}
								</DropdownMenuCheckboxItem>
							))}
							{hidden.length > 0 ? (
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
							) : null}
							<DropdownMenuSeparator />
							<DropdownMenuItem
								onSelect={() => workStatusPrefsStore.getState().hideCard()}
							>
								{t("workStatus.hideCard")}
							</DropdownMenuItem>
						</DropdownMenuContent>
					</DropdownMenu>
				</div>

				<div className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-4 pt-3 pb-4">
					{show("usage") ? (
						<WorkStatusSection
							id="usage"
							icon={Gauge}
							title={t("workStatus.section.usage")}
							value={totalCost ?? "—"}
						>
							{modelName ? (
								<WorkStatusRow
									label={t("workStatus.model")}
									value={modelName}
								/>
							) : null}
							<WorkStatusRow
								label={t("workStatus.context")}
								title={
									hasContext
										? `${formatCompactTokens(used)} / ${formatCompactTokens(size)}`
										: undefined
								}
								value={
									hasContext ? (
										<span className="inline-flex items-center gap-1.5">
											<ContextDonutRing percent={contextPercent} />
											<span>{formatPercent(contextPercent)}</span>
										</span>
									) : (
										"—"
									)
								}
							/>
							<div className="grid grid-cols-[1fr_auto_auto] items-center gap-x-3 gap-y-1 pt-1 text-xs leading-5 tabular-nums">
								<span className="text-muted-foreground">
									{t("workStatus.tokensInOut")}
								</span>
								<span className="text-right font-medium text-foreground/90">
									{telemetry
										? formatCompactTokens(telemetry.totalInputTokens)
										: "—"}
									<span aria-hidden className="ml-1 text-muted-foreground/60">
										↑
									</span>
								</span>
								<span className="text-right font-medium text-foreground/90">
									{telemetry
										? formatCompactTokens(telemetry.totalOutputTokens)
										: "—"}
									<span aria-hidden className="ml-1 text-muted-foreground/60">
										↓
									</span>
								</span>
								<span className="text-muted-foreground">
									{t("workStatus.tokensCache")}
								</span>
								<span className="text-right font-medium text-foreground/90">
									{telemetry
										? formatCompactTokens(telemetry.totalCachedReadTokens)
										: "—"}
									<span aria-hidden className="ml-1 text-muted-foreground/60">
										↑
									</span>
								</span>
								<span className="text-right font-medium text-foreground/90">
									{telemetry
										? formatCompactTokens(telemetry.totalCachedWriteTokens)
										: "—"}
									<span aria-hidden className="ml-1 text-muted-foreground/60">
										↓
									</span>
								</span>
							</div>
						</WorkStatusSection>
					) : null}

					{show("project") ? (
						<WorkStatusSection
							id="project"
							icon={Folder}
							title={t("workStatus.section.project")}
							value={vaultName ?? t("workStatus.noVault")}
						>
							{vaultPath ? (
								<p
									className="truncate text-[0.6875rem] leading-5 text-muted-foreground/75"
									title={vaultPath}
								>
									{vaultPath}
								</p>
							) : null}
						</WorkStatusSection>
					) : null}

					{show("turns") ? (
						<WorkStatusSection
							id="turns"
							icon={ChartNoAxesColumn}
							title={t("workStatus.section.turns")}
						>
							<WorkStatusRow
								label={t("workStatus.elapsed")}
								value={turnElapsed ?? "—"}
							/>
							<WorkStatusRow
								label={t("workStatus.llmTime")}
								value={turnLlm ?? "—"}
							/>
							<WorkStatusRow
								label={t("workStatus.toolTime")}
								value={turnTool ?? "—"}
							/>
							<WorkStatusRow
								label={t("workStatus.avgTtft")}
								value={turnTtft ?? "—"}
							/>
							<WorkStatusRow
								label={t("workStatus.avgFirstOutput")}
								value={turnTtft ?? "—"}
							/>
							<WorkStatusRow
								label={t("workStatus.steps")}
								value={turnCount > 0 ? String(turnCount) : "—"}
							/>
							<WorkStatusRow
								label={t("workStatus.requestRate")}
								value={requestRate ?? "—"}
							/>
							<WorkStatusRow
								label={t("workStatus.cacheHitRate")}
								value={cacheHit != null ? `${cacheHit}%` : "—"}
							/>
						</WorkStatusSection>
					) : null}

					{show("subagents") ? (
						<WorkStatusSection
							id="subagents"
							icon={Bot}
							title={t("workStatus.section.subagents")}
							value={
								subagents.length > 0
									? `${runningSubagents}/${subagents.length}`
									: undefined
							}
						>
							{subagents.length === 0 ? (
								<EmptyRow>{t("workStatus.noSubagents")}</EmptyRow>
							) : (
								subagents.map((tool) => (
									<SubagentRow
										key={tool.id}
										tool={tool}
										onOpen={onOpenChildSession}
									/>
								))
							)}
						</WorkStatusSection>
					) : null}

					{show("mcp") ? (
						<WorkStatusSection
							id="mcp"
							icon={Plug}
							title={t("workStatus.section.mcp")}
							value={mcpLabel}
						>
							{mcp?.enabled ? (
								<WorkStatusRow
									label={t("workStatus.port")}
									value={String(mcp.port)}
								/>
							) : null}
							{mcp?.url ? (
								<WorkStatusRow
									label={t("workStatus.address")}
									value={mcp.url}
									title={mcp.url}
								/>
							) : null}
							{mcp?.lastError ? (
								<p
									className="truncate text-[0.6875rem] text-destructive"
									title={mcp.lastError}
								>
									{t("workStatus.mcpError")}
								</p>
							) : null}
						</WorkStatusSection>
					) : null}

					{visibleSectionCount === 0 ? (
						<p className="px-1 py-4 text-center text-xs text-muted-foreground">
							{t("workStatus.empty")}
						</p>
					) : null}
				</div>
			</div>
		</aside>
	);
});
