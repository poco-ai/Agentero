import { open } from "@tauri-apps/plugin-dialog";
import {
	AlertTriangle,
	ArrowUpDown,
	BookMarked,
	BookOpen,
	CheckCircle2,
	FileText,
	Loader2,
	MessageSquareCheck,
	RefreshCw,
	Search,
	Settings,
	ShieldCheck,
	X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { QuietIconButton } from "@/components/shared/quiet-icon-button";
import { PaneHeader } from "@/components/shell/pane-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { PanelEmptyState } from "@/components/viewer/panels/panel-primitives";
import {
	AUDIT_FOCUS_RING,
	AuditLauncherCard,
	AuditProgressStrip,
	type CheckStatusFilter,
	ClaimAuditSummaryCard,
	ReferenceAuditSummaryCard,
} from "@/components/viewer/panels/references/audit-summary";
import { CitationCard } from "@/components/viewer/panels/references/citation-card";
import { ClaimCard } from "@/components/viewer/panels/references/claim-card";
import { useSettings } from "@/hooks/use-app-stores";
import { useCitationCheckSidecar } from "@/hooks/use-citation-check-sidecar";
import { useCitationImport } from "@/hooks/use-citation-import";
import {
	broadcastPaperRefsSidecar,
	usePaperRefsSidecar,
} from "@/hooks/use-paper-refs-sidecar";
import { errorText } from "@/lib/core/error";
import { formatRelativeTime } from "@/lib/core/relative-time";
import { cn } from "@/lib/core/utils";
import { invalidateCitationExtrasCache } from "@/lib/paper/citation-extras";
import {
	attachClaimEvidence,
	type Citation,
	type CitationCheckEntry,
	type CitationClaimEntry,
	enqueueCitationCheck,
	enqueueClaimCheck,
	formatCitationAuditMarkdown,
	isRetryableCheckEntry,
	paperRefsParse,
} from "@/lib/paper/refs";
import { claimFindQuery, evidenceFindQuery } from "@/lib/pdf/find-query";
import { requestPdfFind } from "@/lib/pdf/find-request";
import { copyTextToClipboard } from "@/lib/platform/clipboard";
import {
	notifyAction,
	notifyError,
	notifySuccess,
} from "@/lib/platform/notify";
import { openSettingsWindow } from "@/lib/shell/settings-window";
import { joinVaultPath } from "@/lib/vault/path";
import { openPaper, openPath } from "@/lib/workspace/actions";

type ReferencesPanelProps = {
	vaultPath: string | null;
	/** Vault-relative paper folder of the active document; null = not a paper. */
	paperPath: string | null;
	className?: string;
	/** Hide the pane header for use inside a floating PDF panel. */
	compact?: boolean;
};

/** The two audits the panel shows: reference existence, claim entailment. */
type AuditTab = "references" | "claims";

/** Stable empty list so cards without claims do not re-render unnecessarily. */
const NO_CLAIMS: CitationClaimEntry[] = [];

/** Severity order when sorting references with problems first. */
const REF_SEVERITY_RANK: Record<string, number> = {
	major: 0,
	minor: 1,
	error: 2,
	unchecked: 3,
	verified: 4,
};

/** Severity order when sorting claims with problems first. */
const CLAIM_SEVERITY_RANK: Record<CitationClaimEntry["verdict"], number> = {
	contradicted: 0,
	inconclusive: 1,
	paywalled: 2,
	"no-text": 3,
	error: 4,
	supported: 5,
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
 * Left/right sidebar citation audit panel:
 * - Tier 1: bibliography existence & metadata verification with health dashboard
 * - Tier 2: Antigravity-style claim-to-source provenance viewer
 */
export function ReferencesPanel({
	vaultPath,
	paperPath,
	className,
	compact,
}: ReferencesPanelProps) {
	const { t, i18n } = useTranslation("viewer");
	const { sidecar, loading, setSidecar } = usePaperRefsSidecar(
		vaultPath,
		paperPath,
	);
	const {
		check,
		running: checkRunning,
		claimRunning,
		checkJob,
		claimJob,
	} = useCitationCheckSidecar(vaultPath, paperPath);
	const [parsing, setParsing] = useState(false);
	const [tab, setTab] = useState<AuditTab>("references");
	const [filter, setFilter] = useState("");
	const [statusFilter, setStatusFilter] = useState<CheckStatusFilter>("all");
	const [issuesFirst, setIssuesFirst] = useState(false);
	const [claimCitationId, setClaimCitationId] = useState<string | null>(null);
	const paperPathRef = useRef(paperPath);
	paperPathRef.current = paperPath;

	const { folders, lastImportParentDir, importingId, importCitation } =
		useCitationImport(vaultPath, paperPath, setSidecar);
	const decisionConfigured = useSettings(
		(state) => state.decision.apiKey.trim().length > 0,
	);

	useEffect(() => {
		void paperPath;
		setFilter("");
		setStatusFilter("all");
		setClaimCitationId(null);
		setTab("references");
		setIssuesFirst(false);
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
				invalidateCitationExtrasCache();
				broadcastPaperRefsSidecar(vaultPath, paperPath, parsed);
				if (paperPathRef.current === paperPath) {
					setSidecar(parsed);
				}
				const count = parsed.citations.length;
				if (count === 0) {
					notifySuccess(t("references.parseDoneEmpty"), {
						id: "paper-refs-parse",
					});
				} else if (check) {
					notifyAction(t("references.parseDone", { count }), {
						id: "paper-refs-parse",
						description: t("references.parseDoneMode", {
							mode: parsed.source.mode,
						}),
						actionLabel: t("references.check"),
						onAction: () => void runCheck(),
					});
				} else {
					notifySuccess(t("references.parseDone", { count }), {
						id: "paper-refs-parse",
						description: t("references.parseDoneMode", {
							mode: parsed.source.mode,
						}),
					});
				}
			} catch (error) {
				notifyError(t("references.parseFailed"), {
					description: errorText(error),
				});
			} finally {
				setParsing(false);
			}
		},
		[vaultPath, paperPath, check, runCheck, t, setSidecar],
	);

	const runClaimCheck = useCallback(
		async (force: boolean) => {
			if (!vaultPath || !paperPath) return;
			if (!decisionConfigured) {
				setTab("claims");
				notifyError(t("references.claimsNeedModelTitle"), {
					description: t("references.claimsNeedModelBody"),
					action: {
						label: t("references.claimsOpenModelSettings"),
						onClick: () => openSettingsWindow("experimental"),
					},
				});
				return;
			}
			try {
				await enqueueClaimCheck(vaultPath, paperPath, force);
			} catch (error) {
				notifyError(t("references.claimsFailed"), {
					description: errorText(error),
				});
			}
		},
		[vaultPath, paperPath, decisionConfigured, t],
	);

	// Attach a full text the user supplies for one cited reference, then run an
	// incremental claim check (`force = false`) so already-settled claims are reused.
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
			if (query) requestPdfFind(query, { paperPath });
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

	// Open the cited paper and let its viewer find the passage that settles
	// the claim; the request waits for that viewer to mount.
	const openCited = useCallback(
		(citation: Citation, evidence?: string) => {
			if (!vaultPath || !citation.localMatch) return;
			openPaper(joinVaultPath(vaultPath, citation.localMatch.paperPath));
			const query = evidence ? evidenceFindQuery(evidence) : null;
			if (query) {
				requestPdfFind(query, { paperPath: citation.localMatch.paperPath });
			}
		},
		[vaultPath],
	);

	// Open a full text the user attached for a reference, at the passage that
	// settled the claim when the file is a PDF.
	const openEvidence = useCallback(
		(relPath: string, evidence?: string) => {
			if (!vaultPath) return;
			const absolute = joinVaultPath(vaultPath, relPath);
			openPath(absolute);
			const query =
				evidence && /\.pdf$/i.test(relPath)
					? evidenceFindQuery(evidence)
					: null;
			if (query) requestPdfFind(query, { filePath: absolute });
		},
		[vaultPath],
	);

	const showClaimsFor = useCallback((citationId: string) => {
		setClaimCitationId(citationId);
		setTab("claims");
	}, []);

	const citations = sidecar?.citations ?? [];
	const claims = check?.claims ?? [];
	const byId = useMemo(
		() => new Map(citations.map((c) => [c.id, c])),
		[citations],
	);

	const inspectReference = useCallback(
		(citationId: string) => {
			const target = byId.get(citationId);
			setStatusFilter("all");
			setFilter(
				target?.metadata.title ?? target?.rawKey ?? target?.display ?? "",
			);
			setTab("references");
		},
		[byId],
	);

	const claimsByCitation = useMemo(() => {
		const map = new Map<string, CitationClaimEntry[]>();
		for (const claim of claims) {
			const list = map.get(claim.citationId);
			if (list) list.push(claim);
			else map.set(claim.citationId, [claim]);
		}
		return map;
	}, [claims]);

	const needle = filter.trim().toLowerCase();

	const checkById = useMemo(() => {
		const map = new Map<string, CitationCheckEntry>();
		for (const entry of check?.entries ?? []) {
			map.set(entry.citationId, entry);
		}
		return map;
	}, [check]);

	const retryableFailedCount = useMemo(
		() => (check?.entries ?? []).filter(isRetryableCheckEntry).length,
		[check],
	);

	const exportReport = useCallback(async (): Promise<boolean> => {
		if (!check) return false;
		try {
			await copyTextToClipboard(formatCitationAuditMarkdown(citations, check));
			notifySuccess(t("references.auditExportDone"));
			return true;
		} catch (error) {
			notifyError(errorText(error));
			return false;
		}
	}, [citations, check, t]);

	const haystacks = useMemo(
		() => citations.map(citationFilterHaystack),
		[citations],
	);
	const rows = useMemo(
		() =>
			citations.map((citation, index) => ({ citation, ordinal: index + 1 })),
		[citations],
	);

	const visible = useMemo(() => {
		let list = needle
			? rows.filter((_, index) => haystacks[index].includes(needle))
			: rows;
		if (statusFilter !== "all" && check) {
			list = list.filter(({ citation }) => {
				const status = checkById.get(citation.id)?.status ?? "unchecked";
				return status === statusFilter;
			});
		}
		if (issuesFirst && check) {
			return [...list].sort((a, b) => {
				const statusA = checkById.get(a.citation.id)?.status ?? "unchecked";
				const statusB = checkById.get(b.citation.id)?.status ?? "unchecked";
				const diff =
					(REF_SEVERITY_RANK[statusA] ?? 9) - (REF_SEVERITY_RANK[statusB] ?? 9);
				return diff !== 0 ? diff : a.ordinal - b.ordinal;
			});
		}
		return list;
	}, [rows, haystacks, needle, statusFilter, check, checkById, issuesFirst]);

	const hasTier1Summary = Boolean(check && check.summary.total > 0);
	const refAlertTone: "destructive" | "amber" | null = check
		? check.summary.major > 0
			? "destructive"
			: check.summary.minor > 0
				? "amber"
				: null
		: null;
	const claimAlertTone: "destructive" | "amber" | null = claims.some(
		(c) => c.verdict === "contradicted",
	)
		? "destructive"
		: claims.some((c) => c.verdict === "inconclusive")
			? "amber"
			: null;

	const headerActions =
		paperPath && sidecar ? (
			<>
				<TooltipProvider delayDuration={250}>
					<Tooltip>
						<TooltipTrigger asChild>
							<QuietIconButton
								aria-label={t("references.check")}
								disabled={checkRunning}
								onClick={() => void runCheck()}
							>
								<ShieldCheck
									className={cn("size-3.5", checkRunning && "animate-pulse")}
									aria-hidden
								/>
							</QuietIconButton>
						</TooltipTrigger>
						<TooltipContent side="bottom" className="max-w-64 text-xs">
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
								onClick={() => void runClaimCheck(claims.length > 0)}
							>
								<MessageSquareCheck
									className={cn("size-3.5", claimRunning && "animate-pulse")}
									aria-hidden
								/>
							</QuietIconButton>
						</TooltipTrigger>
						<TooltipContent side="bottom" className="max-w-64 text-xs">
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
									aria-hidden
								/>
							</QuietIconButton>
						</TooltipTrigger>
						<TooltipContent side="bottom" className="max-w-64 text-xs">
							{t("references.reparseTooltip")}
						</TooltipContent>
					</Tooltip>
				</TooltipProvider>
			</>
		) : null;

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
		<div className="flex min-h-0 flex-1 flex-col">
			<AuditTabs
				tab={tab}
				onSelect={setTab}
				referenceCount={citations.length}
				claimCount={claims.length}
				refAlert={refAlertTone}
				claimAlert={claimAlertTone}
			/>

			<div className="flex items-center gap-1.5 border-b border-border/60 px-2 py-1.5">
				<div className="relative min-w-0 flex-1">
					<Search
						className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground/75"
						aria-hidden
					/>
					<Input
						value={filter}
						onChange={(e) => setFilter(e.target.value)}
						placeholder={
							tab === "references"
								? t("references.filterPlaceholder")
								: t("references.claimsFilterPlaceholder")
						}
						className="h-7 pr-6 pl-7 text-xs"
						spellCheck={false}
					/>
					{filter ? (
						<button
							type="button"
							aria-label={t("references.clearFilter")}
							className={cn(
								AUDIT_FOCUS_RING,
								"absolute top-1/2 right-1.5 -translate-y-1/2 p-0.5 text-muted-foreground hover:text-foreground",
							)}
							onClick={() => setFilter("")}
						>
							<X className="size-3" aria-hidden />
						</button>
					) : null}
				</div>
				{hasTier1Summary || claims.length > 0 ? (
					<TooltipProvider delayDuration={250}>
						<Tooltip>
							<TooltipTrigger asChild>
								<button
									type="button"
									aria-pressed={issuesFirst}
									aria-label={
										issuesFirst
											? t("references.sortIssuesFirst")
											: t("references.sortDocOrder")
									}
									className={cn(
										AUDIT_FOCUS_RING,
										"flex size-7 shrink-0 items-center justify-center rounded-md border transition-colors",
										issuesFirst
											? "border-primary/35 bg-primary/10 text-primary"
											: "border-border/60 bg-background/60 text-muted-foreground hover:border-border hover:text-foreground",
									)}
									onClick={() => setIssuesFirst((prev) => !prev)}
								>
									<ArrowUpDown className="size-3.5" aria-hidden />
								</button>
							</TooltipTrigger>
							<TooltipContent side="bottom">
								{issuesFirst
									? t("references.sortIssuesFirst")
									: t("references.sortDocOrder")}
							</TooltipContent>
						</Tooltip>
					</TooltipProvider>
				) : null}
			</div>

			{parsing ? (
				<div
					className="mx-2 mt-2 flex items-center gap-1.5 rounded-xl border border-primary/20 bg-primary/[0.04] px-2.5 py-2 text-[11px] leading-4"
					role="status"
					aria-live="polite"
				>
					<Loader2
						className="size-3 shrink-0 animate-spin text-primary"
						aria-hidden
					/>
					<span className="truncate font-medium text-foreground/90">
						{t("references.parsing")}
					</span>
				</div>
			) : null}
			{checkJob ? (
				<AuditProgressStrip
					job={checkJob}
					label={t("references.checkRunning")}
				/>
			) : null}
			{claimJob ? (
				<AuditProgressStrip
					job={claimJob}
					label={t("references.claimsRunning")}
				/>
			) : null}

			{tab === "references" ? (
				<>
					{hasTier1Summary && check ? (
						<ReferenceAuditSummaryCard
							summary={check.summary}
							visibleCount={visible.length}
							active={statusFilter}
							checkedAt={formatRelativeTime(check.generatedAt, i18n.language)}
							retryableFailedCount={retryableFailedCount}
							running={checkRunning}
							onSelect={setStatusFilter}
							onRecheck={() => void runCheck()}
							onRetryFailed={() => void runRetryFailed()}
							onExportReport={exportReport}
						/>
					) : !checkRunning ? (
						<AuditLauncherCard
							checking={checkRunning}
							claimChecking={claimRunning}
							onRunCheck={() => void runCheck()}
							onRunClaims={() => {
								setTab("claims");
								void runClaimCheck(false);
							}}
						/>
					) : null}

					<div className="agentero-scroll min-h-0 flex-1 overflow-y-auto p-2">
						{visible.length === 0 ? (
							<p className="px-2 py-8 text-center text-xs text-muted-foreground">
								{t("references.noFilterMatch")}
							</p>
						) : (
							<ul className="space-y-1.5">
								{visible.map(({ citation, ordinal }) => (
									<li key={citation.id}>
										<CitationCard
											citation={citation}
											ordinal={ordinal}
											entry={checkById.get(citation.id) ?? null}
											claims={claimsByCitation.get(citation.id) ?? NO_CLAIMS}
											importing={importingId === citation.id}
											folders={folders}
											lastImportParentDir={lastImportParentDir}
											onOpenMatched={openMatched}
											onImport={importCitation}
											onShowClaims={showClaimsFor}
										/>
									</li>
								))}
							</ul>
						)}
					</div>
				</>
			) : (
				<div className="agentero-scroll min-h-0 flex-1 overflow-y-auto p-2">
					<ClaimCheckSection
						claims={claims}
						citationById={byId}
						checkById={checkById}
						hasTier1={hasTier1Summary}
						decisionConfigured={decisionConfigured}
						needle={needle}
						issuesFirst={issuesFirst}
						running={claimRunning}
						citationFilter={claimCitationId}
						onClearCitationFilter={() => setClaimCitationId(null)}
						onRunIncremental={() => void runClaimCheck(false)}
						onRunFull={() => void runClaimCheck(true)}
						onAttachEvidence={(citationId) => void attachEvidence(citationId)}
						onLocate={locateClaim}
						onOpenCited={openCited}
						onOpenEvidence={openEvidence}
						onInspectReference={inspectReference}
						onExportReport={exportReport}
					/>
				</div>
			)}
		</div>
	);

	return (
		<section
			className={cn("flex h-full min-h-0 flex-col overflow-hidden", className)}
			aria-label={t("references.panelAria")}
		>
			{compact ? (
				<div className="flex items-center justify-between gap-1 border-b border-border/60 px-2.5 py-1.5">
					<span className="truncate font-medium text-xs text-foreground/85">
						{t("references.title")}
					</span>
					<span className="flex shrink-0 items-center gap-0.5">
						{headerActions}
					</span>
				</div>
			) : (
				<PaneHeader trailing={headerActions}>
					<BookMarked className="size-4 text-muted-foreground" aria-hidden />
					<span className="font-medium text-sm">{t("references.title")}</span>
				</PaneHeader>
			)}

			{listBody}
		</section>
	);
}

/** References / Claims segmented switcher with live status indicator dots. */
function AuditTabs({
	tab,
	onSelect,
	referenceCount,
	claimCount,
	refAlert,
	claimAlert,
}: {
	tab: AuditTab;
	onSelect: (tab: AuditTab) => void;
	referenceCount: number;
	claimCount: number;
	refAlert: "destructive" | "amber" | null;
	claimAlert: "destructive" | "amber" | null;
}) {
	const { t } = useTranslation("viewer");
	const items: {
		id: AuditTab;
		label: string;
		count: number;
		alert: "destructive" | "amber" | null;
	}[] = [
		{
			id: "references",
			label: t("references.title"),
			count: referenceCount,
			alert: refAlert,
		},
		{
			id: "claims",
			label: t("references.claimsTab"),
			count: claimCount,
			alert: claimAlert,
		},
	];
	return (
		<div className="border-b border-border/60 px-2 py-1.5">
			<div className="flex h-7 min-w-0 items-center rounded-lg bg-muted/80 p-0.5">
				{items.map((item) => {
					const selected = item.id === tab;
					return (
						<button
							key={item.id}
							type="button"
							aria-pressed={selected}
							className={cn(
								"flex h-6 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-[6px] px-2 text-xs leading-none font-medium outline-none transition-all focus-visible:ring-1 focus-visible:ring-ring",
								selected
									? "bg-background text-foreground shadow-xs"
									: "text-muted-foreground hover:text-foreground",
							)}
							onClick={() => onSelect(item.id)}
						>
							<span className="truncate">{item.label}</span>
							<span
								className={cn(
									"inline-flex items-center gap-1 text-[11px] tabular-nums",
									item.alert === "destructive"
										? "font-semibold text-destructive"
										: "opacity-75",
								)}
							>
								{item.count}
								{item.alert ? (
									<span
										className={cn(
											"size-1.5 rounded-full",
											item.alert === "destructive"
												? "bg-destructive"
												: "bg-amber-500",
										)}
										aria-hidden
									/>
								) : null}
							</span>
						</button>
					);
				})}
			</div>
		</div>
	);
}

/** Tier-2 tab body: provenance summary card, filters, and claim cards. */
function ClaimCheckSection({
	claims,
	citationById,
	checkById,
	hasTier1,
	decisionConfigured,
	needle,
	issuesFirst,
	running,
	citationFilter,
	onClearCitationFilter,
	onRunIncremental,
	onRunFull,
	onAttachEvidence,
	onLocate,
	onOpenCited,
	onOpenEvidence,
	onInspectReference,
	onExportReport,
}: {
	claims: CitationClaimEntry[];
	citationById: Map<string, Citation>;
	checkById: Map<string, CitationCheckEntry>;
	hasTier1: boolean;
	decisionConfigured: boolean;
	needle: string;
	issuesFirst: boolean;
	running: boolean;
	citationFilter: string | null;
	onClearCitationFilter: () => void;
	onRunIncremental: () => void;
	onRunFull: () => void;
	onAttachEvidence: (citationId: string) => void;
	onLocate: (sentence: string) => void;
	onOpenCited: (citation: Citation, evidence?: string) => void;
	onOpenEvidence: (relPath: string, evidence?: string) => void;
	onInspectReference: (citationId: string) => void;
	onExportReport: () => Promise<boolean>;
}) {
	const { t } = useTranslation("viewer");
	const [filter, setFilter] = useState<string>("all");

	const scoped = useMemo(
		() =>
			citationFilter
				? claims.filter((claim) => claim.citationId === citationFilter)
				: claims,
		[claims, citationFilter],
	);

	const counts = useMemo(() => {
		const map = new Map<string, number>();
		for (const claim of scoped) {
			map.set(claim.verdict, (map.get(claim.verdict) ?? 0) + 1);
		}
		return map;
	}, [scoped]);

	const active = filter !== "all" && counts.has(filter) ? filter : "all";

	const visible = useMemo(() => {
		const filtered = scoped.filter((claim) => {
			if (active !== "all" && claim.verdict !== active) return false;
			if (!needle) return true;
			const title = citationById.get(claim.citationId)?.metadata.title ?? "";
			const rationale = claim.rationale ?? "";
			const evidence = claim.evidence ?? "";
			return (
				claim.sentence.toLowerCase().includes(needle) ||
				title.toLowerCase().includes(needle) ||
				rationale.toLowerCase().includes(needle) ||
				evidence.toLowerCase().includes(needle)
			);
		});
		if (!issuesFirst) return filtered;
		return [...filtered].sort(
			(a, b) =>
				(CLAIM_SEVERITY_RANK[a.verdict] ?? 9) -
				(CLAIM_SEVERITY_RANK[b.verdict] ?? 9),
		);
	}, [scoped, active, needle, citationById, issuesFirst]);

	const scopedTitle = citationFilter
		? citationById.get(citationFilter)?.metadata.title
		: undefined;

	const missingModelBanner = !decisionConfigured ? (
		<div className="mb-2.5 rounded-xl border border-amber-500/35 bg-amber-500/[0.06] p-2.5 text-left">
			<div className="flex items-start gap-2">
				<AlertTriangle
					className="mt-0.5 size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
					aria-hidden
				/>
				<div className="min-w-0 flex-1">
					<p className="font-medium text-xs text-foreground">
						{t("references.claimsNeedModelTitle")}
					</p>
					<p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
						{t("references.claimsNeedModelBody")}
					</p>
					<Button
						type="button"
						size="sm"
						variant="outline"
						className="mt-2 h-7 gap-1.5 text-xs"
						onClick={() => openSettingsWindow("experimental")}
					>
						<Settings className="size-3" aria-hidden />
						{t("references.claimsOpenModelSettings")}
					</Button>
				</div>
			</div>
		</div>
	) : null;

	if (claims.length === 0) {
		return (
			<div className="flex flex-col items-center px-3 py-6 text-center">
				{missingModelBanner ? (
					<div className="w-full">{missingModelBanner}</div>
				) : null}
				<div className="flex size-11 items-center justify-center rounded-2xl bg-primary/10 text-primary">
					<MessageSquareCheck className="size-5" aria-hidden />
				</div>
				<p className="mt-3 font-medium text-sm text-foreground">
					{t("references.claims")}
				</p>
				<p className="mt-1 max-w-[16rem] text-xs leading-relaxed text-muted-foreground">
					{running
						? t("references.claimsRunning")
						: t("references.claimsEmpty")}
				</p>
				<ol className="mt-4 w-full space-y-2 rounded-xl border border-border/60 bg-muted/30 p-3 text-left text-[11px] leading-4 text-muted-foreground">
					<li className="flex items-start gap-2">
						<FileText
							className="mt-0.5 size-3.5 shrink-0 text-primary/80"
							aria-hidden
						/>
						<span>{t("references.claimsStep1")}</span>
					</li>
					<li className="flex items-start gap-2">
						<BookOpen
							className="mt-0.5 size-3.5 shrink-0 text-primary/80"
							aria-hidden
						/>
						<span>{t("references.claimsStep2")}</span>
					</li>
					<li className="flex items-start gap-2">
						<CheckCircle2
							className="mt-0.5 size-3.5 shrink-0 text-emerald-600 dark:text-emerald-500"
							aria-hidden
						/>
						<span>{t("references.claimsStep3")}</span>
					</li>
				</ol>
				{!hasTier1 && !running ? (
					<p className="mt-2.5 text-[11px] leading-4 text-muted-foreground">
						{t("references.claimsTier1Tip")}
					</p>
				) : null}
				{running ? null : (
					<Button
						type="button"
						size="sm"
						className="mt-4 w-full gap-1.5"
						onClick={onRunIncremental}
					>
						<MessageSquareCheck className="size-3.5" aria-hidden />
						{t("references.claims")}
					</Button>
				)}
			</div>
		);
	}

	return (
		<section>
			{missingModelBanner}
			<ClaimAuditSummaryCard
				total={scoped.length}
				counts={counts}
				active={active}
				scopedTitle={scopedTitle ?? citationFilter ?? undefined}
				running={running}
				onSelect={setFilter}
				onClearScope={onClearCitationFilter}
				onRetryUnsettled={onRunIncremental}
				onRecheckAll={onRunFull}
				onExportReport={onExportReport}
			/>
			{visible.length === 0 ? (
				<p className="px-2 py-8 text-center text-xs text-muted-foreground">
					{t("references.claimsNoFilterMatch")}
				</p>
			) : (
				<ul className="space-y-1.5">
					{visible.map((claim) => (
						<li key={claim.claimId}>
							<ClaimCard
								claim={claim}
								citation={citationById.get(claim.citationId)}
								checkEntry={checkById.get(claim.citationId) ?? null}
								onAttachEvidence={onAttachEvidence}
								onLocate={onLocate}
								onOpenCited={onOpenCited}
								onOpenEvidence={onOpenEvidence}
								onInspectReference={onInspectReference}
							/>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}
