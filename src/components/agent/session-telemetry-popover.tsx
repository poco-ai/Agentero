import { useSessionMetaStore } from "@/hooks/use-app-stores";
/**
 * Progressive-disclosure Session Context + Cost + TPS + Token Breakdown widget.
 *
 * Apple-design craft:
 *  - Translucent frosted popover (`apple-glass-popover`, concentric `rounded-2xl` / `rounded-xl`)
 *  - Sliding segmented control thumb for Session vs Last Turn (`motion-17`)
 *  - Size-specific optical typography + `tabular-nums` alignment
 *  - Semantic color restraint (`--muted-foreground`, `--warning`, `--destructive`, `--success`)
 */

import { Activity, Clock, Cpu, Database, Gauge, Sparkles } from "lucide-react";
import { memo, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { Progress } from "@/components/ui/progress";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import {
	agentReasoningFromParts,
	agentTextFromParts,
	type ChatLine,
} from "@/lib/agent/chat-state";
import {
	computeCacheHitPercent,
	formatCompactTokens,
	formatCostUsd,
	formatDurationMs,
	formatTps,
	lookupSessionMeta,
	type SessionTelemetrySummary,
} from "@/lib/agent/session-meta-store";
import { cn } from "@/lib/core/utils";

const RING_RADIUS = 6.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function contextToneClass(percent: number): string {
	if (percent >= 85) return "text-destructive";
	if (percent >= 70) return "text-warning";
	return "text-muted-foreground";
}

export function ContextDonutRing({
	percent,
	className,
}: {
	percent: number;
	className?: string;
}) {
	const clamped = Math.max(0, Math.min(100, percent));
	const offset = RING_CIRCUMFERENCE * (1 - clamped / 100);
	return (
		<svg
			aria-hidden="true"
			viewBox="0 0 18 18"
			className={cn(
				"size-4 shrink-0 -rotate-90",
				contextToneClass(clamped),
				className,
			)}
		>
			<circle
				cx="9"
				cy="9"
				r={RING_RADIUS}
				fill="none"
				stroke="currentColor"
				strokeOpacity="0.18"
				strokeWidth="2"
			/>
			<circle
				cx="9"
				cy="9"
				r={RING_RADIUS}
				fill="none"
				stroke="currentColor"
				strokeWidth="2"
				strokeLinecap="round"
				strokeDasharray={RING_CIRCUMFERENCE}
				strokeDashoffset={offset}
				className="transition-[stroke-dashoffset] duration-(--motion-duration-normal) ease-(--motion-ease-out) motion-reduce:transition-none"
			/>
		</svg>
	);
}

type ContextSegments = {
	userPct: number;
	assistantPct: number;
	toolsPct: number;
	otherPct: number;
};

function estimateContextSegments(
	lines: ChatLine[],
	usedTokens: number,
): ContextSegments | null {
	if (usedTokens <= 0) return null;
	let userChars = 0;
	let assistantChars = 0;
	let toolChars = 0;
	for (const line of lines) {
		if (line.kind === "user") {
			userChars += line.text.length;
		} else if (line.kind === "agent") {
			assistantChars +=
				agentTextFromParts(line.parts).length +
				agentReasoningFromParts(line.parts).length;
			for (const part of line.parts) {
				if (part.type === "tool") {
					toolChars +=
						part.tool.title.length +
						(part.tool.input ? JSON.stringify(part.tool.input).length : 0) +
						(part.tool.output ? JSON.stringify(part.tool.output).length : 0);
				}
			}
		}
	}
	const userEst = Math.round(userChars / 4);
	const assistantEst = Math.round(assistantChars / 4);
	const toolEst = Math.round(toolChars / 4);
	const estimated = userEst + assistantEst + toolEst;
	const denom = Math.max(usedTokens, estimated, 1);
	const otherEst = Math.max(0, denom - estimated);
	return {
		userPct: (userEst / denom) * 100,
		assistantPct: (assistantEst / denom) * 100,
		toolsPct: (toolEst / denom) * 100,
		otherPct: (otherEst / denom) * 100,
	};
}

function MetricRow({
	icon,
	label,
	value,
	highlight,
}: {
	icon?: React.ReactNode;
	label: string;
	value: string;
	highlight?: "success" | "warning" | "default";
}) {
	return (
		<div className="flex items-center justify-between gap-2 py-0.5 text-xs">
			<span className="flex items-center gap-1.5 text-muted-foreground">
				{icon}
				<span>{label}</span>
			</span>
			<span
				className={cn(
					"font-medium tabular-nums tracking-[-0.006em]",
					highlight === "success"
						? "text-success"
						: highlight === "warning"
							? "text-warning"
							: "text-foreground",
				)}
			>
				{value}
			</span>
		</div>
	);
}

function TokenCell({ label, value }: { label: string; value: number | null }) {
	return (
		<div className="rounded-xl bg-foreground/[0.04] px-2.5 py-2 ring-1 ring-inset ring-foreground/[0.04]">
			<div className="text-caption tracking-label text-muted-foreground">
				{label}
			</div>
			<div className="mt-0.5 text-sm font-medium tabular-nums tracking-[-0.01em] text-foreground">
				{formatCompactTokens(value)}
			</div>
		</div>
	);
}

export type SessionTelemetryPopoverProps = {
	agentId: string | null;
	sessionId: string | null;
	providerSessionId?: string | null;
	liveUsage: { used: number; size: number } | null;
	lines?: ChatLine[];
	compact?: boolean;
	running?: boolean;
	className?: string;
};

export const SessionTelemetryPopover = memo(function SessionTelemetryPopover({
	agentId,
	sessionId,
	providerSessionId,
	liveUsage,
	lines = [],
	compact = false,
	running = false,
	className,
}: SessionTelemetryPopoverProps) {
	const { t } = useTranslation("agent");
	const [tokenScope, setTokenScope] = useState<"session" | "last">("session");
	const [open, setOpen] = useState(false);

	const telemetry: SessionTelemetrySummary | undefined = useSessionMetaStore(
		(state) => {
			const durable = providerSessionId?.trim() || sessionId;
			return (
				lookupSessionMeta(state.entries, agentId, durable)?.telemetry ??
				(durable !== sessionId
					? lookupSessionMeta(state.entries, agentId, sessionId)?.telemetry
					: undefined)
			);
		},
	);

	const used = liveUsage?.used ?? telemetry?.lastContextUsed ?? 0;
	const size = liveUsage?.size ?? telemetry?.lastContextSize ?? 0;
	const hasContext = size > 0;
	const percent = hasContext ? Math.min(100, (used / size) * 100) : 0;
	const costLabel = formatCostUsd(
		telemetry?.totalCostAmount,
		telemetry?.costCurrency,
	);
	const tpsLabel = formatTps(telemetry?.lastTps);
	const elapsedLabel = formatDurationMs(telemetry?.lastElapsedMs);
	const llmLabel = formatDurationMs(telemetry?.lastLlmMs);
	const toolLabel = formatDurationMs(telemetry?.lastToolMs);
	const ttftLabel = formatDurationMs(telemetry?.lastTtftMs);

	const hasAnyData =
		hasContext ||
		Boolean(costLabel) ||
		Boolean(tpsLabel) ||
		(telemetry?.turnCount ?? 0) > 0;

	const segments = useMemo(
		() => (open && hasContext ? estimateContextSegments(lines, used) : null),
		[open, hasContext, lines, used],
	);

	if (!hasAnyData) return null;

	const activeInput =
		tokenScope === "last"
			? (telemetry?.lastInputTokens ?? null)
			: (telemetry?.totalInputTokens ?? null);
	const activeOutput =
		tokenScope === "last"
			? (telemetry?.lastOutputTokens ?? null)
			: (telemetry?.totalOutputTokens ?? null);
	const activeThought =
		tokenScope === "last"
			? (telemetry?.lastThoughtTokens ?? null)
			: (telemetry?.totalThoughtTokens ?? null);
	const activeCacheRead =
		tokenScope === "last"
			? (telemetry?.lastCachedReadTokens ?? null)
			: (telemetry?.totalCachedReadTokens ?? null);
	const activeCacheWrite =
		tokenScope === "last"
			? (telemetry?.lastCachedWriteTokens ?? null)
			: (telemetry?.totalCachedWriteTokens ?? null);
	const cacheHit = computeCacheHitPercent(activeInput, activeCacheRead);

	return (
		<Popover open={open} onOpenChange={setOpen}>
			<Tooltip>
				<TooltipTrigger asChild>
					<PopoverTrigger asChild>
						<button
							type="button"
							aria-label={t("telemetry.title")}
							className={cn(
								"apple-press inline-flex h-7 items-center gap-1.5 rounded-full px-2 text-xs text-muted-foreground outline-none",
								"hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring",
								"data-[state=open]:bg-foreground/[0.08] data-[state=open]:text-foreground",
								className,
							)}
						>
							{hasContext ? (
								<>
									<ContextDonutRing percent={percent} />
									<span
										className={cn(
											"tabular-nums font-medium",
											percent >= 70 && contextToneClass(percent),
										)}
									>
										{percent >= 10
											? `${Math.round(percent)}%`
											: `${percent.toFixed(1)}%`}
									</span>
								</>
							) : (
								<Gauge className="size-3.5 shrink-0" />
							)}
							{!compact && tpsLabel ? (
								<span className="hidden tabular-nums text-muted-foreground/85 sm:inline">
									· {running ? `${t("telemetry.prev")} ` : ""}
									{tpsLabel}
								</span>
							) : null}
							{!compact && costLabel ? (
								<span className="hidden tabular-nums text-muted-foreground/85 md:inline">
									· {costLabel}
								</span>
							) : null}
						</button>
					</PopoverTrigger>
				</TooltipTrigger>
				<TooltipContent side="bottom" className="text-xs tabular-nums">
					<div className="flex flex-col gap-0.5">
						{!hasContext && !tpsLabel && !costLabel ? (
							<span>{t("telemetry.title")}</span>
						) : null}
						{hasContext ? (
							<span>
								{t("telemetry.context")}: {formatCompactTokens(used)} /{" "}
								{formatCompactTokens(size)} ({percent.toFixed(1)}%)
							</span>
						) : null}
						{tpsLabel ? (
							<span>
								{t("telemetry.speed")}: {tpsLabel}
								{elapsedLabel ? ` · ${elapsedLabel}` : ""}
							</span>
						) : null}
						{costLabel ? (
							<span>
								{t("telemetry.cost")}: {costLabel}
							</span>
						) : null}
					</div>
				</TooltipContent>
			</Tooltip>

			<PopoverContent
				align="end"
				sideOffset={8}
				className="apple-glass-popover w-84 space-y-3.5 rounded-2xl border-foreground/[0.08] p-4"
			>
				{/* Header */}
				<div className="flex items-center justify-between gap-2">
					<div className="flex items-center gap-1.5 text-sm font-medium tracking-[-0.008em] text-foreground">
						<Activity className="size-3.5 text-muted-foreground" />
						<span>{t("telemetry.title")}</span>
					</div>
					{telemetry?.lastModelId ? (
						<span className="max-w-44 truncate rounded-full bg-foreground/[0.06] px-2 py-0.5 text-caption font-medium text-muted-foreground">
							{telemetry.lastModelId}
						</span>
					) : null}
				</div>

				{/* Context Window */}
				{hasContext ? (
					<div className="space-y-2 rounded-xl bg-foreground/[0.03] p-2.5 ring-1 ring-inset ring-foreground/[0.05]">
						<div className="flex items-center justify-between text-xs">
							<span className="text-muted-foreground">
								{t("telemetry.context")}
							</span>
							<span className="tabular-nums font-medium text-foreground">
								{formatCompactTokens(used)} / {formatCompactTokens(size)} (
								{percent.toFixed(1)}%)
							</span>
						</div>
						<Progress value={percent} className="h-1.5 rounded-full" />
						{segments ? (
							<div className="space-y-1.5 pt-0.5">
								<div className="flex h-1.5 w-full gap-px overflow-hidden rounded-full bg-foreground/[0.06]">
									{segments.userPct > 0.5 ? (
										<div
											className="h-full rounded-l-full bg-success/85 transition-[width] duration-200"
											style={{ width: `${segments.userPct}%` }}
										/>
									) : null}
									{segments.assistantPct > 0.5 ? (
										<div
											className="h-full bg-brand/85 transition-[width] duration-200"
											style={{ width: `${segments.assistantPct}%` }}
										/>
									) : null}
									{segments.toolsPct > 0.5 ? (
										<div
											className="h-full bg-warning/85 transition-[width] duration-200"
											style={{ width: `${segments.toolsPct}%` }}
										/>
									) : null}
									{segments.otherPct > 0.5 ? (
										<div
											className="h-full rounded-r-full bg-muted-foreground/25 transition-[width] duration-200"
											style={{ width: `${segments.otherPct}%` }}
										/>
									) : null}
								</div>
								<div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-caption text-muted-foreground tabular-nums">
									<span className="inline-flex items-center gap-1">
										<span className="size-1.5 rounded-full bg-success/85" />
										{t("telemetry.segmentUser")} {Math.round(segments.userPct)}%
									</span>
									<span className="inline-flex items-center gap-1">
										<span className="size-1.5 rounded-full bg-brand/85" />
										{t("telemetry.segmentAssistant")}{" "}
										{Math.round(segments.assistantPct)}%
									</span>
									<span className="inline-flex items-center gap-1">
										<span className="size-1.5 rounded-full bg-warning/85" />
										{t("telemetry.segmentTools")}{" "}
										{Math.round(segments.toolsPct)}%
									</span>
								</div>
							</div>
						) : null}
					</div>
				) : null}

				{/* Performance / Timing */}
				{tpsLabel || elapsedLabel || ttftLabel ? (
					<div className="space-y-1 border-t border-foreground/[0.07] pt-2.5">
						{tpsLabel ? (
							<MetricRow
								icon={<Gauge className="size-3" />}
								label={t("telemetry.speed")}
								value={tpsLabel}
							/>
						) : null}
						{elapsedLabel ? (
							<MetricRow
								icon={<Clock className="size-3" />}
								label={t("telemetry.elapsed")}
								value={elapsedLabel}
							/>
						) : null}
						{llmLabel && toolLabel ? (
							<MetricRow
								icon={<Cpu className="size-3" />}
								label={t("telemetry.llmVsTool")}
								value={`${llmLabel} / ${toolLabel}`}
							/>
						) : null}
						{ttftLabel ? (
							<MetricRow
								icon={<Sparkles className="size-3" />}
								label={t("telemetry.ttft")}
								value={ttftLabel}
							/>
						) : null}
						{costLabel ? (
							<MetricRow
								icon={<Database className="size-3" />}
								label={t("telemetry.cost")}
								value={costLabel}
							/>
						) : null}
					</div>
				) : null}

				{/* Token Figures with sliding macOS segmented switch */}
				{(telemetry?.turnCount ?? 0) > 0 ? (
					<div className="space-y-2.5 border-t border-foreground/[0.07] pt-3">
						<div className="flex items-center justify-between">
							<span className="text-caption font-medium tracking-label text-muted-foreground">
								{t("telemetry.tokens")}
							</span>
							<div className="relative grid grid-cols-2 rounded-lg bg-foreground/[0.06] p-0.5 text-caption">
								<span
									aria-hidden
									className={cn(
										"pointer-events-none absolute top-0.5 bottom-0.5 left-0.5 w-[calc(50%-2px)] rounded-item bg-background shadow-raised transition-transform duration-(--motion-duration-fast) ease-(--motion-ease-out) motion-reduce:transition-none",
										tokenScope === "last" && "translate-x-full",
									)}
								/>
								<button
									type="button"
									onClick={() => setTokenScope("session")}
									className={cn(
										"relative z-10 rounded-item px-2.5 py-0.5 font-medium transition-colors duration-(--motion-duration-micro)",
										tokenScope === "session"
											? "text-foreground"
											: "text-muted-foreground hover:text-foreground",
									)}
								>
									{t("telemetry.scopeSession")}
								</button>
								<button
									type="button"
									onClick={() => setTokenScope("last")}
									className={cn(
										"relative z-10 rounded-[6px] px-2.5 py-0.5 font-medium transition-colors duration-100",
										tokenScope === "last"
											? "text-foreground"
											: "text-muted-foreground hover:text-foreground",
									)}
								>
									{t("telemetry.scopeLast")}
								</button>
							</div>
						</div>
						<div className="grid grid-cols-3 gap-1.5">
							<TokenCell label={t("telemetry.input")} value={activeInput} />
							<TokenCell label={t("telemetry.output")} value={activeOutput} />
							<TokenCell
								label={t("telemetry.reasoning")}
								value={activeThought}
							/>
							<TokenCell
								label={t("telemetry.cacheRead")}
								value={activeCacheRead}
							/>
							<TokenCell
								label={t("telemetry.cacheWrite")}
								value={activeCacheWrite}
							/>
							<div className="rounded-xl bg-foreground/[0.04] px-2.5 py-2 ring-1 ring-inset ring-foreground/[0.04]">
								<div className="text-caption tracking-label text-muted-foreground">
									{t("telemetry.cacheHit")}
								</div>
								<div
									className={cn(
										"mt-0.5 text-sm font-medium tabular-nums tracking-[-0.01em]",
										cacheHit != null && cacheHit >= 50
											? "text-success"
											: "text-foreground",
									)}
								>
									{cacheHit != null ? `${cacheHit}%` : "—"}
								</div>
							</div>
						</div>
					</div>
				) : null}
			</PopoverContent>
		</Popover>
	);
});
