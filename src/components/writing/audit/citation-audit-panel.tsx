import {
	ArrowUpDown,
	BookMarked,
	ChevronDown,
	ChevronRight,
	CircleAlert,
	LoaderCircle,
	RefreshCw,
	Search,
	ShieldCheck,
	TriangleAlert,
	X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { QuietIconButton } from "@/components/shared/quiet-icon-button";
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
	ReferenceAuditSummaryCard,
} from "@/components/writing/audit/audit-summary";
import { CitationCard } from "@/components/writing/audit/citation-card";
import { useVaultStore } from "@/hooks/use-app-stores";
import { usePapersOrgFolders } from "@/hooks/use-papers-org-folders";
import { errorText } from "@/lib/core/error";
import { basenameOf } from "@/lib/core/path";
import { formatRelativeTime } from "@/lib/core/relative-time";
import { cn } from "@/lib/core/utils";
import { lookupSubmit } from "@/lib/paper/import-actions";
import { currentLookupParentDir } from "@/lib/paper/library-actions";
import type { Citation } from "@/lib/paper/refs";
import { copyTextToClipboard } from "@/lib/platform/clipboard";
import { notifyError, notifySuccess } from "@/lib/platform/notify";
import {
	invalidateTexProjectIndex,
	notifyTexProjectFilesChanged,
} from "@/lib/tex/project-index";
import { joinVaultPath } from "@/lib/vault/path";
import { openPaper } from "@/lib/workspace/actions";
import { applyDiskChange } from "@/lib/workspace/persistence";
import { navigateTexSource } from "@/lib/workspace/tex/editor-navigation";
import { flushAllTextEditors } from "@/lib/workspace/text-editor-flush";
import {
	applyCitationCorrection,
	type BibEntrySite,
	type CitationCheckEntry,
	citationAuditStore,
	citationImportIdentifier,
	enqueueCitationCheck,
	formatCitationAuditMarkdown,
	isRetryableCheckEntry,
	refreshCitationAudit,
	type StructureFinding,
	structureFindingMessage,
} from "@/lib/writing/citation-audit";

const REF_SEVERITY_RANK: Record<string, number> = {
	major: 0,
	minor: 1,
	error: 2,
	unchecked: 3,
	verified: 4,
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

/** Lightweight collapsible banner rendered only when missing/duplicate keys exist. */
function KeyIssuesBanner({
	findings,
	onJump,
}: {
	findings: StructureFinding[];
	onJump: (finding: StructureFinding) => void;
}) {
	const { t } = useTranslation("citationAudit");
	const [expanded, setExpanded] = useState(false);

	const items = useMemo(() => {
		const seen = new Map<string, number>();
		return findings.map((finding) => {
			const base = `${finding.kind}:${finding.path}:${finding.line}:${finding.key}`;
			const seq = (seen.get(base) ?? 0) + 1;
			seen.set(base, seq);
			return { id: `${base}#${seq}`, finding };
		});
	}, [findings]);

	if (items.length === 0) return null;
	const hasError = findings.some((f) => f.severity === "error");

	return (
		<div
			className={cn(
				"mx-2 mt-2 rounded-card border px-2.5 py-1.5 text-caption",
				hasError
					? "border-destructive-border bg-destructive-surface text-destructive-ink"
					: "border-warning-border bg-warning-surface text-warning-ink",
			)}
		>
			<button
				type="button"
				className={cn(
					AUDIT_FOCUS_RING,
					"flex w-full items-center gap-1.5 text-left font-medium leading-4",
				)}
				aria-expanded={expanded}
				onClick={() => setExpanded((prev) => !prev)}
			>
				{hasError ? (
					<CircleAlert className="size-3.5 shrink-0" aria-hidden />
				) : (
					<TriangleAlert className="size-3.5 shrink-0" aria-hidden />
				)}
				<span className="min-w-0 flex-1 truncate">
					{t("keyAlertSummary", { count: items.length })}
				</span>
				<span className="shrink-0 text-micro opacity-80">
					{expanded ? t("keyAlertCollapse") : t("keyAlertExpand")}
				</span>
				{expanded ? (
					<ChevronDown className="size-3 shrink-0" aria-hidden />
				) : (
					<ChevronRight className="size-3 shrink-0" aria-hidden />
				)}
			</button>
			{expanded ? (
				<ul className="mt-1.5 space-y-1 border-t border-current/15 pt-1.5">
					{items.map(({ id, finding }) => (
						<li key={id}>
							<button
								type="button"
								className={cn(
									AUDIT_FOCUS_RING,
									"flex w-full items-start gap-1.5 rounded px-1 py-0.5 text-left transition-colors hover:bg-background/40",
								)}
								onClick={() => onJump(finding)}
							>
								<span className="min-w-0 flex-1 break-words leading-snug">
									{structureFindingMessage(t, finding)}
								</span>
								<span className="shrink-0 font-mono text-micro opacity-75 tabular-nums">
									{basenameOf(finding.path)}:{finding.line}
								</span>
							</button>
						</li>
					))}
				</ul>
			) : null}
		</div>
	);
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
	const checkRunning = Boolean(checkJob);

	const tree = useVaultStore((s) => s.tree);
	const folders = usePapersOrgFolders(vaultPath, tree);
	const [lastImportParentDir, setLastImportParentDir] = useState(
		currentLookupParentDir,
	);
	const [importingId, setImportingId] = useState<string | null>(null);
	const [applyingId, setApplyingId] = useState<string | null>(null);

	const [filter, setFilter] = useState("");
	const [statusFilter, setStatusFilter] = useState<CheckStatusFilter>("all");
	const [issuesFirst, setIssuesFirst] = useState(false);

	const standaloneBib = Boolean(audit?.standaloneBib);

	useEffect(() => {
		void texPath;
		setFilter("");
		setStatusFilter("all");
		setIssuesFirst(false);
		setApplyingId(null);
		setImportingId(null);
	}, [texPath]);

	const citations = audit?.citations ?? [];
	const check = audit?.sidecar ?? null;
	const actionableKeyFindings = useMemo(
		() =>
			(audit?.structure ?? []).filter(
				(f) => f.severity === "error" || f.severity === "warning",
			),
		[audit?.structure],
	);

	const siteByKey = useMemo(() => {
		const map = new Map<string, BibEntrySite>();
		for (const site of audit?.entrySites ?? []) {
			const lower = site.key.toLowerCase();
			if (!map.has(lower)) map.set(lower, site);
		}
		return map;
	}, [audit?.entrySites]);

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

	const hasSummary = Boolean(check && check.summary.total > 0);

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
					{citations.length > 0 ? (
						<span className="shrink-0 rounded-full bg-muted px-1.5 py-px text-micro font-medium text-muted-foreground tabular-nums">
							{citations.length}
						</span>
					) : null}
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
					{checkJob ? (
						<AuditProgressStrip job={checkJob} label={t("checkRunning")} />
					) : null}
					<div className="flex min-h-0 flex-1 items-center justify-center">
						<LoaderCircle
							className="size-4 animate-spin text-muted-foreground"
							aria-hidden
						/>
					</div>
				</div>
			) : !audit ||
				(citations.length === 0 && actionableKeyFindings.length === 0) ? (
				<div className="flex min-h-0 flex-1 flex-col">
					{checkJob ? (
						<AuditProgressStrip job={checkJob} label={t("checkRunning")} />
					) : null}
					<PanelEmptyState
						icon={<BookMarked className="size-5" aria-hidden />}
						text={t("emptyBib")}
					/>
				</div>
			) : (
				<div className="flex min-h-0 flex-1 flex-col">
					<div className="flex items-center gap-1.5 border-b border-border/60 px-2 py-1.5">
						<div className="relative min-w-0 flex-1">
							<Search
								className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground/75"
								aria-hidden
							/>
							<Input
								value={filter}
								onChange={(e) => setFilter(e.target.value)}
								placeholder={t("filterPlaceholder")}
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
						{hasSummary ? (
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

					{checkJob ? (
						<AuditProgressStrip job={checkJob} label={t("checkRunning")} />
					) : null}

					<KeyIssuesBanner
						findings={actionableKeyFindings}
						onJump={jumpStructure}
					/>

					{hasSummary && check ? (
						<ReferenceAuditSummaryCard
							summary={check.summary}
							totalCitations={citations.length}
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
					) : !checkRunning && citations.length > 0 ? (
						<AuditLauncherCard
							checking={checkRunning}
							standaloneBib={standaloneBib}
							onRunCheck={() => void runCheck()}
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
												site={site}
												importing={importingId === citation.id}
												applying={applyingId === citation.id}
												folders={folders}
												lastImportParentDir={lastImportParentDir}
												onOpenMatched={openMatched}
												onLocateBib={locateBib}
												onImport={handleImport}
												onApply={handleApply}
											/>
										</li>
									);
								})}
							</ul>
						)}
					</div>
				</div>
			)}
		</section>
	);
}
