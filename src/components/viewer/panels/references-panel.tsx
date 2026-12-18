import { open } from "@tauri-apps/plugin-dialog";
import {
	AlertTriangle,
	ArrowUpRight,
	BookCheck,
	BookMarked,
	CheckCircle2,
	CircleSlash,
	Import,
	Loader2,
	MessageSquareCheck,
	MessageSquareWarning,
	RefreshCw,
	ShieldCheck,
	XCircle,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { PaneHeader } from "@/components/shell/pane-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { QuietIconButton } from "@/components/ui/quiet-icon-button";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { CitationImportPopover } from "@/components/viewer/citation-import-menu";
import {
	PanelCard,
	PanelCardActions,
	PanelCardButton,
	PanelEmptyState,
} from "@/components/viewer/panels/panel-primitives";
import { useCitationCheckSidecar } from "@/hooks/use-citation-check-sidecar";
import { useCitationImport } from "@/hooks/use-citation-import";
import { usePaperRefsSidecar } from "@/hooks/use-paper-refs-sidecar";
import { copyTextToClipboard } from "@/lib/core/clipboard";
import { errorText } from "@/lib/core/error";
import { notifyError, notifySuccess } from "@/lib/core/notify";
import { openExternalUrl } from "@/lib/core/open-external";
import { cn } from "@/lib/core/utils";
import {
	attachClaimEvidence,
	type Citation,
	citationExternalUrl,
	citationImportIdentifier,
	enqueueCitationCheck,
	enqueueClaimCheck,
	matchedRecordBibtex,
	paperRefsParse,
} from "@/lib/paper/refs";
import { claimFindQuery } from "@/lib/pdf/find-query";
import { requestPdfFind } from "@/lib/pdf/find-request";
import { joinVaultPath } from "@/lib/vault/path";
import { openPaper } from "@/lib/workspace/actions";

type ReferencesPanelProps = {
	vaultPath: string | null;
	/** Vault-relative paper folder of the active document; null = not a paper. */
	paperPath: string | null;
	className?: string;
	/** Hide the pane header and filter input for use inside a floating PDF panel. */
	compact?: boolean;
};

/**
 * Lowercase filter haystack for one citation. Joins `citation.raw` (the full
 * BibTeX/bbl source), so build it once per sidecar instead of per keystroke.
 */
function citationFilterHaystack(citation: Citation): string {
	const m = citation.metadata;
	return [
		citation.display,
		citation.rawKey,
		citation.raw,
		m.title,
		m.venue,
		m.doi,
		m.arxivId,
		m.year != null ? String(m.year) : undefined,
		...(m.authors ?? []),
	]
		.filter(Boolean)
		.join(" ")
		.toLowerCase();
}

/**
 * Right-sidebar reference list for the active paper: compact citation cards
 * from the `agentero-cite.json` sidecar (parse on demand, filter, open
 * matched library papers, import unmatched ones via the magic-wand pipeline).
 */
export function ReferencesPanel({
	vaultPath,
	paperPath,
	className,
	compact,
}: ReferencesPanelProps) {
	const { t } = useTranslation("viewer");
	const { sidecar, loading, setSidecar } = usePaperRefsSidecar(
		vaultPath,
		paperPath,
	);
	const {
		check,
		running: checkRunning,
		claimRunning,
	} = useCitationCheckSidecar(vaultPath, paperPath);
	const [parsing, setParsing] = useState(false);
	const [filter, setFilter] = useState("");
	const [statusFilter, setStatusFilter] = useState<
		"all" | "verified" | "minor" | "major" | "error"
	>("all");
	const paperPathRef = useRef(paperPath);
	paperPathRef.current = paperPath;
	const listRef = useRef<HTMLDivElement>(null);

	const { folders, lastImportParentDir, importingId, importCitation } =
		useCitationImport(vaultPath, paperPath, setSidecar);

	// biome-ignore lint/correctness/useExhaustiveDependencies: paperPath is the effect trigger, not a value read inside the effect.
	useEffect(() => {
		setFilter("");
		setStatusFilter("all");
	}, [paperPath]);

	const runCheck = useCallback(async () => {
		if (!vaultPath || !paperPath) return;
		try {
			await enqueueCitationCheck(vaultPath, paperPath, Boolean(check));
		} catch (error) {
			notifyError(t("references.checkFailed"), {
				description: errorText(error),
			});
		}
	}, [vaultPath, paperPath, check, t]);

	// An unforced run only looks up what an earlier run could not settle.
	const runRetryFailed = useCallback(async () => {
		if (!vaultPath || !paperPath) return;
		try {
			await enqueueCitationCheck(vaultPath, paperPath, false);
		} catch (error) {
			notifyError(t("references.checkFailed"), {
				description: errorText(error),
			});
		}
	}, [vaultPath, paperPath, t]);

	const runParse = useCallback(
		async (force: boolean) => {
			if (!vaultPath || !paperPath) return;
			setParsing(true);
			try {
				const parsed = await paperRefsParse(vaultPath, paperPath, force);
				if (paperPathRef.current === paperPath) setSidecar(parsed);
			} catch (error) {
				notifyError(t("references.parseFailed"), {
					description: errorText(error),
				});
			} finally {
				setParsing(false);
			}
		},
		[vaultPath, paperPath, t, setSidecar],
	);

	const runClaimCheck = useCallback(async () => {
		if (!vaultPath || !paperPath) return;
		try {
			await enqueueClaimCheck(vaultPath, paperPath, false);
		} catch (error) {
			notifyError(t("references.claimsFailed"), {
				description: errorText(error),
			});
		}
	}, [vaultPath, paperPath, t]);

	// Attach a full text the user supplies for one cited reference, then let
	// the claim check read it.
	const attachEvidence = useCallback(
		async (citationId: string) => {
			if (!vaultPath || !paperPath) return;
			try {
				const selected = await open({
					multiple: false,
					filters: [
						{
							name: t("references.claimsAttachFilter"),
							extensions: ["pdf", "txt", "md"],
						},
					],
				});
				const sourcePath = typeof selected === "string" ? selected : null;
				if (!sourcePath) return;
				await attachClaimEvidence(vaultPath, paperPath, citationId, sourcePath);
				notifySuccess(t("references.claimsAttachDone"));
				await enqueueClaimCheck(vaultPath, paperPath, false);
			} catch (error) {
				notifyError(t("references.claimsAttachFailed"), {
					description: errorText(error),
				});
			}
		},
		[vaultPath, paperPath, t],
	);

	// Jump to a claim sentence in the PDF this panel belongs to.
	const locateClaim = useCallback(
		(sentence: string) => {
			const query = claimFindQuery(sentence);
			if (query) requestPdfFind(query, paperPath);
		},
		[paperPath],
	);

	const openMatched = useCallback(
		(citation: Citation) => {
			if (!vaultPath || !citation.localMatch) return;
			openPaper(joinVaultPath(vaultPath, citation.localMatch.paperPath));
		},
		[vaultPath],
	);

	const citations = sidecar?.citations ?? [];
	const byId = useMemo(
		() => new Map(citations.map((c) => [c.id, c])),
		[citations],
	);
	const needle = filter.trim().toLowerCase();
	// Check verdicts keyed by citation id (entries carry `citationId`).
	const checkById = useMemo(() => {
		const map = new Map<
			string,
			import("@/lib/paper/refs").CitationCheckEntry
		>();
		for (const entry of check?.entries ?? []) {
			map.set(entry.citationId, entry);
		}
		return map;
	}, [check]);
	// Haystacks / ordinals only change with the sidecar; typing in the filter
	// reuses them and just runs `includes` over the precomputed strings.
	const haystacks = useMemo(
		() => citations.map(citationFilterHaystack),
		[citations],
	);
	// Ordinal comes from the unfiltered list, so carry it through the filter.
	const rows = useMemo(
		() =>
			citations.map((citation, index) => ({ citation, ordinal: index + 1 })),
		[citations],
	);
	let visible = needle
		? rows.filter((_, index) => haystacks[index].includes(needle))
		: rows;
	if (statusFilter !== "all" && check) {
		visible = visible.filter(({ citation }) => {
			const status = checkById.get(citation.id)?.status ?? "unchecked";
			return status === statusFilter;
		});
	}

	const listBody = !paperPath ? (
		<PanelEmptyState
			icon={<BookMarked className="size-5" aria-hidden />}
			text={t("references.noPaper")}
		/>
	) : loading ? (
		<div className="flex min-h-0 flex-1 items-center justify-center">
			<Loader2
				className="size-4 animate-spin text-muted-foreground"
				aria-hidden
			/>
		</div>
	) : !sidecar || citations.length === 0 ? (
		<PanelEmptyState
			icon={<BookMarked className="size-5" aria-hidden />}
			text={sidecar ? t("references.emptyParsed") : t("references.empty")}
		>
			<Button
				type="button"
				variant="outline"
				size="sm"
				disabled={parsing}
				onClick={() => void runParse(Boolean(sidecar))}
			>
				{parsing ? (
					<Loader2 className="size-3.5 animate-spin" aria-hidden />
				) : null}
				{t("references.parse")}
			</Button>
		</PanelEmptyState>
	) : (
		<>
			{compact ? (
				// Compact rail (the PDF left panel — the only mount today):
				// a slim action row carries the controls the full header owns.
				<div className="flex items-center justify-between gap-1 border-b px-2 py-1">
					<span className="truncate text-caption text-muted-foreground">
						{t("references.title")}
					</span>
					<span className="flex shrink-0 items-center gap-0.5">
						<TooltipProvider delayDuration={250}>
							<Tooltip>
								<TooltipTrigger asChild>
									<QuietIconButton
										aria-label={t("references.check")}
										disabled={checkRunning}
										onClick={() => void runCheck()}
									>
										<ShieldCheck
											className={cn(
												"size-3.5",
												checkRunning && "animate-pulse",
											)}
										/>
									</QuietIconButton>
								</TooltipTrigger>
								<TooltipContent side="bottom">
									{t("references.checkTooltip")}
								</TooltipContent>
							</Tooltip>
						</TooltipProvider>
						<TooltipProvider delayDuration={250}>
							<Tooltip>
								<TooltipTrigger asChild>
									<QuietIconButton
										aria-label={t("references.claims")}
										disabled={claimRunning}
										onClick={() => void runClaimCheck()}
									>
										<MessageSquareCheck
											className={cn(
												"size-3.5",
												claimRunning && "animate-pulse",
											)}
										/>
									</QuietIconButton>
								</TooltipTrigger>
								<TooltipContent side="bottom">
									{t("references.claimsTooltip")}
								</TooltipContent>
							</Tooltip>
						</TooltipProvider>
						<TooltipProvider delayDuration={250}>
							<Tooltip>
								<TooltipTrigger asChild>
									<QuietIconButton
										aria-label={t("references.reparse")}
										disabled={parsing}
										onClick={() => void runParse(true)}
									>
										<RefreshCw
											className={cn("size-3.5", parsing && "animate-spin")}
										/>
									</QuietIconButton>
								</TooltipTrigger>
								<TooltipContent side="bottom">
									{t("references.reparse")}
								</TooltipContent>
							</Tooltip>
						</TooltipProvider>
					</span>
				</div>
			) : null}
			{compact ? null : (
				<div className="border-b px-2 py-1.5">
					<Input
						value={filter}
						onChange={(e) => setFilter(e.target.value)}
						placeholder={t("references.filterPlaceholder")}
						className="h-7 text-sm"
						spellCheck={false}
					/>
				</div>
			)}
			{check && check.summary.total > 0 ? (
				<CitationCheckSummaryRow
					summary={check.summary}
					visibleCount={visible.length}
					active={statusFilter}
					onSelect={setStatusFilter}
					onRetryFailed={() => void runRetryFailed()}
				/>
			) : null}
			<div
				ref={listRef}
				className="agentero-scroll min-h-0 flex-1 overflow-y-auto p-2"
			>
				{visible.length === 0 ? (
					<p className="px-2 py-6 text-center text-muted-foreground text-xs">
						{t("references.noFilterMatch")}
					</p>
				) : (
					<ul className="space-y-1">
						{visible.map(({ citation, ordinal }) => (
							<li key={citation.id}>
								<CitationCard
									citation={citation}
									ordinal={ordinal}
									entry={checkById.get(citation.id) ?? null}
									importing={importingId === citation.id}
									folders={folders}
									lastImportParentDir={lastImportParentDir}
									onOpenMatched={openMatched}
									onImport={importCitation}
								/>
							</li>
						))}
					</ul>
				)}
				{check?.claims?.length ? (
					<ClaimCheckSection
						claims={check.claims}
						summary={check.claimSummary}
						citationById={byId}
						onAttachEvidence={(citationId) => void attachEvidence(citationId)}
						onLocate={locateClaim}
						onOpenCited={openMatched}
					/>
				) : null}
			</div>
		</>
	);

	return (
		<section
			className={cn("flex h-full min-h-0 flex-col overflow-hidden", className)}
			aria-label={t("references.panelAria")}
		>
			{compact ? null : (
				<PaneHeader
					trailing={
						paperPath && sidecar ? (
							<>
								<Button
									type="button"
									variant="ghost"
									size="icon-xs"
									className="size-6 text-muted-foreground hover:text-foreground"
									aria-label={t("references.check")}
									disabled={checkRunning}
									title={t("references.checkTooltip")}
									onClick={() => void runCheck()}
								>
									<ShieldCheck
										className={cn("size-3.5", checkRunning && "animate-pulse")}
									/>
								</Button>
								<Button
									type="button"
									variant="ghost"
									size="icon-xs"
									className="size-6 text-muted-foreground hover:text-foreground"
									aria-label={t("references.claims")}
									disabled={claimRunning}
									title={t("references.claimsTooltip")}
									onClick={() => void runClaimCheck()}
								>
									<MessageSquareCheck
										className={cn("size-3.5", claimRunning && "animate-pulse")}
									/>
								</Button>
								<Button
									type="button"
									variant="ghost"
									size="icon-xs"
									className="size-6 text-muted-foreground hover:text-foreground"
									aria-label={t("references.reparse")}
									disabled={parsing}
									onClick={() => void runParse(true)}
								>
									<RefreshCw
										className={cn("size-3.5", parsing && "animate-spin")}
									/>
								</Button>
							</>
						) : null
					}
				>
					<BookMarked className="size-4 text-muted-foreground" aria-hidden />
					<span className="font-medium text-sm">{t("references.title")}</span>
				</PaneHeader>
			)}

			{listBody}
		</section>
	);
}

type CitationCheckSummary =
	import("@/lib/paper/refs").CitationCheckSidecar["summary"];
type CheckStatusFilter = "all" | "verified" | "minor" | "major" | "error";

type ClaimEntry = import("@/lib/paper/refs").CitationClaimEntry;
type ClaimSummary = import("@/lib/paper/refs").CitationClaimSummary;

/** Verdict chips in review order: what needs a human look comes last. */
const CLAIM_VERDICT_ORDER = [
	"supported",
	"contradicted",
	"inconclusive",
	"no-text",
	"paywalled",
	"error",
] as const;

/**
 * Tier-2 section below the reference list: every in-text claim with its
 * verdict and the verbatim evidence passage. Visible only after the claim
 * check ran.
 */
function ClaimCheckSection({
	claims,
	summary,
	citationById,
	onAttachEvidence,
	onLocate,
	onOpenCited,
}: {
	claims: ClaimEntry[];
	summary?: ClaimSummary;
	citationById: Map<string, Citation>;
	onAttachEvidence: (citationId: string) => void;
	onLocate: (sentence: string) => void;
	onOpenCited: (citation: Citation) => void;
}) {
	const { t } = useTranslation("viewer");
	const [filter, setFilter] = useState<string>("all");
	const counts = useMemo(() => {
		const map = new Map<string, number>();
		for (const claim of claims) {
			map.set(claim.verdict, (map.get(claim.verdict) ?? 0) + 1);
		}
		return map;
	}, [claims]);
	const visible =
		filter === "all"
			? claims
			: claims.filter((claim) => claim.verdict === filter);
	const inconclusive = counts.get("inconclusive") ?? 0;
	return (
		<section className="mt-3 border-t border-border/60 pt-2">
			<div className="flex items-center gap-1.5 px-1 pb-1">
				<MessageSquareWarning
					className="size-3.5 text-muted-foreground"
					aria-hidden
				/>
				<span className="font-medium text-caption text-foreground">
					{t("references.claims")}
				</span>
				<span className="ml-auto text-muted-foreground text-[11px] leading-4">
					{summary ? t("references.claimsTotal", { count: summary.total }) : ""}
				</span>
			</div>
			<div className="flex flex-wrap items-center gap-1 px-1 pb-1 text-[11px] leading-4">
				<button
					type="button"
					aria-pressed={filter === "all"}
					className={cn(
						"rounded-full border px-1.5 py-0.5 transition-colors",
						filter === "all"
							? "border-primary/40 bg-primary/10 text-foreground"
							: "border-border/60 text-muted-foreground hover:text-foreground",
					)}
					onClick={() => setFilter("all")}
				>
					{t("references.claimsFilterAll")}
				</button>
				{CLAIM_VERDICT_ORDER.filter((verdict) => counts.get(verdict)).map(
					(verdict) => (
						<button
							key={verdict}
							type="button"
							aria-pressed={filter === verdict}
							className={cn(
								"rounded-full border px-1.5 py-0.5 transition-colors",
								filter === verdict
									? "border-primary/40 bg-primary/10 text-foreground"
									: "border-border/60 text-muted-foreground hover:text-foreground",
							)}
							onClick={() => setFilter(filter === verdict ? "all" : verdict)}
						>
							{t(`references.claimVerdict.${verdict}`)} · {counts.get(verdict)}
						</button>
					),
				)}
			</div>
			{inconclusive > 0 && filter !== "inconclusive" ? (
				<p className="px-1 pb-1 text-[11px] leading-4 text-muted-foreground">
					{t("references.claimsReviewHint", { count: inconclusive })}
				</p>
			) : null}
			<ul className="space-y-1">
				{visible.map((claim) => (
					<li key={claim.claimId}>
						<ClaimCard
							claim={claim}
							citation={citationById.get(claim.citationId)}
							onAttachEvidence={onAttachEvidence}
							onLocate={onLocate}
							onOpenCited={onOpenCited}
						/>
					</li>
				))}
			</ul>
		</section>
	);
}

/** One claim card: sentence, verdict chip, evidence quote, cited reference. */
function ClaimCard({
	claim,
	citation,
	onAttachEvidence,
	onLocate,
	onOpenCited,
}: {
	claim: ClaimEntry;
	citation?: Citation;
	onAttachEvidence: (citationId: string) => void;
	onLocate: (sentence: string) => void;
	onOpenCited: (citation: Citation) => void;
}) {
	const { t } = useTranslation("viewer");
	const verdict = claim.verdict;
	const tone =
		verdict === "supported"
			? "text-emerald-600 dark:text-emerald-500"
			: verdict === "contradicted"
				? "text-destructive"
				: "text-muted-foreground";
	const icon =
		verdict === "supported" ? (
			<CheckCircle2
				className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-500"
				aria-hidden
			/>
		) : verdict === "contradicted" ? (
			<XCircle className="size-3.5 shrink-0 text-destructive" aria-hidden />
		) : (
			<Loader2
				className="size-3.5 shrink-0 text-muted-foreground"
				aria-hidden
			/>
		);
	return (
		<PanelCard
			className={
				verdict === "contradicted"
					? "border-l-2 border-l-destructive/70"
					: verdict === "supported"
						? "border-l-2 border-l-emerald-500/60"
						: undefined
			}
		>
			<button
				type="button"
				className="line-clamp-3 text-left text-xs leading-relaxed text-foreground hover:underline"
				title={t("references.claimsLocate")}
				onClick={() => onLocate(claim.sentence)}
			>
				{claim.sentence}
			</button>
			<div className="mt-1 flex items-center gap-1.5">
				{icon}
				<span className={cn("text-caption", tone)}>
					{t(`references.claimVerdict.${verdict}`)}
				</span>
				{citation?.metadata.title ? (
					citation.localMatch ? (
						<button
							type="button"
							className="truncate text-left text-muted-foreground text-[11px] hover:text-foreground hover:underline"
							onClick={() => onOpenCited(citation)}
						>
							→ {citation.metadata.title}
						</button>
					) : (
						<span className="truncate text-muted-foreground text-[11px]">
							→ {citation.metadata.title}
						</span>
					)
				) : null}
			</div>
			{verdict === "paywalled" ? (
				<p className="mt-1 text-[11px] leading-4 text-muted-foreground">
					{t("references.claimsPaywallHint")}
				</p>
			) : null}
			{verdict === "paywalled" ||
			verdict === "no-text" ||
			verdict === "error" ? (
				<button
					type="button"
					className="mt-1 text-[11px] leading-4 text-primary hover:underline"
					onClick={() => onAttachEvidence(claim.citationId)}
				>
					{t("references.claimsAttach")}
				</button>
			) : null}
			{claim.evidence ? (
				<blockquote className="mt-1.5 line-clamp-3 border-l-2 border-border/60 pl-2 text-[11px] leading-4 text-muted-foreground italic">
					{claim.evidence}
				</blockquote>
			) : null}
		</PanelCard>
	);
}

/**
 * Check summary + status filter chips: one row under the filter input,
 * clickable chips narrow the list (All counts everything).
 */
function CitationCheckSummaryRow({
	summary,
	visibleCount,
	active,
	onSelect,
	onRetryFailed,
}: {
	summary: CitationCheckSummary;
	/** Rows currently visible (text filter + status filter applied). */
	visibleCount: number;
	active: CheckStatusFilter;
	onSelect: (next: CheckStatusFilter) => void;
	onRetryFailed: () => void;
}) {
	const { t } = useTranslation("viewer");
	const chips: {
		id: CheckStatusFilter;
		count: number;
		icon: typeof CheckCircle2;
		className: string;
	}[] = [
		{
			id: "verified",
			count: summary.verified,
			icon: CheckCircle2,
			className: "text-emerald-600 dark:text-emerald-500",
		},
		{
			id: "minor",
			count: summary.minor,
			icon: AlertTriangle,
			className: "text-amber-500",
		},
		{
			id: "major",
			count: summary.major,
			icon: CircleSlash,
			className: "text-destructive",
		},
	];
	const unchecked =
		summary.total -
		summary.verified -
		summary.minor -
		summary.major -
		summary.failed;
	const filterable = chips.filter((chip) => chip.count > 0);
	return (
		<div className="flex flex-wrap items-center gap-1 border-b px-2 py-1.5 text-[11px] leading-4">
			{filterable.map(({ id, count, icon: Icon, className }) => (
				<button
					key={id}
					type="button"
					aria-pressed={active === id}
					className={cn(
						"flex items-center gap-1 rounded-full border px-1.5 py-0.5 transition-colors",
						active === id
							? "border-primary/40 bg-primary/10 text-foreground"
							: "border-border/60 text-muted-foreground hover:text-foreground",
					)}
					onClick={() => onSelect(active === id ? "all" : id)}
				>
					<Icon className={cn("size-3", className)} aria-hidden />
					{t(`references.checkStatus.${id}` as never, { count })}
				</button>
			))}
			{active !== "all" ? (
				<button
					type="button"
					className="rounded-full px-1.5 py-0.5 text-muted-foreground hover:text-foreground"
					onClick={() => onSelect("all")}
				>
					{t("references.checkShowAll")}
				</button>
			) : null}
			<span className="ml-auto text-muted-foreground">
				{active !== "all"
					? t("references.checkVisible", {
							count: visibleCount,
							total: summary.total,
						})
					: t("references.checkTotal", { count: summary.total })}
				{summary.failed > 0
					? ` · ${t("references.checkFailedCount", { count: summary.failed })}`
					: ""}
				{unchecked > 0
					? ` · ${t("references.checkUnchecked", { count: unchecked })}`
					: ""}
			</span>
			{summary.failed > 0 ? (
				<p className="flex w-full flex-wrap items-center gap-1 pl-1 text-amber-600 dark:text-amber-500">
					{t("references.checkRetryHint")}
					<button
						type="button"
						className="underline hover:no-underline"
						onClick={onRetryFailed}
					>
						{t("references.checkRetryFailed")}
					</button>
				</p>
			) : null}
		</div>
	);
}

function ReferenceCardBody({
	citation,
	ordinal,
	entry,
}: {
	citation: Citation;
	ordinal: number;
	entry: import("@/lib/paper/refs").CitationCheckEntry | null;
}) {
	const { t } = useTranslation("viewer");
	const m = citation.metadata;
	const [copied, setCopied] = useState(false);
	const matched = Boolean(citation.localMatch);
	const status = entry?.status;
	const matchedRecord = entry?.matched ?? null;

	const metaParts = [
		m.authors?.length
			? m.authors.length > 1
				? `${m.authors[0]} et al.`
				: m.authors[0]
			: null,
		m.year != null ? String(m.year) : null,
		m.venue || null,
	].filter(Boolean) as string[];

	return (
		<>
			<div className="flex items-center gap-1.5">
				<span className="shrink-0 font-medium text-caption text-muted-foreground tabular-nums">
					{citation.display ?? `[${ordinal}]`}
				</span>
				{matched ? (
					<BookCheck
						className="size-3 shrink-0 text-emerald-600 dark:text-emerald-500"
						aria-label={t("references.inLibrary")}
					/>
				) : null}
				{status === "minor" ? (
					<AlertTriangle
						className="size-3 shrink-0 text-amber-500"
						aria-label={t("references.checkFlag.minor")}
					/>
				) : null}
				{status === "major" ? (
					<CircleSlash
						className="size-3 shrink-0 text-destructive"
						aria-label={t("references.checkFlag.major")}
					/>
				) : null}
				{status === "error" ? (
					<Loader2
						className="size-3 shrink-0 animate-spin text-muted-foreground"
						aria-label={t("references.checkFlag.error")}
					/>
				) : null}
			</div>
			<p
				className={cn(
					"mt-1 line-clamp-2 text-sm leading-snug",
					m.title ? "text-foreground" : "text-muted-foreground",
				)}
			>
				{m.title ?? citation.raw ?? citation.rawKey ?? citation.id}
			</p>
			{metaParts.length > 0 ? (
				<p className="mt-0.5 truncate text-xs text-muted-foreground">
					{metaParts.join(" · ")}
				</p>
			) : null}
			{entry && (entry.issues?.length ?? 0) > 0 ? (
				<ul className="mt-1 space-y-0.5">
					{(entry.issues ?? []).slice(0, 2).map((issue) => (
						<li
							key={`${issue.field}-${issue.message}`}
							className={cn(
								"line-clamp-2 text-[11px] leading-4",
								entry.status === "major"
									? "text-destructive/90"
									: "text-amber-600 dark:text-amber-500",
							)}
						>
							{issue.message}
						</li>
					))}
					{(entry.issues?.length ?? 0) > 2 ? (
						<li className="text-[11px] leading-4 text-muted-foreground">
							+{(entry.issues?.length ?? 0) - 2}
						</li>
					) : null}
				</ul>
			) : null}
			{matchedRecord && status !== "verified" ? (
				<div className="mt-1 flex items-baseline gap-2">
					<button
						type="button"
						className="min-w-0 flex-1 truncate text-left text-[11px] leading-4 text-primary hover:underline"
						title={matchedRecord.title}
						onClick={(event) => {
							event.stopPropagation();
							const link = matchedRecord.doi
								? `https://doi.org/${matchedRecord.doi}`
								: matchedRecord.arxivId
									? `https://arxiv.org/abs/${matchedRecord.arxivId}`
									: null;
							if (link) openExternalUrl(link);
						}}
					>
						{t("references.checkOpenRecord")} · {matchedRecord.title}
					</button>
					<button
						type="button"
						className="shrink-0 text-[11px] leading-4 text-primary hover:underline"
						onClick={(event) => {
							event.stopPropagation();
							void copyTextToClipboard(matchedRecordBibtex(matchedRecord)).then(
								() => {
									setCopied(true);
									setTimeout(() => setCopied(false), 1500);
								},
								(error) => notifyError(error),
							);
						}}
					>
						{copied
							? t("references.checkCopied")
							: t("references.checkCopyRecord")}
					</button>
				</div>
			) : null}
		</>
	);
}

function CitationCard({
	citation,
	ordinal,
	entry,
	importing,
	folders,
	lastImportParentDir,
	onOpenMatched,
	onImport,
}: {
	citation: Citation;
	/** 1-based position in the full (unfiltered) sidecar list. */
	ordinal: number;
	/** Citation-check verdict for this reference, `null` when unchecked. */
	entry: import("@/lib/paper/refs").CitationCheckEntry | null;
	importing: boolean;
	folders: string[];
	lastImportParentDir: string;
	onOpenMatched: (citation: Citation) => void;
	onImport: (citation: Citation, parentDir: string) => void;
}) {
	const { t } = useTranslation("viewer");
	const matched = Boolean(citation.localMatch);
	const link = citationExternalUrl(citation);
	const importable = !matched && citationImportIdentifier(citation) != null;

	const activate = () => {
		if (matched) {
			onOpenMatched(citation);
		}
	};

	const statusTone =
		entry?.status === "major"
			? "border-l-2 border-l-destructive/70"
			: entry?.status === "minor"
				? "border-l-2 border-l-amber-500/70"
				: undefined;

	return (
		<PanelCard className={statusTone}>
			{matched ? (
				<PanelCardButton onActivate={activate}>
					<ReferenceCardBody
						citation={citation}
						ordinal={ordinal}
						entry={entry}
					/>
				</PanelCardButton>
			) : (
				<div className="block w-full rounded-md text-left">
					<ReferenceCardBody
						citation={citation}
						ordinal={ordinal}
						entry={entry}
					/>
				</div>
			)}
			<PanelCardActions>
				{importable ? (
					<CitationImportPopover
						citationId={citation.id}
						folders={folders}
						lastImportParentDir={lastImportParentDir}
						importing={importing}
						onImport={(folder) => onImport(citation, folder)}
					>
						<QuietIconButton
							aria-label={t("references.import")}
							disabled={importing}
						>
							{importing ? (
								<Loader2 className="size-3.5 animate-spin" />
							) : (
								<Import className="size-3.5" />
							)}
						</QuietIconButton>
					</CitationImportPopover>
				) : null}
				{link ? (
					<TooltipProvider delayDuration={250}>
						<Tooltip>
							<TooltipTrigger asChild>
								<QuietIconButton
									aria-label={t("references.openLink")}
									onClick={() => openExternalUrl(link)}
								>
									<ArrowUpRight className="size-3.5" />
								</QuietIconButton>
							</TooltipTrigger>
							<TooltipContent side="bottom">
								{t("references.openLink")}
							</TooltipContent>
						</Tooltip>
					</TooltipProvider>
				) : null}
			</PanelCardActions>
		</PanelCard>
	);
}
