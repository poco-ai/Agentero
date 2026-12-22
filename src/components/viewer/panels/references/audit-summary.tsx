import {
	AlertCircle,
	AlertTriangle,
	Check,
	CheckCircle2,
	CircleDashed,
	CircleHelp,
	CircleSlash,
	ClipboardCopy,
	FileQuestion,
	Loader2,
	Lock,
	MessageSquareCheck,
	RotateCcw,
	ShieldCheck,
	X,
	XCircle,
} from "lucide-react";
import { useState } from "react";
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
} from "@/lib/paper/refs";

/** Keyboard focus ring for bare interactive controls inside the audit rail. */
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

/** Compact onboarding launcher shown when references exist but have not been audited yet. */
export function AuditLauncherCard({
	checking,
	claimChecking,
	onRunCheck,
	onRunClaims,
}: {
	checking: boolean;
	claimChecking: boolean;
	onRunCheck: () => void;
	onRunClaims: () => void;
}) {
	const { t } = useTranslation("viewer");
	return (
		<div className="mx-2 mt-2 rounded-xl border border-border/60 bg-muted/35 p-2.5">
			<div className="flex items-start gap-2">
				<div className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
					<ShieldCheck className="size-4" aria-hidden />
				</div>
				<div className="min-w-0 flex-1">
					<p className="font-medium text-xs text-foreground">
						{t("references.auditTitle")}
					</p>
					<p className="mt-0.5 text-[11px] leading-snug text-muted-foreground">
						{t("references.auditSubtitle")}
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
						<Loader2 className="size-3.5 animate-spin" aria-hidden />
					) : (
						<ShieldCheck className="size-3.5" aria-hidden />
					)}
					{t("references.auditStart")}
				</Button>
				<Button
					type="button"
					size="sm"
					variant="ghost"
					className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
					disabled={claimChecking}
					onClick={onRunClaims}
				>
					<MessageSquareCheck className="size-3.5" aria-hidden />
					{t("references.claims")}
				</Button>
			</div>
		</div>
	);
}

/** Progress and cancel strip for an active tier-1 or tier-2 audit job. */
export function AuditProgressStrip({
	job,
	label,
}: {
	job: JobSnapshot;
	label: string;
}) {
	const { t } = useTranslation("viewer");
	const percent =
		typeof job.progress === "number" ? Math.round(job.progress) : null;
	const cancelling = job.phase === "cancelling";
	const text = cancelling ? t("references.cancelling") : label;
	return (
		<div
			className="mx-2 mt-2 rounded-xl border border-primary/20 bg-primary/[0.04] px-2.5 py-2"
			role="status"
			aria-live="polite"
			aria-label={text}
		>
			<div className="flex items-center gap-1.5 text-[11px] leading-4">
				<Loader2
					className="size-3 shrink-0 animate-spin text-primary"
					aria-hidden
				/>
				<span className="truncate font-medium text-foreground/90">{text}</span>
				{percent != null ? (
					<span className="ml-auto font-medium tabular-nums text-primary">
						{percent}%
					</span>
				) : null}
				<button
					type="button"
					className={cn(
						AUDIT_FOCUS_RING,
						"shrink-0 px-1 text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50",
					)}
					disabled={cancelling}
					onClick={() => requestJobCancel(job.id)}
				>
					{t("references.cancelRun")}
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

/** Tier-1 reference existence health dashboard + verdict filter pills. */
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
	const { t } = useTranslation("viewer");
	const [exported, setExported] = useState(false);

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
		icon: typeof CheckCircle2;
		iconClass: string;
		activeClass: string;
		label: string;
	}[] = [
		{
			id: "major",
			count: summary.major,
			icon: CircleSlash,
			iconClass: "text-destructive",
			activeClass: "border-destructive/35 bg-destructive/12 text-destructive",
			label: t("references.checkStatus.major", { count: summary.major }),
		},
		{
			id: "minor",
			count: summary.minor,
			icon: AlertTriangle,
			iconClass: "text-amber-500",
			activeClass:
				"border-amber-500/35 bg-amber-500/12 text-amber-700 dark:text-amber-400",
			label: t("references.checkStatus.minor", { count: summary.minor }),
		},
		{
			id: "error",
			count: summary.failed,
			icon: AlertCircle,
			iconClass: "text-amber-500",
			activeClass:
				"border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400",
			label: t("references.checkFailedCount", { count: summary.failed }),
		},
		{
			id: "verified",
			count: summary.verified,
			icon: CheckCircle2,
			iconClass: "text-emerald-600 dark:text-emerald-500",
			activeClass:
				"border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-400",
			label: t("references.checkStatus.verified", { count: summary.verified }),
		},
		{
			id: "unchecked",
			count: unchecked,
			icon: CircleDashed,
			iconClass: "text-muted-foreground",
			activeClass: "border-border bg-muted text-foreground",
			label: t("references.checkUnchecked", { count: unchecked }),
		},
	];
	const filterable = chips.filter((chip) => chip.count > 0);

	return (
		<div className="mx-2 mt-2 rounded-xl border border-border/60 bg-background/70 p-2.5 shadow-2xs">
			<div className="flex items-center gap-1.5">
				{allVerified ? (
					<CheckCircle2
						className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-500"
						aria-hidden
					/>
				) : summary.major > 0 ? (
					<CircleSlash
						className="size-3.5 shrink-0 text-destructive"
						aria-hidden
					/>
				) : (
					<ShieldCheck
						className="size-3.5 shrink-0 text-amber-500"
						aria-hidden
					/>
				)}
				<span className="truncate font-medium text-xs tabular-nums text-foreground">
					{allVerified
						? t("references.checkAllVerified", { count: summary.total })
						: t("references.checkVerifiedRatio", {
								verified: summary.verified,
								total: summary.total,
							})}
				</span>
				{checkedAt ? (
					<span className="shrink-0 text-[10.5px] text-muted-foreground">
						· {checkedAt}
					</span>
				) : null}
				<span className="ml-auto flex shrink-0 items-center gap-0.5">
					<TooltipProvider delayDuration={250}>
						<Tooltip>
							<TooltipTrigger asChild>
								<QuietIconButton
									aria-label={t("references.auditExport")}
									onClick={() => {
										void onExportReport().then((ok) => {
											if (!ok) return;
											setExported(true);
											setTimeout(() => setExported(false), 1600);
										});
									}}
								>
									{exported ? (
										<Check
											className="size-3 text-emerald-600 dark:text-emerald-500"
											aria-hidden
										/>
									) : (
										<ClipboardCopy className="size-3" aria-hidden />
									)}
								</QuietIconButton>
							</TooltipTrigger>
							<TooltipContent side="bottom">
								{exported
									? t("references.auditExportDone")
									: t("references.auditExport")}
							</TooltipContent>
						</Tooltip>
					</TooltipProvider>
					<TooltipProvider delayDuration={250}>
						<Tooltip>
							<TooltipTrigger asChild>
								<QuietIconButton
									aria-label={t("references.check")}
									disabled={running}
									onClick={onRecheck}
								>
									<RotateCcw
										className={cn("size-3", running && "animate-spin")}
										aria-hidden
									/>
								</QuietIconButton>
							</TooltipTrigger>
							<TooltipContent side="bottom">
								{t("references.check")}
							</TooltipContent>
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
							colorClass: "bg-emerald-500",
						},
						{
							key: "minor",
							count: summary.minor,
							colorClass: "bg-amber-500",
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

			<div className="mt-2 flex flex-wrap items-center gap-1 text-[11px] leading-4">
				{filterable.map(({ id, icon: Icon, iconClass, activeClass, label }) => {
					const isActive = active === id;
					return (
						<button
							key={id}
							type="button"
							aria-pressed={isActive}
							className={cn(
								AUDIT_FOCUS_RING,
								"inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-medium tabular-nums transition-colors",
								isActive
									? activeClass
									: "border-border/60 bg-background/50 text-muted-foreground hover:border-border hover:text-foreground",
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
							"ml-auto inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[10.5px] text-muted-foreground hover:text-foreground",
						)}
						onClick={() => onSelect("all")}
					>
						<span className="tabular-nums">
							{t("references.checkVisible", {
								count: visibleCount,
								total: summary.total,
							})}
						</span>
						<X className="size-3" aria-hidden />
					</button>
				) : null}
			</div>

			{retryableFailedCount > 0 ? (
				<div className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-amber-500/25 bg-amber-500/[0.06] px-2 py-1.5 text-[11px] leading-4 text-amber-700 dark:text-amber-400">
					<span className="truncate">{t("references.checkRetryHint")}</span>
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
						{t("references.checkRetryFailed")}
					</button>
				</div>
			) : null}
		</div>
	);
}

const CLAIM_PILL_STYLE: Record<
	ClaimVerdict,
	{ icon: typeof CheckCircle2; iconClass: string; activeClass: string }
> = {
	supported: {
		icon: CheckCircle2,
		iconClass: "text-emerald-600 dark:text-emerald-500",
		activeClass:
			"border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-400",
	},
	contradicted: {
		icon: XCircle,
		iconClass: "text-destructive",
		activeClass: "border-destructive/35 bg-destructive/12 text-destructive",
	},
	inconclusive: {
		icon: CircleHelp,
		iconClass: "text-amber-600 dark:text-amber-500",
		activeClass:
			"border-amber-500/35 bg-amber-500/12 text-amber-700 dark:text-amber-400",
	},
	paywalled: {
		icon: Lock,
		iconClass: "text-amber-600 dark:text-amber-500",
		activeClass:
			"border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400",
	},
	"no-text": {
		icon: FileQuestion,
		iconClass: "text-muted-foreground",
		activeClass: "border-border bg-muted text-foreground",
	},
	error: {
		icon: AlertCircle,
		iconClass: "text-muted-foreground",
		activeClass: "border-border bg-muted text-foreground",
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
	const { t } = useTranslation("viewer");
	const [exported, setExported] = useState(false);

	const supported = counts.get("supported") ?? 0;
	const contradicted = counts.get("contradicted") ?? 0;
	const inconclusive = counts.get("inconclusive") ?? 0;
	const paywalled = counts.get("paywalled") ?? 0;
	const noText = counts.get("no-text") ?? 0;
	const failed = counts.get("error") ?? 0;
	const unsettledCount = paywalled + noText + failed;

	return (
		<div className="mb-2 rounded-xl border border-border/60 bg-background/70 p-2.5 shadow-2xs">
			{scopedTitle ? (
				<div className="mb-2 flex items-center gap-1.5 rounded-lg border border-primary/20 bg-primary/[0.06] px-2 py-1 text-[11px] leading-4">
					<span className="truncate font-medium text-foreground">
						{t("references.claimsOnlyCitation", { title: scopedTitle })}
					</span>
					<button
						type="button"
						className={cn(
							AUDIT_FOCUS_RING,
							"ml-auto inline-flex shrink-0 items-center gap-0.5 text-primary hover:underline",
						)}
						onClick={onClearScope}
					>
						{t("references.checkShowAll")}
						<X className="size-3" aria-hidden />
					</button>
				</div>
			) : null}

			<div className="flex items-center gap-1.5">
				{contradicted > 0 ? (
					<XCircle className="size-3.5 shrink-0 text-destructive" aria-hidden />
				) : supported === total && total > 0 ? (
					<CheckCircle2
						className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-500"
						aria-hidden
					/>
				) : (
					<MessageSquareCheck
						className="size-3.5 shrink-0 text-primary"
						aria-hidden
					/>
				)}
				<span className="truncate font-medium text-xs tabular-nums text-foreground">
					{t("references.claimsSupportedRatio", { supported, total })}
				</span>
				<span className="ml-auto flex shrink-0 items-center gap-0.5">
					{unsettledCount > 0 ? (
						<button
							type="button"
							disabled={running}
							className={cn(
								AUDIT_FOCUS_RING,
								"mr-0.5 rounded-md border border-border/70 bg-muted/50 px-1.5 py-0.5 text-[10.5px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50",
							)}
							onClick={onRetryUnsettled}
						>
							{t("references.claimsRetryMissing")}
						</button>
					) : null}
					<TooltipProvider delayDuration={250}>
						<Tooltip>
							<TooltipTrigger asChild>
								<QuietIconButton
									aria-label={t("references.auditExport")}
									onClick={() => {
										void onExportReport().then((ok) => {
											if (!ok) return;
											setExported(true);
											setTimeout(() => setExported(false), 1600);
										});
									}}
								>
									{exported ? (
										<Check
											className="size-3 text-emerald-600 dark:text-emerald-500"
											aria-hidden
										/>
									) : (
										<ClipboardCopy className="size-3" aria-hidden />
									)}
								</QuietIconButton>
							</TooltipTrigger>
							<TooltipContent side="bottom">
								{exported
									? t("references.auditExportDone")
									: t("references.auditExport")}
							</TooltipContent>
						</Tooltip>
					</TooltipProvider>
					<TooltipProvider delayDuration={250}>
						<Tooltip>
							<TooltipTrigger asChild>
								<QuietIconButton
									aria-label={t("references.claimsRecheckAll")}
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
								{t("references.claimsRecheckAll")}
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
							colorClass: "bg-emerald-500",
						},
						{
							key: "contradicted",
							count: contradicted,
							colorClass: "bg-destructive",
						},
						{
							key: "inconclusive",
							count: inconclusive,
							colorClass: "bg-amber-500",
						},
						{
							key: "paywalled",
							count: paywalled,
							colorClass: "bg-amber-500/45",
						},
						{
							key: "unsettled",
							count: noText + failed,
							colorClass: "bg-muted-foreground/35",
						},
					]}
				/>
			</div>

			<div className="mt-2 flex flex-wrap items-center gap-1 text-[11px] leading-4">
				<button
					type="button"
					aria-pressed={active === "all"}
					className={cn(
						AUDIT_FOCUS_RING,
						"rounded-full border px-2 py-0.5 font-medium tabular-nums transition-colors",
						active === "all"
							? "border-primary/35 bg-primary/10 text-foreground"
							: "border-border/60 bg-background/50 text-muted-foreground hover:border-border hover:text-foreground",
					)}
					onClick={() => onSelect("all")}
				>
					{t("references.claimsFilterAll")} · {total}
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
									"inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-medium tabular-nums transition-colors",
									isActive
										? activeClass
										: "border-border/60 bg-background/50 text-muted-foreground hover:border-border hover:text-foreground",
								)}
								onClick={() => onSelect(isActive ? "all" : verdict)}
							>
								<Icon
									className={cn("size-3 shrink-0", !isActive && iconClass)}
									aria-hidden
								/>
								{t(`references.claimVerdict.${verdict}`)} ·{" "}
								{counts.get(verdict)}
							</button>
						);
					},
				)}
			</div>

			{inconclusive > 0 && active !== "inconclusive" ? (
				<p className="mt-2 flex items-start gap-1.5 rounded-lg bg-amber-500/[0.06] px-2 py-1.5 text-[11px] leading-4 text-amber-700 dark:text-amber-400">
					<CircleHelp className="mt-0.5 size-3 shrink-0" aria-hidden />
					<span>
						{t("references.claimsReviewHint", { count: inconclusive })}
					</span>
				</p>
			) : null}
		</div>
	);
}
