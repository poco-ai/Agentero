import { open } from "@tauri-apps/plugin-dialog";
import {
	ArrowUpDown,
	BookMarked,
	BookOpen,
	CircleCheck,
	FileText,
	KeyRound,
	LoaderCircle,
	MessageSquareCheck,
	RefreshCw,
	Search,
	Settings,
	ShieldCheck,
	TriangleAlert,
	X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { QuietIconButton } from "@/components/shared/quiet-icon-button";
import {
	SegmentedControl,
	type SegmentedOption,
} from "@/components/shared/segmented-control";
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
} from "@/components/writing/audit/audit-summary";
import { CitationCard } from "@/components/writing/audit/citation-card";
import { ClaimCard } from "@/components/writing/audit/claim-card";
import { StructureFindingRow } from "@/components/writing/audit/structure-finding-row";
import { useSettings, useVaultStore } from "@/hooks/use-app-stores";
import { usePapersOrgFolders } from "@/hooks/use-papers-org-folders";
import { errorText } from "@/lib/core/error";
import { formatRelativeTime } from "@/lib/core/relative-time";
import { cn } from "@/lib/core/utils";
import { lookupSubmit } from "@/lib/paper/import-actions";
import { currentLookupParentDir } from "@/lib/paper/library-actions";
import type { Citation } from "@/lib/paper/refs";
import { evidenceFindQuery } from "@/lib/pdf/find-query";
import { requestPdfFind } from "@/lib/pdf/find-request";
import { copyTextToClipboard } from "@/lib/platform/clipboard";
import { notifyError, notifySuccess } from "@/lib/platform/notify";
import { openSettingsWindow } from "@/lib/shell/settings-window";
import {
	invalidateTexProjectIndex,
	notifyTexProjectFilesChanged,
} from "@/lib/tex/project-index";
import { joinVaultPath } from "@/lib/vault/path";
import { openPaper, openPath } from "@/lib/workspace/actions";
import { applyDiskChange } from "@/lib/workspace/persistence";
import { navigateTexSource } from "@/lib/workspace/tex/editor-navigation";
import { flushAllTextEditors } from "@/lib/workspace/text-editor-flush";
import {
	applyCitationCorrection,
	attachClaimEvidence,
	type BibEntrySite,
	type CitationCheckEntry,
	type CitationClaimEntry,
	citationAuditStore,
	citationImportIdentifier,
	enqueueCitationCheck,
	enqueueClaimCheck,
	formatCitationAuditMarkdown,
	isRetryableCheckEntry,
	refreshCitationAudit,
	type StructureFinding,
	structureFindingMessage,
} from "@/lib/writing/citation-audit";

type AuditTab = "references" | "claims" | "keys";
type StructureKindFilter =
	| "all"
	| "missing-key"
	| "duplicate-key"
	| "unused-entry";

const NO_CLAIMS: CitationClaimEntry[] = [];

const REF_SEVERITY_RANK: Record<string, number> = {
	major: 0,
	minor: 1,
	error: 2,
	unchecked: 3,
	verified: 4,
};

const CLAIM_SEVERITY_RANK: Record<CitationClaimEntry["verdict"], number> = {
	contradicted: 0,
	inconclusive: 1,
	paywalled: 2,
	"no-text": 3,
	error: 4,
	supported: 5,
};

function citationFilterHaystack(citation: Citation): string {
	const m = citation.metadata;
	return [
		citation.rawKey,
		citation.display,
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

export function CitationAuditPanel({
	onClose,
	className,
}: {
	onClose?: () => void;
	className?: string;
}) {
	const { t, i18n } = useTranslation("citationAudit");
	const vaultPath = useStore(citationAuditStore, (state) => state.vaultPath);
	const texPath = useStore(citationAuditStore, (state) => state.texPath);
	const audit = useStore(citationAuditStore, (state) => state.audit);
	const loading = useStore(citationAuditStore, (state) => state.loading);
	const checkJob = useStore(citationAuditStore, (state) => state.checkJob);
	const claimJob = useStore(citationAuditStore, (state) => state.claimJob);
	const checkRunning = Boolean(checkJob);
	const claimRunning = Boolean(claimJob);

	const tree = useVaultStore((s) => s.tree);
	const folders = usePapersOrgFolders(vaultPath, tree);
	const [lastImportParentDir, setLastImportParentDir] = useState(
		currentLookupParentDir,
	);
	const [importingId, setImportingId] = useState<string | null>(null);
	const [applyingId, setApplyingId] = useState<string | null>(null);

	const [tab, setTab] = useState<AuditTab>("references");
	const [filter, setFilter] = useState("");
	const [statusFilter, setStatusFilter] = useState<CheckStatusFilter>("all");
	const [structureFilter, setStructureFilter] =
		useState<StructureKindFilter>("all");
	const [issuesFirst, setIssuesFirst] = useState(false);
	const [claimCitationId, setClaimCitationId] = useState<string | null>(null);

	const decisionConfigured = useSettings(
		(state) => state.decision.apiKey.trim().length > 0,
	);
	const standaloneBib = Boolean(audit?.standaloneBib);

	useEffect(() => {
		void texPath;
		setFilter("");
		setStatusFilter("all");
		setStructureFilter("all");
		setClaimCitationId(null);
		setTab("references");
		setIssuesFirst(false);
		setApplyingId(null);
		setImportingId(null);
	}, [texPath]);

	useEffect(() => {
		if (standaloneBib && tab === "claims") {
			setTab("references");
		}
	}, [standaloneBib, tab]);

	const citations = audit?.citations ?? [];
	const check = audit?.sidecar ?? null;
	const claims = check?.claims ?? [];
	const structure = audit?.structure ?? [];

	const siteByKey = useMemo(() => {
		const map = new Map<string, BibEntrySite>();
		for (const site of audit?.entrySites ?? []) {
			const lower = site.key.toLowerCase();
			if (!map.has(lower)) map.set(lower, site);
		}
		return map;
	}, [audit?.entrySites]);

	const byId = useMemo(
		() => new Map(citations.map((c) => [c.id, c])),
		[citations],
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

	const runCheck = useCallback(async () => {
		if (!vaultPath || !texPath) return;
		try {
			await flushAllTextEditors();
			await enqueueCitationCheck(vaultPath, texPath, Boolean(check));
		} catch (error) {
			notifyError(t("checkFailed"), { description: errorText(error) });
		}
	}, [vaultPath, texPath, check, t]);

	const runRetryFailed = useCallback(async () => {
		if (!vaultPath || !texPath) return;
		try {
			await flushAllTextEditors();
			await enqueueCitationCheck(vaultPath, texPath, false);
		} catch (error) {
			notifyError(t("checkFailed"), { description: errorText(error) });
		}
	}, [vaultPath, texPath, t]);

	const runClaimCheck = useCallback(
		async (force: boolean) => {
			if (!vaultPath || !texPath || standaloneBib) return;
			setTab("claims");
			if (!decisionConfigured) {
				notifyError(t("claimsNeedModelTitle"), {
					description: t("claimsNeedModelBody"),
					action: {
						label: t("claimsOpenModelSettings"),
						onClick: () => openSettingsWindow("experimental"),
					},
				});
				return;
			}
			try {
				await flushAllTextEditors();
				await enqueueClaimCheck(vaultPath, texPath, force);
			} catch (error) {
				notifyError(t("claimsFailed"), { description: errorText(error) });
			}
		},
		[vaultPath, texPath, standaloneBib, decisionConfigured, t],
	);

	const handleRefresh = useCallback(async () => {
		await flushAllTextEditors();
		await refreshCitationAudit();
	}, []);

	const handleApply = useCallback(
		async (citation: Citation, content: string) => {
			if (!vaultPath || !texPath) return;
			setApplyingId(citation.id);
			try {
				const flushed = await flushAllTextEditors();
				if (!flushed) {
					notifyError(t("applyFailed"));
					return;
				}
				await applyCitationCorrection(vaultPath, texPath, citation.id, content);
				const site = citation.rawKey
					? siteByKey.get(citation.rawKey.toLowerCase())
					: undefined;
				invalidateTexProjectIndex();
				if (site) {
					const absBib = joinVaultPath(vaultPath, site.path);
					await applyDiskChange(absBib);
					notifyTexProjectFilesChanged([absBib]);
				}
				await refreshCitationAudit();
				notifySuccess(t("applyDone"));
			} catch (error) {
				notifyError(t("applyFailed"), { description: errorText(error) });
			} finally {
				setApplyingId((prev) => (prev === citation.id ? null : prev));
			}
		},
		[vaultPath, texPath, siteByKey, t],
	);

	const handleImport = useCallback(
		async (citation: Citation, parentDir: string) => {
			const identifier = citationImportIdentifier(
				citation,
				checkById.get(citation.id)?.matched,
			);
			if (!identifier || !vaultPath) return;
			setImportingId(citation.id);
			setLastImportParentDir(parentDir);
			try {
				await lookupSubmit([identifier], {
					parentDir,
					onComplete: async () => {
						await refreshCitationAudit();
					},
				});
			} catch (error) {
				notifyError(t("importFailed"), { description: errorText(error) });
			} finally {
				setImportingId((prev) => (prev === citation.id ? null : prev));
			}
		},
		[vaultPath, checkById, t],
	);

	const attachEvidence = useCallback(
		async (citationId: string) => {
			if (!vaultPath || !texPath) return;
			try {
				const selected = await open({
					multiple: false,
					filters: [
						{
							name: t("claimsAttachFilter"),
							extensions: ["pdf", "txt", "md"],
						},
					],
				});
				const sourcePath = typeof selected === "string" ? selected : null;
				if (!sourcePath) return;
				await attachClaimEvidence(vaultPath, texPath, citationId, sourcePath);
				notifySuccess(t("claimsAttachDone"));
				await flushAllTextEditors();
				await enqueueClaimCheck(vaultPath, texPath, false);
			} catch (error) {
				notifyError(t("claimsAttachFailed"), { description: errorText(error) });
			}
		},
		[vaultPath, texPath, t],
	);

	const locateClaim = useCallback(
		(claim: CitationClaimEntry) => {
			if (!vaultPath) return;
			const rel = claim.path || texPath;
			if (!rel) return;
			navigateTexSource(joinVaultPath(vaultPath, rel), claim.line ?? 1);
		},
		[vaultPath, texPath],
	);

	const locateBib = useCallback(
		(site: BibEntrySite) => {
			if (!vaultPath) return;
			navigateTexSource(joinVaultPath(vaultPath, site.path), site.line);
		},
		[vaultPath],
	);

	const jumpStructure = useCallback(
		(finding: StructureFinding) => {
			if (!vaultPath) return;
			navigateTexSource(joinVaultPath(vaultPath, finding.path), finding.line);
		},
		[vaultPath],
	);

	const openMatched = useCallback(
		(citation: Citation) => {
			if (!vaultPath || !citation.localMatch) return;
			openPaper(joinVaultPath(vaultPath, citation.localMatch.paperPath));
		},
		[vaultPath],
	);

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

	const inspectReference = useCallback(
		(citationId: string) => {
			const target = byId.get(citationId);
			setStatusFilter("all");
			setFilter(
				target?.rawKey ?? target?.metadata.title ?? target?.display ?? "",
			);
			setTab("references");
		},
		[byId],
	);

	const exportReport = useCallback(async (): Promise<boolean> => {
		if (!audit) return false;
		try {
			await copyTextToClipboard(formatCitationAuditMarkdown(audit));
			notifySuccess(t("auditExportDone"));
			return true;
		} catch (error) {
			notifyError(errorText(error));
			return false;
		}
	}, [audit, t]);

	const needle = filter.trim().toLowerCase();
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

	const structureCounts = useMemo(() => {
		const map = new Map<string, number>();
		for (const finding of structure) {
			map.set(finding.kind, (map.get(finding.kind) ?? 0) + 1);
		}
		return map;
	}, [structure]);

	const activeStructureFilter: StructureKindFilter =
		structureFilter !== "all" && structureCounts.has(structureFilter)
			? structureFilter
			: "all";

	const visibleStructure = useMemo(() => {
		const seen = new Map<string, number>();
		const items: Array<{ id: string; finding: StructureFinding }> = [];
		for (const finding of structure) {
			if (
				activeStructureFilter !== "all" &&
				finding.kind !== activeStructureFilter
			) {
				continue;
			}
			if (needle) {
				const msg = structureFindingMessage(t, finding).toLowerCase();
				if (
					!finding.key.toLowerCase().includes(needle) &&
					!finding.path.toLowerCase().includes(needle) &&
					!msg.includes(needle)
				) {
					continue;
				}
			}
			const base = `${finding.kind}:${finding.path}:${finding.line}:${finding.key}`;
			const seq = (seen.get(base) ?? 0) + 1;
			seen.set(base, seq);
			items.push({ id: `${base}#${seq}`, finding });
		}
		return items;
	}, [structure, activeStructureFilter, needle, t]);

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
	const keyAlertTone: "destructive" | "amber" | null = structure.some(
		(f) => f.severity === "error",
	)
		? "destructive"
		: structure.some((f) => f.severity === "warning")
			? "amber"
			: null;

	const tabOptions = useMemo<SegmentedOption<AuditTab>[]>(() => {
		const renderTabLabel = (
			label: string,
			count: number,
			alert: "destructive" | "amber" | null,
		) => (
			<span className="inline-flex min-w-0 items-center gap-1">
				<span className="truncate">{label}</span>
				<span
					className={cn(
						"inline-flex items-center gap-1 text-micro tabular-nums",
						alert === "destructive"
							? "font-semibold text-destructive-ink"
							: "text-muted-foreground",
					)}
				>
					{count}
					{alert ? (
						<span
							className={cn(
								"size-1.5 rounded-full",
								alert === "destructive" ? "bg-destructive" : "bg-warning",
							)}
							aria-hidden
						/>
					) : null}
				</span>
			</span>
		);

		const list: SegmentedOption<AuditTab>[] = [
			{
				value: "references",
				label: renderTabLabel(t("title"), citations.length, refAlertTone),
			},
		];
		if (!standaloneBib) {
			list.push({
				value: "claims",
				label: renderTabLabel(t("claimsTab"), claims.length, claimAlertTone),
			});
		}
		list.push({
			value: "keys",
			label: renderTabLabel(t("structureTab"), structure.length, keyAlertTone),
		});
		return list;
	}, [
		t,
		citations.length,
		claims.length,
		structure.length,
		refAlertTone,
		claimAlertTone,
		keyAlertTone,
		standaloneBib,
	]);

	const filterPlaceholder =
		tab === "references"
			? t("filterPlaceholder")
			: tab === "claims"
				? t("claimsFilterPlaceholder")
				: t("structureFilterPlaceholder");

	const progressStrips = (
		<>
			{checkJob ? (
				<AuditProgressStrip job={checkJob} label={t("checkRunning")} />
			) : null}
			{claimJob ? (
				<AuditProgressStrip job={claimJob} label={t("claimsRunning")} />
			) : null}
		</>
	);

	return (
		<section
			className={cn(
				"flex h-full min-h-0 flex-col overflow-hidden bg-background",
				className,
			)}
			aria-label={t("panelAria")}
		>
			<div className="flex h-9 shrink-0 items-center justify-between gap-1 border-b border-border px-2.5">
				<span className="flex min-w-0 items-center gap-1.5">
					<ShieldCheck
						className="size-3.5 shrink-0 text-muted-foreground"
						aria-hidden
					/>
					<span className="truncate font-medium text-xs text-foreground">
						{t("auditTitle")}
					</span>
				</span>
				<span className="flex shrink-0 items-center gap-0.5">
					{texPath ? (
						<>
							<TooltipProvider delayDuration={250}>
								<Tooltip>
									<TooltipTrigger asChild>
										<QuietIconButton
											aria-label={t("check")}
											disabled={checkRunning || citations.length === 0}
											onClick={() => void runCheck()}
										>
											<ShieldCheck
												className={cn(
													"size-3.5",
													checkRunning && "animate-pulse",
												)}
												aria-hidden
											/>
										</QuietIconButton>
									</TooltipTrigger>
									<TooltipContent side="bottom" className="max-w-64 text-xs">
										{t("checkTooltip")}
									</TooltipContent>
								</Tooltip>
							</TooltipProvider>
							{!standaloneBib ? (
								<TooltipProvider delayDuration={250}>
									<Tooltip>
										<TooltipTrigger asChild>
											<QuietIconButton
												aria-label={t("claims")}
												disabled={claimRunning || citations.length === 0}
												onClick={() => void runClaimCheck(claims.length > 0)}
											>
												<MessageSquareCheck
													className={cn(
														"size-3.5",
														claimRunning && "animate-pulse",
													)}
													aria-hidden
												/>
											</QuietIconButton>
										</TooltipTrigger>
										<TooltipContent side="bottom" className="max-w-64 text-xs">
											{t("claimsTooltip")}
										</TooltipContent>
									</Tooltip>
								</TooltipProvider>
							) : null}
							<TooltipProvider delayDuration={250}>
								<Tooltip>
									<TooltipTrigger asChild>
										<QuietIconButton
											aria-label={t("refresh")}
											disabled={loading}
											onClick={() => void handleRefresh()}
										>
											<RefreshCw
												className={cn("size-3.5", loading && "animate-spin")}
												aria-hidden
											/>
										</QuietIconButton>
									</TooltipTrigger>
									<TooltipContent side="bottom">{t("refresh")}</TooltipContent>
								</Tooltip>
							</TooltipProvider>
						</>
					) : null}
					{onClose ? (
						<QuietIconButton aria-label={t("close")} onClick={onClose}>
							<X className="size-3.5" aria-hidden />
						</QuietIconButton>
					) : null}
				</span>
			</div>

			{!texPath ? (
				<PanelEmptyState
					icon={<BookMarked className="size-5" aria-hidden />}
					text={t("noProject")}
				/>
			) : loading && !audit ? (
				<div className="flex min-h-0 flex-1 flex-col">
					{progressStrips}
					<div className="flex min-h-0 flex-1 items-center justify-center">
						<LoaderCircle
							className="size-4 animate-spin text-muted-foreground"
							aria-hidden
						/>
					</div>
				</div>
			) : !audit || (citations.length === 0 && structure.length === 0) ? (
				<div className="flex min-h-0 flex-1 flex-col">
					{progressStrips}
					<PanelEmptyState
						icon={<BookMarked className="size-5" aria-hidden />}
						text={t("emptyBib")}
					/>
				</div>
			) : (
				<div className="flex min-h-0 flex-1 flex-col">
					<div className="border-b border-border/60 px-2 py-1.5">
						<SegmentedControl
							role="tablist"
							size="xs"
							fullWidth
							ariaLabel={t("panelAria")}
							options={tabOptions}
							value={tab}
							onChange={setTab}
						/>
					</div>

					<div className="flex items-center gap-1.5 border-b border-border/60 px-2 py-1.5">
						<div className="relative min-w-0 flex-1">
							<Search
								className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground/75"
								aria-hidden
							/>
							<Input
								value={filter}
								onChange={(e) => setFilter(e.target.value)}
								placeholder={filterPlaceholder}
								className="h-7 pr-6 pl-7 text-xs"
								spellCheck={false}
							/>
							{filter ? (
								<button
									type="button"
									aria-label={t("clearFilter")}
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
						{tab !== "keys" && (hasTier1Summary || claims.length > 0) ? (
							<TooltipProvider delayDuration={250}>
								<Tooltip>
									<TooltipTrigger asChild>
										<button
											type="button"
											aria-pressed={issuesFirst}
											aria-label={
												issuesFirst ? t("sortIssuesFirst") : t("sortDocOrder")
											}
											className={cn(
												AUDIT_FOCUS_RING,
												"flex size-7 shrink-0 items-center justify-center rounded-md border transition-colors duration-(--motion-duration-micro)",
												issuesFirst
													? "border-brand-border bg-brand-surface text-brand-ink"
													: "border-(--hairline) bg-background/60 text-muted-foreground hover:border-(--hairline-strong) hover:text-foreground",
											)}
											onClick={() => setIssuesFirst((prev) => !prev)}
										>
											<ArrowUpDown className="size-3.5" aria-hidden />
										</button>
									</TooltipTrigger>
									<TooltipContent side="bottom">
										{issuesFirst ? t("sortIssuesFirst") : t("sortDocOrder")}
									</TooltipContent>
								</Tooltip>
							</TooltipProvider>
						) : null}
					</div>

					{progressStrips}

					{tab === "references" ? (
						<>
							{hasTier1Summary && check ? (
								<ReferenceAuditSummaryCard
									summary={check.summary}
									visibleCount={visible.length}
									active={statusFilter}
									checkedAt={formatRelativeTime(
										check.generatedAt,
										i18n.language,
									)}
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
									standaloneBib={standaloneBib}
									onRunCheck={() => void runCheck()}
									onRunClaims={() => void runClaimCheck(false)}
								/>
							) : null}

							<div className="agentero-scroll min-h-0 flex-1 overflow-y-auto p-2">
								{visible.length === 0 ? (
									<p className="px-2 py-8 text-center text-xs text-muted-foreground">
										{t("noFilterMatch")}
									</p>
								) : (
									<ul className="space-y-1.5">
										{visible.map(({ citation, ordinal }) => {
											const site = citation.rawKey
												? (siteByKey.get(citation.rawKey.toLowerCase()) ?? null)
												: null;
											return (
												<li key={citation.id}>
													<CitationCard
														citation={citation}
														ordinal={ordinal}
														entry={checkById.get(citation.id) ?? null}
														claims={
															claimsByCitation.get(citation.id) ?? NO_CLAIMS
														}
														site={site}
														importing={importingId === citation.id}
														applying={applyingId === citation.id}
														folders={folders}
														lastImportParentDir={lastImportParentDir}
														onOpenMatched={openMatched}
														onLocateBib={locateBib}
														onImport={handleImport}
														onApply={handleApply}
														onShowClaims={showClaimsFor}
													/>
												</li>
											);
										})}
									</ul>
								)}
							</div>
						</>
					) : tab === "claims" ? (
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
								onAttachEvidence={(citationId) =>
									void attachEvidence(citationId)
								}
								onLocate={locateClaim}
								onOpenCited={openCited}
								onOpenEvidence={openEvidence}
								onInspectReference={inspectReference}
								onExportReport={exportReport}
							/>
						</div>
					) : (
						<div className="agentero-scroll min-h-0 flex-1 overflow-y-auto p-2">
							<div className="apple-card-surface mb-2 p-2.5">
								<div className="flex items-center gap-1.5">
									<KeyRound
										className="size-3.5 shrink-0 text-muted-foreground"
										aria-hidden
									/>
									<p className="text-caption leading-snug text-muted-foreground">
										{t("structureSubtitle")}
									</p>
								</div>
								{structure.length > 0 ? (
									<div className="mt-2 flex flex-wrap items-center gap-1 text-caption leading-4">
										<button
											type="button"
											aria-pressed={activeStructureFilter === "all"}
											className={cn(
												AUDIT_FOCUS_RING,
												"rounded-full border px-2 py-0.5 font-medium tabular-nums transition-colors duration-(--motion-duration-micro)",
												activeStructureFilter === "all"
													? "border-brand-border bg-brand-surface text-foreground"
													: "border-(--hairline) bg-background/50 text-muted-foreground hover:border-(--hairline-strong) hover:text-foreground",
											)}
											onClick={() => setStructureFilter("all")}
										>
											{t("claimsFilterAll")} · {structure.length}
										</button>
										{(["missing-key", "duplicate-key", "unused-entry"] as const)
											.filter((kind) => structureCounts.has(kind))
											.map((kind) => {
												const isActive = activeStructureFilter === kind;
												const activeClass =
													kind === "missing-key"
														? "border-destructive-border bg-destructive-surface text-destructive-ink"
														: kind === "duplicate-key"
															? "border-warning-border bg-warning-surface text-warning-ink"
															: "border-(--hairline-strong) bg-muted text-foreground";
												return (
													<button
														key={kind}
														type="button"
														aria-pressed={isActive}
														className={cn(
															AUDIT_FOCUS_RING,
															"rounded-full border px-2 py-0.5 font-medium tabular-nums transition-colors duration-(--motion-duration-micro)",
															isActive
																? activeClass
																: "border-(--hairline) bg-background/50 text-muted-foreground hover:border-(--hairline-strong) hover:text-foreground",
														)}
														onClick={() =>
															setStructureFilter(isActive ? "all" : kind)
														}
													>
														{t(`structureKind.${kind}`)} ·{" "}
														{structureCounts.get(kind)}
													</button>
												);
											})}
									</div>
								) : null}
							</div>

							{structure.length === 0 ? (
								<div className="flex flex-col items-center px-3 py-8 text-center">
									<div className="flex size-10 items-center justify-center rounded-2xl bg-success-surface text-success-ink">
										<CircleCheck className="size-5" aria-hidden />
									</div>
									<p className="mt-2.5 text-xs text-muted-foreground">
										{t("structureEmpty")}
									</p>
								</div>
							) : visibleStructure.length === 0 ? (
								<p className="px-2 py-8 text-center text-xs text-muted-foreground">
									{t("noFilterMatch")}
								</p>
							) : (
								<ul className="space-y-1.5">
									{visibleStructure.map(({ id, finding }) => (
										<li key={id}>
											<StructureFindingRow
												finding={finding}
												onJump={jumpStructure}
											/>
										</li>
									))}
								</ul>
							)}
						</div>
					)}
				</div>
			)}
		</section>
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
	onLocate: (claim: CitationClaimEntry) => void;
	onOpenCited: (citation: Citation, evidence?: string) => void;
	onOpenEvidence: (relPath: string, evidence?: string) => void;
	onInspectReference: (citationId: string) => void;
	onExportReport: () => Promise<boolean>;
}) {
	const { t } = useTranslation("citationAudit");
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
		<div className="mb-2.5 rounded-card border border-warning-border bg-warning-surface p-2.5 text-left">
			<div className="flex items-start gap-2">
				<TriangleAlert
					className="mt-0.5 size-3.5 shrink-0 text-warning-ink"
					aria-hidden
				/>
				<div className="min-w-0 flex-1">
					<p className="font-medium text-xs text-foreground">
						{t("claimsNeedModelTitle")}
					</p>
					<p className="mt-0.5 text-caption leading-relaxed text-muted-foreground">
						{t("claimsNeedModelBody")}
					</p>
					<Button
						type="button"
						size="sm"
						variant="outline"
						className="mt-2 h-7 gap-1.5 text-xs"
						onClick={() => openSettingsWindow("experimental")}
					>
						<Settings className="size-3" aria-hidden />
						{t("claimsOpenModelSettings")}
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
				<div className="flex size-11 items-center justify-center rounded-2xl bg-brand-surface text-brand-ink">
					<MessageSquareCheck className="size-5" aria-hidden />
				</div>
				<p className="mt-3 font-medium text-sm text-foreground">
					{t("claims")}
				</p>
				<p className="mt-1 max-w-[16rem] text-xs leading-relaxed text-muted-foreground">
					{running ? t("claimsRunning") : t("claimsEmpty")}
				</p>
				<ol className="mt-4 w-full space-y-2 rounded-card border border-(--hairline) bg-muted/30 p-3 text-left text-caption leading-4 text-muted-foreground">
					<li className="flex items-start gap-2">
						<FileText
							className="mt-0.5 size-3.5 shrink-0 text-brand-ink"
							aria-hidden
						/>
						<span>{t("claimsStep1")}</span>
					</li>
					<li className="flex items-start gap-2">
						<BookOpen
							className="mt-0.5 size-3.5 shrink-0 text-brand-ink"
							aria-hidden
						/>
						<span>{t("claimsStep2")}</span>
					</li>
					<li className="flex items-start gap-2">
						<CircleCheck
							className="mt-0.5 size-3.5 shrink-0 text-success-ink"
							aria-hidden
						/>
						<span>{t("claimsStep3")}</span>
					</li>
				</ol>
				{!hasTier1 && !running ? (
					<p className="mt-2.5 text-caption leading-4 text-muted-foreground">
						{t("claimsTier1Tip")}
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
						{t("claims")}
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
					{t("claimsNoFilterMatch")}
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
