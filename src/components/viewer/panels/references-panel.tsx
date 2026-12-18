import { open } from "@tauri-apps/plugin-dialog";
import {
	AlertCircle,
	AlertTriangle,
	ArrowUpRight,
	BookCheck,
	BookMarked,
	CheckCircle2,
	CircleDashed,
	CircleHelp,
	CircleSlash,
	FileQuestion,
	Import,
	Loader2,
	Lock,
	MessageSquareCheck,
	RefreshCw,
	Search,
	ShieldCheck,
	XCircle,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { PaneHeader } from "@/components/shell/pane-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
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
import type { JobSnapshot } from "@/generated/bindings";
import { useCitationCheckSidecar } from "@/hooks/use-citation-check-sidecar";
import { useCitationImport } from "@/hooks/use-citation-import";
import { usePaperRefsSidecar } from "@/hooks/use-paper-refs-sidecar";
import { errorText } from "@/lib/core/error";
import { formatRelativeTime } from "@/lib/core/relative-time";
import { cn } from "@/lib/core/utils";
import { requestJobCancel } from "@/lib/jobs/job-center";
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
import { claimFindQuery, evidenceFindQuery } from "@/lib/pdf/find-query";
import { requestPdfFind } from "@/lib/pdf/find-request";
import { copyTextToClipboard } from "@/lib/platform/clipboard";
import { openExternalUrl } from "@/lib/platform/open-external";
import { notifyError, notifySuccess } from "@/lib/shell/notify";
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

/** Keyboard focus ring for the panel's bare buttons: chips, inline links, card rows. */
const FOCUS_RING =
	"rounded-sm outline-none focus-visible:ring-1 focus-visible:ring-ring";

/** The two audits the panel shows: reference existence, claim entailment. */
type AuditTab = "references" | "claims";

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
 * matched library papers, import unmatched ones via the magic-wand pipeline)
 * and, on its own tab, the tier-2 claim verdicts.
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
	const [claimCitationId, setClaimCitationId] = useState<string | null>(null);
	const paperPathRef = useRef(paperPath);
	paperPathRef.current = paperPath;

	const { folders, lastImportParentDir, importingId, importCitation } =
		useCitationImport(vaultPath, paperPath, setSidecar);

	// biome-ignore lint/correctness/useExhaustiveDependencies: paperPath is the effect trigger, not a value read inside the effect.
	useEffect(() => {
		setFilter("");
		setStatusFilter("all");
		setClaimCitationId(null);
		setTab("references");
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
	const claimsByCitation = useMemo(() => {
		const map = new Map<string, ClaimEntry[]>();
		for (const claim of claims) {
			const list = map.get(claim.citationId);
			if (list) list.push(claim);
			else map.set(claim.citationId, [claim]);
		}
		return map;
	}, [claims]);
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
								onClick={() => void runClaimCheck()}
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
						<TooltipContent side="bottom">
							{t("references.reparse")}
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
				claimAlert={claims.some((claim) => claim.verdict === "contradicted")}
			/>
			<div className="border-b px-2 py-1.5">
				<Input
					value={filter}
					onChange={(e) => setFilter(e.target.value)}
					placeholder={
						tab === "references"
							? t("references.filterPlaceholder")
							: t("references.claimsFilterPlaceholder")
					}
					className="h-7 text-sm"
					spellCheck={false}
				/>
			</div>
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
					{check && check.summary.total > 0 ? (
						<CitationCheckSummaryRow
							summary={check.summary}
							visibleCount={visible.length}
							active={statusFilter}
							checkedAt={formatRelativeTime(check.generatedAt, i18n.language)}
							onSelect={setStatusFilter}
							onRetryFailed={() => void runRetryFailed()}
						/>
					) : null}
					<div className="agentero-scroll min-h-0 flex-1 overflow-y-auto p-2">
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
						needle={needle}
						running={claimRunning}
						citationFilter={claimCitationId}
						onClearCitationFilter={() => setClaimCitationId(null)}
						onRun={() => void runClaimCheck()}
						onAttachEvidence={(citationId) => void attachEvidence(citationId)}
						onLocate={locateClaim}
						onOpenCited={openCited}
						onOpenEvidence={openEvidence}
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
				// Compact rail (the PDF left panel — the only mount today):
				// a slim action row carries the controls the full header owns.
				<div className="flex items-center justify-between gap-1 border-b px-2 py-1">
					<span className="truncate text-caption text-muted-foreground">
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

type CitationCheckSummary =
	import("@/lib/paper/refs").CitationCheckSidecar["summary"];
type CheckStatusFilter =
	| "all"
	| "verified"
	| "minor"
	| "major"
	| "error"
	| "unchecked";

type ClaimEntry = import("@/lib/paper/refs").CitationClaimEntry;

/** Stable empty list: a reference without claims must not re-render on every parent render. */
const NO_CLAIMS: ClaimEntry[] = [];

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
 * How each verdict reads. Every one of them is settled, so none of them may
 * look like work in progress; what still needs the reader is amber.
 */
const CLAIM_VERDICT_LOOK: Record<
	ClaimEntry["verdict"],
	{ icon: typeof CheckCircle2; tone: string; edge?: string }
> = {
	supported: {
		icon: CheckCircle2,
		tone: "text-emerald-600 dark:text-emerald-500",
		edge: "border-l-2 border-l-emerald-500/60",
	},
	contradicted: {
		icon: XCircle,
		tone: "text-destructive",
		edge: "border-l-2 border-l-destructive/70",
	},
	inconclusive: {
		icon: CircleHelp,
		tone: "text-amber-600 dark:text-amber-500",
		edge: "border-l-2 border-l-amber-500/60",
	},
	"no-text": { icon: FileQuestion, tone: "text-muted-foreground" },
	paywalled: { icon: Lock, tone: "text-amber-600 dark:text-amber-500" },
	error: { icon: AlertCircle, tone: "text-muted-foreground" },
};

/** Longer quotes are worth reading in full; shorter ones always fit. */
const LONG_EVIDENCE_CHARS = 160;

/**
 * References / claims switch. Claims live on their own tab: burying them
 * under a 60-entry reference list made the second audit undiscoverable.
 */
function AuditTabs({
	tab,
	onSelect,
	referenceCount,
	claimCount,
	claimAlert,
}: {
	tab: AuditTab;
	onSelect: (tab: AuditTab) => void;
	referenceCount: number;
	claimCount: number;
	/** A contradicted claim exists: the count asks for a look. */
	claimAlert: boolean;
}) {
	const { t } = useTranslation("viewer");
	const items: {
		id: AuditTab;
		label: string;
		count: number;
		alert?: boolean;
	}[] = [
		{ id: "references", label: t("references.title"), count: referenceCount },
		{
			id: "claims",
			label: t("references.claimsTab"),
			count: claimCount,
			alert: claimAlert,
		},
	];
	return (
		<div className="border-b px-2 py-1.5">
			<div className="flex h-6 min-w-0 items-center rounded-md bg-muted p-0.5">
				{items.map((item) => {
					const selected = item.id === tab;
					return (
						<button
							key={item.id}
							type="button"
							aria-pressed={selected}
							className={cn(
								"flex h-5 min-w-0 flex-1 items-center justify-center gap-1 rounded-[5px] px-1.5 text-caption leading-none font-medium outline-none transition-colors focus-visible:ring-1 focus-visible:ring-ring",
								selected
									? "bg-background text-foreground shadow-raised"
									: "text-muted-foreground hover:text-foreground",
							)}
							onClick={() => onSelect(item.id)}
						>
							<span className="truncate">{item.label}</span>
							<span
								className={cn(
									"tabular-nums",
									item.alert ? "text-destructive" : "opacity-70",
								)}
							>
								{item.count}
							</span>
						</button>
					);
				})}
			</div>
		</div>
	);
}

/** Progress and a cancel button for a running check, above the list. */
function AuditProgressStrip({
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
			className="border-b px-2 py-1.5"
			role="status"
			aria-live="polite"
			aria-label={text}
		>
			<div className="flex items-center gap-1.5 text-[11px] leading-4">
				<Loader2
					className="size-3 shrink-0 animate-spin text-muted-foreground"
					aria-hidden
				/>
				<span className="truncate text-muted-foreground">{text}</span>
				{percent != null ? (
					<span className="ml-auto tabular-nums text-muted-foreground">
						{percent}%
					</span>
				) : null}
				<button
					type="button"
					className={cn(
						FOCUS_RING,
						"shrink-0 text-primary hover:underline disabled:text-muted-foreground disabled:no-underline",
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
					"mt-1 h-1",
					percent == null && "animate-pulse opacity-70",
				)}
			/>
		</div>
	);
}

/**
 * Tier-2 tab body: every in-text claim with its verdict and the verbatim
 * evidence passage, or the entry point that starts the check.
 */
function ClaimCheckSection({
	claims,
	citationById,
	needle,
	running,
	citationFilter,
	onClearCitationFilter,
	onRun,
	onAttachEvidence,
	onLocate,
	onOpenCited,
	onOpenEvidence,
}: {
	claims: ClaimEntry[];
	citationById: Map<string, Citation>;
	needle: string;
	running: boolean;
	/** Only claims citing this reference, when a reference card sent us here. */
	citationFilter: string | null;
	onClearCitationFilter: () => void;
	onRun: () => void;
	onAttachEvidence: (citationId: string) => void;
	onLocate: (sentence: string) => void;
	onOpenCited: (citation: Citation, evidence?: string) => void;
	onOpenEvidence: (relPath: string, evidence?: string) => void;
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
	// A verdict the current scope does not contain would hide every claim.
	const active = filter !== "all" && counts.has(filter) ? filter : "all";
	const visible = useMemo(
		() =>
			scoped.filter((claim) => {
				if (active !== "all" && claim.verdict !== active) return false;
				if (!needle) return true;
				const title = citationById.get(claim.citationId)?.metadata.title ?? "";
				return (
					claim.sentence.toLowerCase().includes(needle) ||
					title.toLowerCase().includes(needle)
				);
			}),
		[scoped, active, needle, citationById],
	);
	const inconclusive = counts.get("inconclusive") ?? 0;
	const scopedTitle = citationFilter
		? citationById.get(citationFilter)?.metadata.title
		: undefined;

	if (claims.length === 0) {
		return (
			<PanelEmptyState
				icon={<MessageSquareCheck className="size-5" aria-hidden />}
				text={
					running ? t("references.claimsRunning") : t("references.claimsEmpty")
				}
			>
				{running ? null : (
					<Button type="button" variant="outline" size="sm" onClick={onRun}>
						{t("references.claims")}
					</Button>
				)}
			</PanelEmptyState>
		);
	}

	return (
		<section>
			{citationFilter ? (
				<div className="flex items-center gap-1 pb-1 text-[11px] leading-4">
					<span className="truncate text-muted-foreground">
						{t("references.claimsOnlyCitation", {
							title: scopedTitle ?? citationFilter,
						})}
					</span>
					<button
						type="button"
						className={cn(FOCUS_RING, "shrink-0 text-primary hover:underline")}
						onClick={onClearCitationFilter}
					>
						{t("references.checkShowAll")}
					</button>
				</div>
			) : null}
			<div className="flex flex-wrap items-center gap-1 pb-1 text-[11px] leading-4">
				<button
					type="button"
					aria-pressed={active === "all"}
					className={cn(
						FOCUS_RING,
						"rounded-full border px-1.5 py-0.5 transition-colors",
						active === "all"
							? "border-primary/40 bg-primary/10 text-foreground"
							: "border-border/60 text-muted-foreground hover:text-foreground",
					)}
					onClick={() => setFilter("all")}
				>
					{t("references.claimsFilterAll")}
					{` · ${scoped.length}`}
				</button>
				{CLAIM_VERDICT_ORDER.filter((verdict) => counts.get(verdict)).map(
					(verdict) => (
						<button
							key={verdict}
							type="button"
							aria-pressed={active === verdict}
							className={cn(
								FOCUS_RING,
								"rounded-full border px-1.5 py-0.5 transition-colors",
								active === verdict
									? "border-primary/40 bg-primary/10 text-foreground"
									: "border-border/60 text-muted-foreground hover:text-foreground",
							)}
							onClick={() => setFilter(active === verdict ? "all" : verdict)}
						>
							{t(`references.claimVerdict.${verdict}`)} · {counts.get(verdict)}
						</button>
					),
				)}
			</div>
			{inconclusive > 0 && active !== "inconclusive" ? (
				<p className="px-1 pb-1 text-[11px] leading-4 text-muted-foreground">
					{t("references.claimsReviewHint", { count: inconclusive })}
				</p>
			) : null}
			{visible.length === 0 ? (
				<p className="px-2 py-6 text-center text-muted-foreground text-xs">
					{t("references.claimsNoFilterMatch")}
				</p>
			) : (
				<ul className="space-y-1">
					{visible.map((claim) => (
						<li key={claim.claimId}>
							<ClaimCard
								claim={claim}
								citation={citationById.get(claim.citationId)}
								onAttachEvidence={onAttachEvidence}
								onLocate={onLocate}
								onOpenCited={onOpenCited}
								onOpenEvidence={onOpenEvidence}
							/>
						</li>
					))}
				</ul>
			)}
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
	onOpenEvidence,
}: {
	claim: ClaimEntry;
	citation?: Citation;
	onAttachEvidence: (citationId: string) => void;
	onLocate: (sentence: string) => void;
	onOpenCited: (citation: Citation, evidence?: string) => void;
	onOpenEvidence: (relPath: string, evidence?: string) => void;
}) {
	const { t } = useTranslation("viewer");
	const [expanded, setExpanded] = useState(false);
	const [copied, setCopied] = useState(false);
	const verdict = claim.verdict;
	const { icon: Icon, tone, edge } = CLAIM_VERDICT_LOOK[verdict];
	const evidence = claim.evidence ?? "";
	const evidencePath = claim.evidencePath;
	const sourceLabel =
		claim.evidenceSource === "library" ||
		claim.evidenceSource === "open-access-pdf" ||
		claim.evidenceSource === "attached"
			? t(`references.claimsEvidenceSource.${claim.evidenceSource}`)
			: null;
	const needsText =
		verdict === "paywalled" || verdict === "no-text" || verdict === "error";
	return (
		<PanelCard className={edge}>
			<button
				type="button"
				className={cn(
					FOCUS_RING,
					"group flex w-full items-start gap-1 text-left",
				)}
				title={t("references.claimsLocate")}
				onClick={() => onLocate(claim.sentence)}
			>
				<Search
					className="mt-0.5 size-3 shrink-0 text-muted-foreground/60 transition-colors group-hover:text-foreground"
					aria-hidden
				/>
				<span className="line-clamp-3 text-xs leading-relaxed text-foreground group-hover:underline">
					{claim.sentence}
				</span>
			</button>
			<div className="mt-1 flex items-center gap-1.5">
				<Icon className={cn("size-3.5 shrink-0", tone)} aria-hidden />
				<span className={cn("text-caption", tone)}>
					{t(`references.claimVerdict.${verdict}`)}
				</span>
				{citation?.metadata.title ? (
					citation.localMatch ? (
						<button
							type="button"
							className={cn(
								FOCUS_RING,
								"truncate text-left text-muted-foreground text-[11px] hover:text-foreground hover:underline",
							)}
							title={
								evidence
									? t("references.claimsOpenCitedAtEvidence")
									: t("references.claimsOpenCited")
							}
							onClick={() => onOpenCited(citation, evidence)}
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
			{needsText ? (
				<button
					type="button"
					className={cn(
						FOCUS_RING,
						"mt-1 text-[11px] leading-4 text-primary hover:underline",
					)}
					onClick={() => onAttachEvidence(claim.citationId)}
				>
					{t("references.claimsAttach")}
				</button>
			) : null}
			{evidence ? (
				<div className="mt-1.5">
					<blockquote
						className={cn(
							"border-l-2 border-border/60 pl-2 text-[11px] leading-4 text-muted-foreground italic",
							expanded ? "whitespace-pre-line" : "line-clamp-3",
						)}
					>
						{evidence}
					</blockquote>
					<div className="mt-1 flex items-center gap-2 pl-2 text-[11px] leading-4 text-muted-foreground">
						{sourceLabel ? (
							evidencePath ? (
								<button
									type="button"
									className={cn(
										FOCUS_RING,
										"truncate text-left hover:text-foreground hover:underline",
									)}
									title={
										/\.pdf$/i.test(evidencePath)
											? t("references.claimsOpenCitedAtEvidence")
											: t("references.claimsOpenAttached")
									}
									onClick={() => onOpenEvidence(evidencePath, evidence)}
								>
									{sourceLabel}
								</button>
							) : (
								<span className="truncate">{sourceLabel}</span>
							)
						) : null}
						{evidence.length > LONG_EVIDENCE_CHARS ? (
							<button
								type="button"
								className={cn(
									FOCUS_RING,
									"shrink-0 hover:text-foreground hover:underline",
								)}
								onClick={() => setExpanded((value) => !value)}
							>
								{expanded
									? t("references.claimsCollapseEvidence")
									: t("references.claimsExpandEvidence")}
							</button>
						) : null}
						<button
							type="button"
							className={cn(
								FOCUS_RING,
								"ml-auto shrink-0 hover:text-foreground hover:underline",
							)}
							onClick={() => {
								void copyTextToClipboard(evidence).then(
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
								: t("references.claimsCopyEvidence")}
						</button>
					</div>
				</div>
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
	checkedAt,
	onSelect,
	onRetryFailed,
}: {
	summary: CitationCheckSummary;
	/** Rows currently visible (text filter + status filter applied). */
	visibleCount: number;
	active: CheckStatusFilter;
	/** Relative time of the last run; "" when unknown. */
	checkedAt: string;
	onSelect: (next: CheckStatusFilter) => void;
	onRetryFailed: () => void;
}) {
	const { t } = useTranslation("viewer");
	const unchecked =
		summary.total -
		summary.verified -
		summary.minor -
		summary.major -
		summary.failed;
	const chips: {
		id: Exclude<CheckStatusFilter, "all">;
		count: number;
		icon: typeof CheckCircle2;
		className: string;
		label: string;
	}[] = [
		{
			id: "verified",
			count: summary.verified,
			icon: CheckCircle2,
			className: "text-emerald-600 dark:text-emerald-500",
			label: t("references.checkStatus.verified", { count: summary.verified }),
		},
		{
			id: "minor",
			count: summary.minor,
			icon: AlertTriangle,
			className: "text-amber-500",
			label: t("references.checkStatus.minor", { count: summary.minor }),
		},
		{
			id: "major",
			count: summary.major,
			icon: CircleSlash,
			className: "text-destructive",
			label: t("references.checkStatus.major", { count: summary.major }),
		},
		{
			id: "error",
			count: summary.failed,
			icon: AlertCircle,
			className: "text-amber-500",
			label: t("references.checkFailedCount", { count: summary.failed }),
		},
		{
			id: "unchecked",
			count: unchecked,
			icon: CircleDashed,
			className: "text-muted-foreground",
			label: t("references.checkUnchecked", { count: unchecked }),
		},
	];
	const filterable = chips.filter((chip) => chip.count > 0);
	return (
		<div className="flex flex-wrap items-center gap-1 border-b px-2 py-1.5 text-[11px] leading-4">
			{filterable.map(({ id, icon: Icon, className, label }) => (
				<button
					key={id}
					type="button"
					aria-pressed={active === id}
					className={cn(
						FOCUS_RING,
						"flex items-center gap-1 rounded-full border px-1.5 py-0.5 transition-colors",
						active === id
							? "border-primary/40 bg-primary/10 text-foreground"
							: "border-border/60 text-muted-foreground hover:text-foreground",
					)}
					onClick={() => onSelect(active === id ? "all" : id)}
				>
					<Icon className={cn("size-3", className)} aria-hidden />
					{label}
				</button>
			))}
			{active !== "all" ? (
				<button
					type="button"
					className={cn(
						FOCUS_RING,
						"rounded-full px-1.5 py-0.5 text-muted-foreground hover:text-foreground",
					)}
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
				{checkedAt ? ` · ${checkedAt}` : ""}
			</span>
			{summary.failed > 0 ? (
				<p className="flex w-full flex-wrap items-center gap-1 pl-1 text-amber-600 dark:text-amber-500">
					{t("references.checkRetryHint")}
					<button
						type="button"
						className={cn(FOCUS_RING, "underline hover:no-underline")}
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
	claims,
	onShowClaims,
}: {
	citation: Citation;
	ordinal: number;
	entry: import("@/lib/paper/refs").CitationCheckEntry | null;
	claims: ClaimEntry[];
	onShowClaims: (citationId: string) => void;
}) {
	const { t } = useTranslation("viewer");
	const m = citation.metadata;
	const [copied, setCopied] = useState(false);
	const [allIssues, setAllIssues] = useState(false);
	const matched = Boolean(citation.localMatch);
	const status = entry?.status;
	const matchedRecord = entry?.matched ?? null;
	const issues = entry?.issues ?? [];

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
					<AlertCircle
						className="size-3 shrink-0 text-amber-500"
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
			{claims.length > 0 ? (
				<button
					type="button"
					className={cn(
						FOCUS_RING,
						"mt-1 flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[11px] leading-4 transition-colors",
						claims.some((claim) => claim.verdict === "contradicted")
							? "border-destructive/40 text-destructive"
							: "border-border/60 text-muted-foreground hover:text-foreground",
					)}
					onClick={(event) => {
						event.stopPropagation();
						onShowClaims(citation.id);
					}}
				>
					<MessageSquareCheck className="size-3" aria-hidden />
					{t("references.claimsCitedCount", { count: claims.length })}
				</button>
			) : null}
			{issues.length > 0 ? (
				<ul className="mt-1 space-y-0.5">
					{(allIssues ? issues : issues.slice(0, 2)).map((issue) => (
						<li
							key={`${issue.field}-${issue.message}`}
							className={cn(
								"line-clamp-2 text-[11px] leading-4",
								entry?.status === "major"
									? "text-destructive/90"
									: "text-amber-600 dark:text-amber-500",
							)}
						>
							{issue.message}
						</li>
					))}
					{issues.length > 2 && !allIssues ? (
						<li>
							<button
								type="button"
								className={cn(
									FOCUS_RING,
									"text-[11px] leading-4 text-muted-foreground hover:text-foreground hover:underline",
								)}
								aria-label={t("references.checkShowAllIssues")}
								onClick={(event) => {
									event.stopPropagation();
									setAllIssues(true);
								}}
							>
								+{issues.length - 2}
							</button>
						</li>
					) : null}
				</ul>
			) : null}
			{matchedRecord && status !== "verified" ? (
				<div className="mt-1 flex items-baseline gap-2">
					<button
						type="button"
						className={cn(
							FOCUS_RING,
							"min-w-0 flex-1 truncate text-left text-[11px] leading-4 text-primary hover:underline",
						)}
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
						className={cn(
							FOCUS_RING,
							"shrink-0 text-[11px] leading-4 text-primary hover:underline",
						)}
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
	claims,
	importing,
	folders,
	lastImportParentDir,
	onOpenMatched,
	onImport,
	onShowClaims,
}: {
	citation: Citation;
	/** 1-based position in the full (unfiltered) sidecar list. */
	ordinal: number;
	/** Citation-check verdict for this reference, `null` when unchecked. */
	entry: import("@/lib/paper/refs").CitationCheckEntry | null;
	/** In-text claims that cite this reference. */
	claims: ClaimEntry[];
	importing: boolean;
	folders: string[];
	lastImportParentDir: string;
	onOpenMatched: (citation: Citation) => void;
	onImport: (citation: Citation, parentDir: string) => void;
	onShowClaims: (citationId: string) => void;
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
						claims={claims}
						onShowClaims={onShowClaims}
					/>
				</PanelCardButton>
			) : (
				<div className="block w-full rounded-md text-left">
					<ReferenceCardBody
						citation={citation}
						ordinal={ordinal}
						entry={entry}
						claims={claims}
						onShowClaims={onShowClaims}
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
