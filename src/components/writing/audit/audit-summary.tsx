import {
	Check,
	CircleAlert,
	CircleCheck,
	CircleDashed,
	CircleHelp,
	CircleSlash,
	CircleX,
	Copy,
	FileQuestion,
	LoaderCircle,
	Lock,
	MessageSquareCheck,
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
import type {
	CitationCheckSidecar,
	CitationClaimEntry,
} from "@/lib/writing/citation-audit";

/** Keyboard focus ring for bare interactive controls inside the audit pane. */
export const AUDIT_FOCUS_RING =
	"rounded-md outline-none focus-visible:ring-1 focus-visible:ring-ring";

export type CheckStatusFilter =
	| "all"
	| "verified"
	| "minor"
	| "major"
	| "error"
	| "unchecked";

export type ClaimVerdict = CitationClaimEntry["verdict"];

/** Verdict filter chips ordered to surface actionable issues first. */
export const CLAIM_VERDICT_ORDER: readonly ClaimVerdict[] = [
	"contradicted",
	"inconclusive",
	"paywalled",
	"no-text",
	"error",
	"supported",
] as const;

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

/** Compact launcher shown when bibliography entries have not been checked yet. */
export function AuditLauncherCard({
	checking,
	claimChecking,
	standaloneBib = false,
	onRunCheck,
	onRunClaims,
}: {
	checking: boolean;
	claimChecking: boolean;
	standaloneBib?: boolean;
	onRunCheck: () => void;
	onRunClaims: () => void;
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
			<div className="mt-2 flex items-center gap-1.5">
				<Button
					type="button"
					size="sm"
					variant="secondary"
					className="h-7 flex-1 gap-1.5 text-xs"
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
				{!standaloneBib ? (
					<Button
						type="button"
						size="sm"
						variant="ghost"
						className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
						disabled={claimChecking}
						onClick={onRunClaims}
					>
						<MessageSquareCheck className="size-3.5" aria-hidden />
						{t("claims")}
					</Button>
				) : null}
			</div>
		</div>
	);
}

/** Progress and cancel strip for an active Tier-1 or Tier-2 audit job. */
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

/** Tier-1 bibliography health dashboard + verdict filter pills. */
export function ReferenceAuditSummaryCard({
	summary,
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
	visibleCount: number;
	active: CheckStatusFilter;
	checkedAt: string;
	/** Count of actual retryable lookup failures (excludes unconfirmed author mismatches). */
	retryableFailedCount: number;
	running: boolean;
	onSelect: (next: CheckStatusFilter) => void;
	onRecheck: () => void;
	onRetryFailed: () => void;
	onExportReport: () => Promise<boolean>;
}) {
	const { t } = useTranslation("citationAudit");
	const [exported, flashExported] = useFlashFlag(1600);

	const unchecked = Math.max(
		0,
		summary.total -
			summary.verified -
			summary.minor -
			summary.major -
			summary.failed,
	);
	const allVerified = summary.total > 0 && summary.verified === summary.total;

	const chips: {
		id: Exclude<CheckStatusFilter, "all">;
		count: number;
		icon: typeof CircleCheck;
		iconClass: string;
		activeClass: string;
		label: string;
	}[] = [
		{
			id: "major",
			count: summary.major,
			icon: CircleSlash,
			iconClass: "text-destructive-ink",
			activeClass:
				"border-destructive-border bg-destructive-surface text-destructive-ink",
			label: t("checkStatus.major", { count: summary.major }),
		},
		{
			id: "minor",
			count: summary.minor,
			icon: TriangleAlert,
			iconClass: "text-warning-ink",
			activeClass: "border-warning-border bg-warning-surface text-warning-ink",
			label: t("checkStatus.minor", { count: summary.minor }),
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
			id: "verified",
			count: summary.verified,
			icon: CircleCheck,
			iconClass: "text-success-ink",
			activeClass: "border-success-border bg-success-surface text-success-ink",
			label: t("checkStatus.verified", { count: summary.verified }),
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

	return (
		<div className="apple-card-surface mx-2 mt-2 p-2.5">
			<div className="flex items-center gap-1.5">
				{allVerified ? (
					<CircleCheck
						className="size-3.5 shrink-0 text-success-ink"
						aria-hidden
					/>
				) : summary.major > 0 ? (
					<CircleSlash
						className="size-3.5 shrink-0 text-destructive-ink"
						aria-hidden
					/>
				) : (
					<ShieldCheck
						className="size-3.5 shrink-0 text-warning-ink"
						aria-hidden
					/>
				)}
				<span className="truncate font-medium text-xs tabular-nums text-foreground">
					{allVerified
						? t("checkAllVerified", { count: summary.total })
						: t("checkVerifiedRatio", {
								verified: summary.verified,
								total: summary.total,
							})}
				</span>
				{checkedAt ? (
					<span className="shrink-0 text-micro text-muted-foreground">
						· {checkedAt}
					</span>
				) : null}
				<span className="ml-auto flex shrink-0 items-center gap-0.5">
					<TooltipProvider delayDuration={250}>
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
										<Check className="size-3 text-success-ink" aria-hidden />
									) : (
										<Copy className="size-3" aria-hidden />
									)}
								</QuietIconButton>
							</TooltipTrigger>
							<TooltipContent side="bottom">
								{exported ? t("auditExportDone") : t("auditExport")}
							</TooltipContent>
						</Tooltip>
					</TooltipProvider>
					<TooltipProvider delayDuration={250}>
						<Tooltip>
							<TooltipTrigger asChild>
								<QuietIconButton
									aria-label={t("check")}
									disabled={running}
									onClick={onRecheck}
								>
									<RotateCcw
										className={cn("size-3", running && "animate-spin")}
										aria-hidden
									/>
								</QuietIconButton>
							</TooltipTrigger>
							<TooltipContent side="bottom">{t("check")}</TooltipContent>
						</Tooltip>
					</TooltipProvider>
				</span>
			</div>

			<div className="mt-2">
				<SegmentedHealthBar
					total={summary.total}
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

			<div className="mt-2 flex flex-wrap items-center gap-1 text-caption leading-4">
				{filterable.map(({ id, icon: Icon, iconClass, activeClass, label }) => {
					const isActive = active === id;
					return (
						<button
							key={id}
							type="button"
							aria-pressed={isActive}
							className={cn(
								AUDIT_FOCUS_RING,
								"inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-medium tabular-nums transition-colors duration-(--motion-duration-micro)",
								isActive
									? activeClass
									: "border-(--hairline) bg-background/50 text-muted-foreground hover:border-(--hairline-strong) hover:text-foreground",
							)}
							onClick={() => onSelect(isActive ? "all" : id)}
						>
							<Icon
								className={cn("size-3 shrink-0", !isActive && iconClass)}
								aria-hidden
							/>
							{label}
						</button>
					);
				})}
				{active !== "all" ? (
					<button
						type="button"
						className={cn(
							AUDIT_FOCUS_RING,
							"ml-auto inline-flex items-center gap-0.5 px-1.5 py-0.5 text-micro text-muted-foreground hover:text-foreground",
						)}
						onClick={() => onSelect("all")}
					>
						<span className="tabular-nums">
							{t("checkVisible", {
								count: visibleCount,
								total: summary.total,
							})}
						</span>
						<X className="size-3" aria-hidden />
					</button>
				) : null}
			</div>

			{retryableFailedCount > 0 ? (
				<div className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-warning-border bg-warning-surface px-2 py-1.5 text-caption leading-4 text-warning-ink">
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

const CLAIM_PILL_STYLE: Record<
	ClaimVerdict,
	{ icon: typeof CircleCheck; iconClass: string; activeClass: string }
> = {
	supported: {
		icon: CircleCheck,
		iconClass: "text-success-ink",
		activeClass: "border-success-border bg-success-surface text-success-ink",
	},
	contradicted: {
		icon: CircleX,
		iconClass: "text-destructive-ink",
		activeClass:
			"border-destructive-border bg-destructive-surface text-destructive-ink",
	},
	inconclusive: {
		icon: CircleHelp,
		iconClass: "text-warning-ink",
		activeClass: "border-warning-border bg-warning-surface text-warning-ink",
	},
	paywalled: {
		icon: Lock,
		iconClass: "text-warning-ink",
		activeClass: "border-warning-border bg-warning-surface text-warning-ink",
	},
	"no-text": {
		icon: FileQuestion,
		iconClass: "text-muted-foreground",
		activeClass: "border-(--hairline-strong) bg-muted text-foreground",
	},
	error: {
		icon: CircleAlert,
		iconClass: "text-muted-foreground",
		activeClass: "border-(--hairline-strong) bg-muted text-foreground",
	},
};

/** Tier-2 claim entailment health card + interactive verdict filters. */
export function ClaimAuditSummaryCard({
	total,
	counts,
	active,
	scopedTitle,
	running,
	onSelect,
	onClearScope,
	onRetryUnsettled,
	onRecheckAll,
	onExportReport,
}: {
	total: number;
	counts: Map<string, number>;
	active: string;
	scopedTitle?: string;
	running: boolean;
	onSelect: (verdict: string) => void;
	onClearScope: () => void;
	onRetryUnsettled: () => void;
	onRecheckAll: () => void;
	onExportReport: () => Promise<boolean>;
}) {
	const { t } = useTranslation("citationAudit");
	const [exported, flashExported] = useFlashFlag(1600);

	const supported = counts.get("supported") ?? 0;
	const contradicted = counts.get("contradicted") ?? 0;
	const inconclusive = counts.get("inconclusive") ?? 0;
	const paywalled = counts.get("paywalled") ?? 0;
	const noText = counts.get("no-text") ?? 0;
	const failed = counts.get("error") ?? 0;
	const unsettledCount = paywalled + noText + failed;

	return (
		<div className="apple-card-surface mb-2 p-2.5">
			{scopedTitle ? (
				<div className="mb-2 flex items-center gap-1.5 rounded-lg border border-brand-border bg-brand-surface px-2 py-1 text-caption leading-4">
					<span className="truncate font-medium text-foreground">
						{t("claimsOnlyCitation", { title: scopedTitle })}
					</span>
					<button
						type="button"
						className={cn(
							AUDIT_FOCUS_RING,
							"ml-auto inline-flex shrink-0 items-center gap-0.5 text-brand-ink hover:underline",
						)}
						onClick={onClearScope}
					>
						{t("checkShowAll")}
						<X className="size-3" aria-hidden />
					</button>
				</div>
			) : null}

			<div className="flex items-center gap-1.5">
				{contradicted > 0 ? (
					<CircleX
						className="size-3.5 shrink-0 text-destructive-ink"
						aria-hidden
					/>
				) : supported === total && total > 0 ? (
					<CircleCheck
						className="size-3.5 shrink-0 text-success-ink"
						aria-hidden
					/>
				) : (
					<MessageSquareCheck
						className="size-3.5 shrink-0 text-brand-ink"
						aria-hidden
					/>
				)}
				<span className="truncate font-medium text-xs tabular-nums text-foreground">
					{t("claimsSupportedRatio", { supported, total })}
				</span>
				<span className="ml-auto flex shrink-0 items-center gap-0.5">
					{unsettledCount > 0 ? (
						<button
							type="button"
							disabled={running}
							className={cn(
								AUDIT_FOCUS_RING,
								"mr-0.5 rounded-md border border-(--hairline) bg-muted/50 px-1.5 py-0.5 text-micro font-medium text-foreground transition-colors duration-(--motion-duration-micro) hover:bg-muted disabled:opacity-50",
							)}
							onClick={onRetryUnsettled}
						>
							{t("claimsRetryMissing")}
						</button>
					) : null}
					<TooltipProvider delayDuration={250}>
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
										<Check className="size-3 text-success-ink" aria-hidden />
									) : (
										<Copy className="size-3" aria-hidden />
									)}
								</QuietIconButton>
							</TooltipTrigger>
							<TooltipContent side="bottom">
								{exported ? t("auditExportDone") : t("auditExport")}
							</TooltipContent>
						</Tooltip>
					</TooltipProvider>
					<TooltipProvider delayDuration={250}>
						<Tooltip>
							<TooltipTrigger asChild>
								<QuietIconButton
									aria-label={t("claimsRecheckAll")}
									disabled={running}
									onClick={onRecheckAll}
								>
									<RotateCcw
										className={cn("size-3", running && "animate-spin")}
										aria-hidden
									/>
								</QuietIconButton>
							</TooltipTrigger>
							<TooltipContent side="bottom">
								{t("claimsRecheckAll")}
							</TooltipContent>
						</Tooltip>
					</TooltipProvider>
				</span>
			</div>

			<div className="mt-2">
				<SegmentedHealthBar
					total={total}
					segments={[
						{
							key: "supported",
							count: supported,
							colorClass: "bg-success",
						},
						{
							key: "contradicted",
							count: contradicted,
							colorClass: "bg-destructive",
						},
						{
							key: "inconclusive",
							count: inconclusive,
							colorClass: "bg-warning",
						},
						{
							key: "paywalled",
							count: paywalled,
							colorClass: "bg-warning/45",
						},
						{
							key: "unsettled",
							count: noText + failed,
							colorClass: "bg-muted-foreground/35",
						},
					]}
				/>
			</div>

			<div className="mt-2 flex flex-wrap items-center gap-1 text-caption leading-4">
				<button
					type="button"
					aria-pressed={active === "all"}
					className={cn(
						AUDIT_FOCUS_RING,
						"rounded-full border px-2 py-0.5 font-medium tabular-nums transition-colors duration-(--motion-duration-micro)",
						active === "all"
							? "border-brand-border bg-brand-surface text-foreground"
							: "border-(--hairline) bg-background/50 text-muted-foreground hover:border-(--hairline-strong) hover:text-foreground",
					)}
					onClick={() => onSelect("all")}
				>
					{t("claimsFilterAll")} · {total}
				</button>
				{CLAIM_VERDICT_ORDER.filter((verdict) => counts.get(verdict)).map(
					(verdict) => {
						const {
							icon: Icon,
							iconClass,
							activeClass,
						} = CLAIM_PILL_STYLE[verdict];
						const isActive = active === verdict;
						return (
							<button
								key={verdict}
								type="button"
								aria-pressed={isActive}
								className={cn(
									AUDIT_FOCUS_RING,
									"inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-medium tabular-nums transition-colors duration-(--motion-duration-micro)",
									isActive
										? activeClass
										: "border-(--hairline) bg-background/50 text-muted-foreground hover:border-(--hairline-strong) hover:text-foreground",
								)}
								onClick={() => onSelect(isActive ? "all" : verdict)}
							>
								<Icon
									className={cn("size-3 shrink-0", !isActive && iconClass)}
									aria-hidden
								/>
								{t(`claimVerdict.${verdict}`)} · {counts.get(verdict)}
							</button>
						);
					},
				)}
			</div>

			{inconclusive > 0 && active !== "inconclusive" ? (
				<p className="mt-2 flex items-start gap-1.5 rounded-lg bg-warning-surface px-2 py-1.5 text-caption leading-4 text-warning-ink">
					<CircleHelp className="mt-0.5 size-3 shrink-0" aria-hidden />
					<span>{t("claimsReviewHint", { count: inconclusive })}</span>
				</p>
			) : null}
		</div>
	);
}
