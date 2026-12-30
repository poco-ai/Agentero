import {
	ArrowRight,
	ArrowUpRight,
	BookCheck,
	BookText,
	Check,
	CircleAlert,
	CircleCheck,
	CircleSlash,
	CodeXml,
	Copy,
	Crosshair,
	Database,
	ExternalLink,
	FileCode2,
	FileText,
	Globe,
	Import,
	LoaderCircle,
	Rss,
	TriangleAlert,
	WandSparkles,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { QuietIconButton } from "@/components/shared/quiet-icon-button";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { CitationImportPopover } from "@/components/viewer/citation-import-menu";
import {
	PanelCardActions,
	PanelCardButton,
} from "@/components/viewer/panels/panel-primitives";
import { AUDIT_FOCUS_RING } from "@/components/writing/audit/audit-summary";
import { errorText } from "@/lib/core/error";
import { cn } from "@/lib/core/utils";
import type { Citation } from "@/lib/paper/refs";
import { copyTextToClipboard } from "@/lib/platform/clipboard";
import { notifyError } from "@/lib/platform/notify";
import { openExternalUrl } from "@/lib/platform/open-external";
import {
	type BibEntrySite,
	type CitationCheckEntry,
	type CitationCheckIssue,
	citationExternalUrl,
	citationImportIdentifier,
	formatCheckIssueMessage,
	isUnconfirmedEntry,
	matchedRecordBibtex,
	matchedRecordUrl,
} from "@/lib/writing/citation-audit";

type KnownIssueField =
	| "title"
	| "year"
	| "venue"
	| "authors"
	| "doi"
	| "url"
	| "not-found"
	| "unconfirmed"
	| "error";

const KNOWN_ISSUE_FIELDS: ReadonlySet<string> = new Set<KnownIssueField>([
	"title",
	"year",
	"venue",
	"authors",
	"doi",
	"url",
	"not-found",
	"unconfirmed",
	"error",
]);

function isKnownIssueField(field: string): field is KnownIssueField {
	return KNOWN_ISSUE_FIELDS.has(field);
}

type KnownSource = "openalex" | "crossref" | "arxiv" | "s2" | "web";

const KNOWN_SOURCES: ReadonlySet<string> = new Set<KnownSource>([
	"openalex",
	"crossref",
	"arxiv",
	"s2",
	"web",
]);

function isKnownSource(source: string): source is KnownSource {
	return KNOWN_SOURCES.has(source);
}

const DIFF_ISSUE_CODES = new Set([
	"year_mismatch",
	"venue_mismatch",
	"first_author_mismatch",
	"doi_conflict",
	"doi_version",
]);

type BadgedRefKind =
	| "blog"
	| "code"
	| "dataset"
	| "docs"
	| "webpage"
	| "tech-report"
	| "preprint";

const REF_KIND_ICON: Record<BadgedRefKind, typeof Globe> = {
	blog: Rss,
	code: CodeXml,
	dataset: Database,
	docs: FileCode2,
	webpage: Globe,
	"tech-report": BookText,
	preprint: FileText,
};

function isBadgedRefKind(kind?: string): kind is BadgedRefKind {
	return Boolean(kind && Object.hasOwn(REF_KIND_ICON, kind));
}

function ReferenceStatusBadge({ entry }: { entry: CitationCheckEntry | null }) {
	const { t } = useTranslation("citationAudit");
	if (!entry) return null;
	if (entry.status === "verified") {
		return (
			<TooltipProvider delayDuration={300}>
				<Tooltip>
					<TooltipTrigger asChild>
						<span
							role="img"
							className="inline-flex items-center text-success-ink"
							aria-label={t("checkFlag.verified")}
						>
							<CircleCheck className="size-3.5" aria-hidden />
						</span>
					</TooltipTrigger>
					<TooltipContent side="bottom">
						{t("checkFlag.verified")}
					</TooltipContent>
				</Tooltip>
			</TooltipProvider>
		);
	}
	if (entry.status === "minor") {
		return (
			<span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-warning-surface px-1.5 py-0.5 text-micro leading-none font-medium text-warning-ink">
				<TriangleAlert className="size-2.5 shrink-0" aria-hidden />
				{t("checkFlag.minor")}
			</span>
		);
	}
	if (entry.status === "major") {
		return (
			<span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-destructive-surface px-1.5 py-0.5 text-micro leading-none font-medium text-destructive-ink">
				<CircleSlash className="size-2.5 shrink-0" aria-hidden />
				{t("checkFlag.major")}
			</span>
		);
	}
	return (
		<span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-muted px-1.5 py-0.5 text-micro leading-none font-medium text-muted-foreground">
			<CircleAlert className="size-2.5 shrink-0 text-warning-ink" aria-hidden />
			{isUnconfirmedEntry(entry)
				? t("checkFlag.unconfirmed")
				: t("checkFlag.error")}
		</span>
	);
}

function diffParams(
	issue: CitationCheckIssue,
): { local: string; record: string } | null {
	const local = issue.params?.local?.trim();
	const record = issue.params?.record?.trim();
	if (!local || !record) return null;
	return { local, record };
}

function IssueRow({
	issue,
	status,
	matchedRecord,
	sourceLabel,
}: {
	issue: CitationCheckIssue;
	status: CitationCheckEntry["status"] | undefined;
	matchedRecord: CitationCheckEntry["matched"] | null;
	sourceLabel: string | null;
}) {
	const { t } = useTranslation("citationAudit");
	const fieldLabel = isKnownIssueField(issue.field)
		? t(`checkField.${issue.field}`)
		: issue.field;
	const toneText =
		status === "major"
			? "text-destructive-ink"
			: status === "minor"
				? "text-warning-ink"
				: "text-muted-foreground";

	// Merge title mismatch directly with the matched record so neither title
	// is repeated verbatim inside a long prose sentence.
	if (issue.code === "title_mismatch") {
		const pair = diffParams(issue);
		const recordTitle = matchedRecord?.title || pair?.record;
		const recordMeta = matchedRecord
			? [
					matchedRecord.year != null ? String(matchedRecord.year) : null,
					matchedRecord.venue || null,
				]
					.filter(Boolean)
					.join(" · ")
			: "";
		if (recordTitle) {
			return (
				<li className="space-y-0.5">
					<div className="flex items-center gap-1.5 text-micro leading-4">
						<span className={cn("font-medium", toneText)}>
							{t("checkTitleMismatch")}
						</span>
						{sourceLabel ? (
							<span className="text-muted-foreground">· {sourceLabel}</span>
						) : null}
					</div>
					<p className="text-caption leading-snug font-medium text-foreground break-words">
						{recordTitle}
					</p>
					{recordMeta ? (
						<p className="text-micro leading-4 text-muted-foreground">
							{recordMeta}
						</p>
					) : null}
				</li>
			);
		}
	}

	// Render concise `local → record` field diffs for metadata drift.
	if (issue.code && DIFF_ISSUE_CODES.has(issue.code)) {
		const pair = diffParams(issue);
		if (pair) {
			return (
				<li className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-caption leading-4">
					<span className={cn("shrink-0 text-micro font-medium", toneText)}>
						{fieldLabel}
					</span>
					<span className="min-w-0 break-all text-muted-foreground line-through decoration-muted-foreground/50">
						{pair.local}
					</span>
					<ArrowRight
						className="size-3 shrink-0 self-center text-muted-foreground/60"
						aria-hidden
					/>
					<span className="min-w-0 break-all font-medium text-foreground">
						{pair.record}
					</span>
					{issue.code === "doi_version" ? (
						<span className="text-micro text-muted-foreground">
							({t("checkDoiVersionNote")})
						</span>
					) : null}
				</li>
			);
		}
	}

	const text = formatCheckIssueMessage(t, issue);
	return (
		<li className="flex items-baseline gap-1.5 text-caption leading-4">
			<span className={cn("shrink-0 text-micro font-medium", toneText)}>
				{fieldLabel}
			</span>
			<span className="min-w-0 flex-1 break-words text-foreground/85">
				{text}
			</span>
		</li>
	);
}

function CardIconActions({
	citation,
	site,
	matched,
	importable,
	importing,
	link,
	folders,
	lastImportParentDir,
	onLocateBib,
	onImport,
	onImportOpenChange,
}: {
	citation: Citation;
	site: BibEntrySite | null;
	matched: boolean;
	importable: boolean;
	importing: boolean;
	link: string | null;
	folders: string[];
	lastImportParentDir: string;
	onLocateBib: (site: BibEntrySite) => void;
	onImport: (folder: string) => void;
	onImportOpenChange: (open: boolean) => void;
}) {
	const { t } = useTranslation("citationAudit");
	return (
		<TooltipProvider delayDuration={250}>
			{site ? (
				<Tooltip>
					<TooltipTrigger asChild>
						<QuietIconButton
							aria-label={t("locateInBib")}
							onClick={() => onLocateBib(site)}
						>
							<Crosshair className="size-3.5" />
						</QuietIconButton>
					</TooltipTrigger>
					<TooltipContent side="bottom">{t("locateInBib")}</TooltipContent>
				</Tooltip>
			) : null}
			{matched ? (
				<Tooltip>
					<TooltipTrigger asChild>
						<span
							role="img"
							className="inline-flex size-6 items-center justify-center text-success-ink"
							aria-label={t("inLibrary")}
						>
							<BookCheck className="size-3.5 shrink-0" aria-hidden />
						</span>
					</TooltipTrigger>
					<TooltipContent side="bottom">{t("inLibrary")}</TooltipContent>
				</Tooltip>
			) : importable ? (
				<CitationImportPopover
					citationId={citation.id}
					folders={folders}
					lastImportParentDir={lastImportParentDir}
					importing={importing}
					onImport={onImport}
					onOpenChange={onImportOpenChange}
				>
					<QuietIconButton aria-label={t("import")} disabled={importing}>
						{importing ? (
							<LoaderCircle className="size-3.5 animate-spin" />
						) : (
							<Import className="size-3.5" />
						)}
					</QuietIconButton>
				</CitationImportPopover>
			) : null}
			{link ? (
				<Tooltip>
					<TooltipTrigger asChild>
						<QuietIconButton
							aria-label={t("openLink")}
							onClick={() => openExternalUrl(link)}
						>
							<ArrowUpRight className="size-3.5" />
						</QuietIconButton>
					</TooltipTrigger>
					<TooltipContent side="bottom">{t("openLink")}</TooltipContent>
				</Tooltip>
			) : null}
		</TooltipProvider>
	);
}

function ReferenceCardSummary({
	citation,
	ordinal,
	entry,
	showProblemBody,
	allIssues,
}: {
	citation: Citation;
	ordinal: number;
	entry: CitationCheckEntry | null;
	showProblemBody: boolean;
	allIssues: boolean;
}) {
	const { t } = useTranslation("citationAudit");
	const m = citation.metadata;
	const status = entry?.status;
	const matchedRecord = entry?.matched ?? null;
	const issues = entry?.issues ?? [];
	const hasTitleMismatch = issues.some(
		(issue) => issue.code === "title_mismatch",
	);

	const keyLabel = citation.rawKey ?? citation.display ?? `[${ordinal}]`;
	const kindLabel = isBadgedRefKind(entry?.refKind)
		? t(`refKind.${entry.refKind}`)
		: null;
	const KindIcon = isBadgedRefKind(entry?.refKind)
		? REF_KIND_ICON[entry.refKind]
		: null;

	const metaParts = [
		m.authors?.length
			? m.authors.length > 1
				? `${m.authors[0]} et al.`
				: m.authors[0]
			: null,
		m.year != null ? String(m.year) : null,
		m.venue || null,
	].filter(Boolean) as string[];

	const sourceLabel = matchedRecord
		? isKnownSource(matchedRecord.source)
			? t(`checkSource.${matchedRecord.source}`)
			: matchedRecord.source
		: null;
	const showMatchedSummary =
		matchedRecord != null && status !== "verified" && !hasTitleMismatch;
	const matchedMeta = matchedRecord
		? [
				matchedRecord.year != null ? String(matchedRecord.year) : null,
				matchedRecord.venue || null,
			]
				.filter(Boolean)
				.join(" · ")
		: "";
	const visibleIssues = allIssues ? issues : issues.slice(0, 3);

	return (
		<>
			<div className="flex items-start justify-between gap-2">
				<p
					className={cn(
						"min-w-0 flex-1 text-[13px] leading-snug font-medium",
						m.title ? "text-foreground" : "text-muted-foreground",
					)}
				>
					<span className={cn(!m.title && "line-clamp-2")}>
						{m.title ?? citation.raw ?? keyLabel}
					</span>
				</p>
				<div
					className={cn(
						"flex shrink-0 items-center gap-1.5 pt-0.5",
						!showProblemBody &&
							"transition-opacity duration-150 group-focus-within:opacity-0 group-hover:opacity-0",
					)}
				>
					<ReferenceStatusBadge entry={entry} />
				</div>
			</div>

			<p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-caption leading-4 text-muted-foreground">
				{metaParts.length > 0 ? (
					<span className="truncate">{metaParts.join(" · ")}</span>
				) : null}
				{kindLabel && KindIcon ? (
					<>
						{metaParts.length > 0 ? <span aria-hidden>·</span> : null}
						<span className="inline-flex shrink-0 items-center gap-0.5">
							<KindIcon className="size-2.5 shrink-0" aria-hidden />
							{kindLabel}
						</span>
					</>
				) : null}
				{metaParts.length > 0 || kindLabel ? <span aria-hidden>·</span> : null}
				<span className="max-w-40 truncate font-mono text-micro text-muted-foreground/80">
					{keyLabel}
				</span>
			</p>

			{showProblemBody ? (
				<div className="mt-2 border-t border-(--hairline) pt-2">
					{issues.length > 0 ? (
						<ul className="space-y-1.5">
							{visibleIssues.map((issue) => (
								<IssueRow
									key={`${issue.field}-${issue.code ?? issue.message}`}
									issue={issue}
									status={status}
									matchedRecord={matchedRecord}
									sourceLabel={sourceLabel}
								/>
							))}
						</ul>
					) : null}

					{showMatchedSummary && matchedRecord ? (
						<div
							className={cn(
								"flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-micro leading-4 text-muted-foreground",
								issues.length > 0 && "mt-1.5",
							)}
						>
							{sourceLabel ? (
								<span className="font-medium text-muted-foreground">
									{sourceLabel}
								</span>
							) : null}
							{matchedMeta ? (
								<span>
									{sourceLabel ? "· " : ""}
									{matchedMeta}
								</span>
							) : null}
						</div>
					) : null}
				</div>
			) : null}
		</>
	);
}

export function CitationCard({
	citation,
	ordinal,
	entry,
	site,
	importing,
	applying,
	folders,
	lastImportParentDir,
	onLocateBib,
	onImport,
	onApply,
}: {
	citation: Citation;
	ordinal: number;
	entry: CitationCheckEntry | null;
	site: BibEntrySite | null;
	importing: boolean;
	applying: boolean;
	folders: string[];
	lastImportParentDir: string;
	onLocateBib: (site: BibEntrySite) => void;
	onImport: (citation: Citation, parentDir: string) => void;
	onApply: (citation: Citation, content: string) => void;
}) {
	const { t } = useTranslation("citationAudit");
	const [importOpen, setImportOpen] = useState(false);
	const [copied, setCopied] = useState(false);
	const [allIssues, setAllIssues] = useState(false);
	const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(
		() => () => {
			if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
		},
		[],
	);

	const matched = Boolean(citation.localMatch);
	const matchedRecord = entry?.matched ?? null;
	const issues = entry?.issues ?? [];
	const link = citationExternalUrl(citation, matchedRecord);
	const recordLink = matchedRecord ? matchedRecordUrl(matchedRecord) : null;
	const importable =
		!matched && citationImportIdentifier(citation, matchedRecord) != null;
	const popoverOpen = importable && importOpen;
	const hasActions = Boolean(site || matched || importable || link);
	const canApply = Boolean(site && citation.rawKey);
	const showProblemBody = Boolean(
		issues.length > 0 || (matchedRecord && entry?.status !== "verified"),
	);
	const hasHiddenIssues = showProblemBody && issues.length > 3 && !allIssues;

	const handleImport = (folder: string) => {
		setImportOpen(false);
		const enriched: Citation =
			matchedRecord && (!citation.metadata.doi || !citation.metadata.arxivId)
				? {
						...citation,
						metadata: {
							...citation.metadata,
							doi: citation.metadata.doi ?? matchedRecord.doi,
							arxivId: citation.metadata.arxivId ?? matchedRecord.arxivId,
							title: citation.metadata.title ?? matchedRecord.title,
						},
					}
				: citation;
		onImport(enriched, folder);
	};

	const footerLink = link && recordLink && link === recordLink ? null : link;

	const actions = hasActions ? (
		<CardIconActions
			citation={citation}
			site={site}
			matched={matched}
			importable={importable}
			importing={importing}
			link={showProblemBody ? footerLink : link}
			folders={folders}
			lastImportParentDir={lastImportParentDir}
			onLocateBib={onLocateBib}
			onImport={handleImport}
			onImportOpenChange={setImportOpen}
		/>
	) : null;

	const summary = (
		<ReferenceCardSummary
			citation={citation}
			ordinal={ordinal}
			entry={entry}
			showProblemBody={showProblemBody}
			allIssues={allIssues}
		/>
	);

	const onActivate = site ? () => onLocateBib(site) : null;

	return (
		<div className="group relative rounded-card border border-(--hairline) bg-(--surface-card-inset) px-2.5 py-2 transition-all hover:border-(--hairline-strong) hover:bg-card hover:shadow-raised">
			{onActivate ? (
				<PanelCardButton onActivate={onActivate}>{summary}</PanelCardButton>
			) : (
				<div className="block w-full rounded-md text-left">{summary}</div>
			)}

			{hasHiddenIssues ? (
				<button
					type="button"
					className={cn(
						AUDIT_FOCUS_RING,
						"mt-1 text-micro font-medium text-muted-foreground hover:text-foreground hover:underline",
					)}
					aria-label={t("checkShowAllIssues")}
					onClick={() => setAllIssues(true)}
				>
					+{issues.length - 3} {t("checkShowAllIssues")}
				</button>
			) : null}

			{showProblemBody && (matchedRecord || actions) ? (
				<div className="mt-2 flex items-center justify-between gap-2">
					<div className="flex flex-wrap items-center gap-1">
						{matchedRecord && canApply ? (
							<button
								type="button"
								disabled={applying}
								title={t("applyToBibHint", {
									key: citation.rawKey ?? "",
								})}
								className={cn(
									AUDIT_FOCUS_RING,
									"inline-flex h-6 items-center gap-1 rounded-md border border-brand-border bg-brand-surface px-2 text-micro font-medium text-brand-ink transition-colors duration-(--motion-duration-micro) hover:bg-brand/15 disabled:opacity-50",
								)}
								onClick={() =>
									onApply(
										citation,
										matchedRecordBibtex(matchedRecord, citation.rawKey),
									)
								}
							>
								{applying ? (
									<LoaderCircle className="size-3 animate-spin" aria-hidden />
								) : (
									<WandSparkles className="size-3" aria-hidden />
								)}
								{t("applyToBib")}
							</button>
						) : null}
						{matchedRecord ? (
							<button
								type="button"
								className={cn(
									AUDIT_FOCUS_RING,
									"inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-micro font-medium text-muted-foreground transition-colors duration-(--motion-duration-micro) hover:bg-muted hover:text-foreground",
								)}
								onClick={() => {
									void copyTextToClipboard(
										matchedRecordBibtex(matchedRecord, citation.rawKey),
									).then(
										() => {
											setCopied(true);
											if (copyTimerRef.current)
												clearTimeout(copyTimerRef.current);
											copyTimerRef.current = setTimeout(() => {
												copyTimerRef.current = null;
												setCopied(false);
											}, 1500);
										},
										(error) => notifyError(errorText(error)),
									);
								}}
							>
								{copied ? (
									<Check className="size-3 text-success-ink" aria-hidden />
								) : (
									<Copy className="size-3" aria-hidden />
								)}
								{copied ? t("checkCopied") : t("checkCopyRecord")}
							</button>
						) : null}
						{recordLink ? (
							<button
								type="button"
								className={cn(
									AUDIT_FOCUS_RING,
									"inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-micro font-medium text-muted-foreground transition-colors duration-(--motion-duration-micro) hover:bg-muted hover:text-foreground",
								)}
								title={matchedRecord?.title}
								onClick={() => openExternalUrl(recordLink)}
							>
								<ExternalLink className="size-3" aria-hidden />
								{t("checkOpenRecord")}
							</button>
						) : null}
					</div>
					{actions ? (
						<div className="flex shrink-0 items-center gap-0.5">{actions}</div>
					) : null}
				</div>
			) : null}

			{!showProblemBody && hasActions ? (
				<PanelCardActions
					className={cn(
						"pointer-events-none top-1 right-1.5 group-focus-within:pointer-events-auto group-hover:pointer-events-auto",
						popoverOpen && "pointer-events-auto opacity-100",
					)}
				>
					{actions}
				</PanelCardActions>
			) : null}
		</div>
	);
}
