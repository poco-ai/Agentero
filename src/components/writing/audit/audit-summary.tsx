import {
	Check,
	CircleAlert,
	CircleCheck,
	CircleDashed,
	CircleSlash,
	Copy,
	LoaderCircle,
	RotateCcw,
	ShieldCheck,
	TriangleAlert,
	X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { QuietIconButton } from "@/components/shared/quiet-icon-button";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import type { JobSnapshot } from "@/generated/bindings";
import { cn } from "@/lib/core/utils";
import { requestJobCancel } from "@/lib/jobs/job-center";
import type { CitationCheckSidecar } from "@/lib/writing/citation-audit";

/** Keyboard focus ring for bare interactive controls inside the audit pane. */
export const AUDIT_FOCUS_RING =
	"rounded-md outline-none focus-visible:ring-1 focus-visible:ring-ring";

export type CheckStatusFilter =
	| "all"
	| "minor"
	| "major"
	| "error"
	| "unchecked";

type BarSegment = {
	key: string;
	count: number;
	colorClass: string;
};

/** Thin proportional stacked bar communicating audit health at a glance. */
function SegmentedHealthBar({
	total,
	segments,
}: {
	total: number;
	segments: readonly BarSegment[];
}) {
	if (total <= 0) return null;
	const active = segments.filter((s) => s.count > 0);
	return (
		<div
			className="flex h-1.5 w-full gap-0.5 overflow-hidden rounded-full bg-muted/80"
			aria-hidden
		>
			{active.map((segment) => (
				<div
					key={segment.key}
					className={cn(
						"h-full rounded-full transition-[width] duration-300 ease-out",
						segment.colorClass,
					)}
					style={{ width: `${(segment.count / total) * 100}%` }}
				/>
			))}
		</div>
	);
}

function useFlashFlag(durationMs: number): [boolean, () => void] {
	const [active, setActive] = useState(false);
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(
		() => () => {
			if (timerRef.current) clearTimeout(timerRef.current);
		},
		[],
	);
	const trigger = () => {
		setActive(true);
		if (timerRef.current) clearTimeout(timerRef.current);
		timerRef.current = setTimeout(() => {
			timerRef.current = null;
			setActive(false);
		}, durationMs);
	};
	return [active, trigger];
}

/** Compact launcher shown before the bibliography has been checked. */
export function AuditLauncherCard({
	checking,
	standaloneBib = false,
	onRunCheck,
}: {
	checking: boolean;
	standaloneBib?: boolean;
	onRunCheck: () => void;
}) {
	const { t } = useTranslation("citationAudit");
	return (
		<div className="apple-card-surface mx-2 mt-2 p-2.5">
			<div className="flex items-start gap-2">
				<div className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-brand-surface text-brand-ink">
					<ShieldCheck className="size-4" aria-hidden />
				</div>
				<div className="min-w-0 flex-1">
					<p className="font-medium text-xs text-foreground">
						{t("auditTitle")}
					</p>
					<p className="mt-0.5 text-caption leading-snug text-muted-foreground">
						{standaloneBib ? t("standaloneBibSubtitle") : t("auditSubtitle")}
					</p>
				</div>
			</div>
			<div className="mt-2">
				<Button
					type="button"
					size="sm"
					variant="secondary"
					className="h-7 w-full gap-1.5 text-xs"
					disabled={checking}
					onClick={onRunCheck}
				>
					{checking ? (
						<LoaderCircle className="size-3.5 animate-spin" aria-hidden />
					) : (
						<ShieldCheck className="size-3.5" aria-hidden />
					)}
					{t("auditStart")}
				</Button>
			</div>
		</div>
	);
}

/** Progress and cancel strip for an active bibliography check job. */
export function AuditProgressStrip({
	job,
	label,
}: {
	job: JobSnapshot;
	label: string;
}) {
	const { t } = useTranslation("citationAudit");
	const percent =
		typeof job.progress === "number" ? Math.round(job.progress) : null;
	const cancelling = job.phase === "cancelling";
	const text = cancelling ? t("cancelling") : label;
	return (
		<div
			className="mx-2 mt-2 rounded-card border border-brand-border bg-brand-surface px-2.5 py-2"
			role="status"
			aria-live="polite"
			aria-label={text}
		>
			<div className="flex items-center gap-1.5 text-caption leading-4">
				<LoaderCircle
					className="size-3 shrink-0 animate-spin text-brand-ink"
					aria-hidden
				/>
				<span className="truncate font-medium text-foreground/90">{text}</span>
				{percent != null ? (
					<span className="ml-auto font-medium tabular-nums text-brand-ink">
						{percent}%
					</span>
				) : null}
				<button
					type="button"
					className={cn(
						AUDIT_FOCUS_RING,
						"shrink-0 px-1 text-muted-foreground transition-colors duration-(--motion-duration-micro) hover:text-foreground disabled:opacity-50",
					)}
					disabled={cancelling}
					onClick={() => requestJobCancel(job.id)}
				>
					{t("cancelRun")}
				</button>
			</div>
			<Progress
				value={percent ?? undefined}
				aria-label={text}
				className={cn(
					"mt-1.5 h-1.5",
					percent == null && "animate-pulse opacity-70",
				)}
			/>
		</div>
	);
}

/** Unified panel header with audit stats, health bar, actions, and issue filters. */
export function ReferenceAuditSummaryHeader({
	summary,
	totalCitations,
	visibleCount,
	active,
	checkedAt,
	retryableFailedCount,
	running,
	onSelect,
	onRecheck,
	onRetryFailed,
	onExportReport,
}: {
	summary: CitationCheckSidecar["summary"];
	totalCitations: number;
	visibleCount: number;
	active: CheckStatusFilter;
	checkedAt: string;
	/** Count of actual retryable lookup failures (excludes unconfirmed author/year mismatches). */
	retryableFailedCount: number;
	running: boolean;
	onSelect: (next: CheckStatusFilter) => void;
	onRecheck: () => void;
	onRetryFailed: () => void;
	onExportReport: () => Promise<boolean>;
}) {
	const { t } = useTranslation("citationAudit");
	const [exported, flashExported] = useFlashFlag(1600);

	const total = Math.max(totalCitations, summary.total);
	const unchecked = Math.max(
		0,
		total - summary.verified - summary.minor - summary.major - summary.failed,
	);
	const allVerified = total > 0 && summary.verified === total;

	const chips: {
		id: Exclude<CheckStatusFilter, "all">;
		count: number;
		icon: typeof CircleCheck;
		iconClass: string;
		activeClass: string;
		label: string;
		tooltip?: string;
	}[] = [
		{
			id: "major",
			count: summary.major,
			icon: CircleSlash,
			iconClass: "text-destructive-ink",
			activeClass:
				"border-destructive-border bg-destructive-surface text-destructive-ink",
			label: t("checkStatus.major", { count: summary.major }),
			tooltip: t("checkFlag.major"),
		},
		{
			id: "minor",
			count: summary.minor,
			icon: TriangleAlert,
			iconClass: "text-warning-ink",
			activeClass: "border-warning-border bg-warning-surface text-warning-ink",
			label: t("checkStatus.minor", { count: summary.minor }),
			tooltip: t("checkFlag.minor"),
		},
		{
			id: "error",
			count: summary.failed,
			icon: CircleAlert,
			iconClass: "text-warning-ink",
			activeClass: "border-warning-border bg-warning-surface text-warning-ink",
			label: t("checkFailedCount", { count: summary.failed }),
		},
		{
			id: "unchecked",
			count: unchecked,
			icon: CircleDashed,
			iconClass: "text-muted-foreground",
			activeClass: "border-(--hairline-strong) bg-muted text-foreground",
			label: t("checkUnchecked", { count: unchecked }),
		},
	];
	const filterable = chips.filter((chip) => chip.count > 0);
	const activeHidden =
		active !== "all" && !filterable.some((chip) => chip.id === active);

	return (
		<div className="shrink-0 border-(--hairline) border-b">
			<TooltipProvider delayDuration={250}>
				<div className="flex min-h-9 items-center gap-1.5 px-2.5 py-1.5">
					<div className="flex min-w-0 flex-1 flex-wrap items-center gap-1 text-caption leading-4">
						{filterable.length > 0 || active !== "all" ? (
							<>
								{filterable.map(
									({
										id,
										icon: Icon,
										iconClass,
										activeClass,
										label,
										tooltip,
									}) => {
										const isActive = active === id;
										const button = (
											<button
												key={id}
												type="button"
												aria-pressed={isActive}
												className={cn(
													AUDIT_FOCUS_RING,
													"inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 font-medium tabular-nums transition-colors duration-(--motion-duration-micro)",
													isActive
														? activeClass
														: "border-(--hairline) bg-background/50 text-muted-foreground hover:border-(--hairline-strong) hover:text-foreground",
												)}
												onClick={() => onSelect(isActive ? "all" : id)}
											>
												<Icon
													className={cn(
														"size-3 shrink-0",
														!isActive && iconClass,
													)}
													aria-hidden
												/>
												{label}
											</button>
										);
										if (!tooltip) return button;
										return (
											<Tooltip key={id}>
												<TooltipTrigger asChild>{button}</TooltipTrigger>
												<TooltipContent side="bottom">{tooltip}</TooltipContent>
											</Tooltip>
										);
									},
								)}
								{activeHidden ? (
									<button
										type="button"
										className={cn(
											AUDIT_FOCUS_RING,
											"inline-flex items-center gap-0.5 px-1.5 py-0.5 text-micro text-muted-foreground hover:text-foreground",
										)}
										onClick={() => onSelect("all")}
									>
										<span className="tabular-nums">
											{t("checkVisible", {
												count: visibleCount,
												total,
											})}
										</span>
										<X className="size-3" aria-hidden />
									</button>
								) : null}
							</>
						) : allVerified ? (
							<span className="inline-flex min-w-0 items-center gap-1.5 text-xs font-medium tabular-nums text-foreground">
								<CircleCheck
									className="size-3.5 shrink-0 text-success-ink"
									aria-hidden
								/>
								<span className="truncate">
									{t("checkAllVerified", { count: total })}
								</span>
							</span>
						) : null}
					</div>
					<span className="ml-auto flex shrink-0 items-center gap-0.5">
						{checkedAt ? (
							<span className="mr-1 whitespace-nowrap text-micro text-muted-foreground">
								{checkedAt}
							</span>
						) : null}
						<Tooltip>
							<TooltipTrigger asChild>
								<QuietIconButton
									aria-label={t("auditExport")}
									onClick={() => {
										void onExportReport().then((ok) => {
											if (ok) flashExported();
										});
									}}
								>
									{exported ? (
										<Check className="size-3.5 text-success-ink" aria-hidden />
									) : (
										<Copy className="size-3.5" aria-hidden />
									)}
								</QuietIconButton>
							</TooltipTrigger>
							<TooltipContent side="bottom">
								{exported ? t("auditExportDone") : t("auditExport")}
							</TooltipContent>
						</Tooltip>
						<Tooltip>
							<TooltipTrigger asChild>
								<QuietIconButton
									aria-label={t("check")}
									disabled={running}
									onClick={onRecheck}
								>
									<RotateCcw
										className={cn("size-3.5", running && "animate-spin")}
										aria-hidden
									/>
								</QuietIconButton>
							</TooltipTrigger>
							<TooltipContent side="bottom" className="max-w-64 text-xs">
								{t("checkTooltip")}
							</TooltipContent>
						</Tooltip>
					</span>
				</div>
			</TooltipProvider>

			<div className="px-2.5 pb-2">
				<SegmentedHealthBar
					total={total}
					segments={[
						{
							key: "verified",
							count: summary.verified,
							colorClass: "bg-success",
						},
						{
							key: "minor",
							count: summary.minor,
							colorClass: "bg-warning",
						},
						{
							key: "major",
							count: summary.major,
							colorClass: "bg-destructive",
						},
						{
							key: "failed",
							count: summary.failed + unchecked,
							colorClass: "bg-muted-foreground/35",
						},
					]}
				/>
			</div>

			{retryableFailedCount > 0 ? (
				<div className="mx-2.5 mb-2 flex items-center justify-between gap-2 rounded-lg border border-warning-border bg-warning-surface px-2 py-1.5 text-caption leading-4 text-warning-ink">
					<span className="truncate">{t("checkRetryHint")}</span>
					<button
						type="button"
						disabled={running}
						className={cn(
							AUDIT_FOCUS_RING,
							"inline-flex shrink-0 items-center gap-1 font-medium underline-offset-2 hover:underline disabled:opacity-50",
						)}
						onClick={onRetryFailed}
					>
						<RotateCcw className="size-3" aria-hidden />
						{t("checkRetryFailed")}
					</button>
				</div>
			) : null}
		</div>
	);
}
