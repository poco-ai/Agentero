import {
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
	MessageSquareCheck,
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
	type CitationClaimEntry,
	citationExternalUrl,
	citationImportIdentifier,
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

type BadgedRefKind =
	| "blog"
	| "code"
	| "dataset"
	| "docs"
	| "webpage"
	| "tech-report"
	| "preprint";

const REF_KIND_STYLE: Record<
	BadgedRefKind,
	{ icon: typeof Globe; pillClass: string }
> = {
	blog: {
		icon: Rss,
		pillClass: "border-sky-500/25 bg-sky-500/10 text-sky-700 dark:text-sky-400",
	},
	code: {
		icon: CodeXml,
		pillClass:
			"border-violet-500/25 bg-violet-500/10 text-violet-700 dark:text-violet-400",
	},
	dataset: {
		icon: Database,
		pillClass:
			"border-teal-500/25 bg-teal-500/10 text-teal-700 dark:text-teal-400",
	},
	docs: {
		icon: FileCode2,
		pillClass:
			"border-indigo-500/25 bg-indigo-500/10 text-indigo-700 dark:text-indigo-400",
	},
	webpage: {
		icon: Globe,
		pillClass: "border-sky-500/25 bg-sky-500/10 text-sky-700 dark:text-sky-400",
	},
	"tech-report": {
		icon: BookText,
		pillClass: "border-(--hairline) bg-muted/65 text-muted-foreground",
	},
	preprint: {
		icon: FileText,
		pillClass: "border-(--hairline) bg-muted/65 text-muted-foreground",
	},
};

function isBadgedRefKind(kind?: string): kind is BadgedRefKind {
	return Boolean(kind && Object.hasOwn(REF_KIND_STYLE, kind));
}

function ReferenceKindBadge({ kind }: { kind?: string }) {
	const { t } = useTranslation("citationAudit");
	if (!isBadgedRefKind(kind)) return null;
	const { icon: Icon, pillClass } = REF_KIND_STYLE[kind];
	return (
		<span
			className={cn(
				"inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-micro leading-none font-medium",
				pillClass,
			)}
		>
			<Icon className="size-2.5 shrink-0" aria-hidden />
			{t(`refKind.${kind}`)}
		</span>
	);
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
			<span className="inline-flex items-center gap-1 rounded-full border border-warning-border bg-warning-surface px-1.5 py-0.5 text-micro leading-none font-medium text-warning-ink">
				<TriangleAlert className="size-2.5 shrink-0" aria-hidden />
				{t("checkFlag.minor")}
			</span>
		);
	}
	if (entry.status === "major") {
		return (
			<span className="inline-flex items-center gap-1 rounded-full border border-destructive-border bg-destructive-surface px-1.5 py-0.5 text-micro leading-none font-medium text-destructive-ink">
				<CircleSlash className="size-2.5 shrink-0" aria-hidden />
				{t("checkFlag.major")}
			</span>
		);
	}
	return (
		<span className="inline-flex items-center gap-1 rounded-full bg-muted px-1.5 py-0.5 text-micro leading-none font-medium text-muted-foreground">
			<CircleAlert className="size-2.5 shrink-0 text-warning-ink" aria-hidden />
			{isUnconfirmedEntry(entry)
				? t("checkFlag.unconfirmed")
				: t("checkFlag.error")}
		</span>
	);
}

function ReferenceCardBody({
	citation,
	ordinal,
	entry,
	claims,
	canApply,
	applying,
	onApply,
	onShowClaims,
}: {
	citation: Citation;
	ordinal: number;
	entry: CitationCheckEntry | null;
	claims: CitationClaimEntry[];
	canApply: boolean;
	applying: boolean;
	onApply?: (citation: Citation, content: string) => void;
	onShowClaims: (citationId: string) => void;
}) {
	const { t } = useTranslation("citationAudit");
	const m = citation.metadata;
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

	const contradictedClaims = claims.filter(
		(c) => c.verdict === "contradicted",
	).length;
	const inconclusiveClaims = claims.filter(
		(c) => c.verdict === "inconclusive",
	).length;
	const supportedClaims = claims.filter(
		(c) => c.verdict === "supported",
	).length;

	const recordLink = matchedRecord ? matchedRecordUrl(matchedRecord) : null;
	const sourceLabel = matchedRecord
		? isKnownSource(matchedRecord.source)
			? t(`checkSource.${matchedRecord.source}`)
			: matchedRecord.source
		: null;

	return (
		<>
			<div className="flex flex-wrap items-center gap-1.5 pr-16">
				<span className="max-w-40 shrink-0 truncate rounded-chip bg-muted/85 px-1.5 py-0.5 font-mono text-micro leading-none font-medium text-muted-foreground tabular-nums">
					{citation.rawKey ?? citation.display ?? `[${ordinal}]`}
				</span>
				<ReferenceStatusBadge entry={entry} />
				<ReferenceKindBadge kind={entry?.refKind} />
				{matched ? (
					<TooltipProvider delayDuration={300}>
						<Tooltip>
							<TooltipTrigger asChild>
								<span
									role="img"
									className="inline-flex items-center text-success-ink"
									aria-label={t("inLibrary")}
								>
									<BookCheck className="size-3.5 shrink-0" aria-hidden />
								</span>
							</TooltipTrigger>
							<TooltipContent side="bottom">{t("inLibrary")}</TooltipContent>
						</Tooltip>
					</TooltipProvider>
				) : null}
			</div>

			<p
				className={cn(
					"mt-1.5 line-clamp-2 text-[13px] font-medium leading-snug",
					m.title ? "text-foreground" : "text-muted-foreground",
				)}
			>
				{m.title ?? citation.raw ?? citation.rawKey ?? citation.id}
			</p>

			{metaParts.length > 0 ? (
				<p className="mt-0.5 truncate text-caption leading-4 text-muted-foreground">
					{metaParts.join(" · ")}
				</p>
			) : null}

			{claims.length > 0 ? (
				<button
					type="button"
					className={cn(
						AUDIT_FOCUS_RING,
						"mt-1.5 inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-micro leading-4 font-medium transition-colors duration-(--motion-duration-micro)",
						contradictedClaims > 0
							? "border-destructive-border bg-destructive-surface text-destructive-ink hover:bg-destructive/15"
							: inconclusiveClaims > 0
								? "border-warning-border bg-warning-surface text-warning-ink hover:bg-warning/15"
								: "border-(--hairline) bg-muted/40 text-muted-foreground hover:border-(--hairline-strong) hover:text-foreground",
					)}
					onClick={(event) => {
						event.stopPropagation();
						onShowClaims(citation.id);
					}}
				>
					<MessageSquareCheck className="size-3 shrink-0" aria-hidden />
					<span className="tabular-nums">
						{t("claimsCitedCount", { count: claims.length })}
					</span>
					<span className="flex items-center gap-0.5" aria-hidden>
						{supportedClaims > 0 ? (
							<span className="size-1.5 rounded-full bg-success" />
						) : null}
						{inconclusiveClaims > 0 ? (
							<span className="size-1.5 rounded-full bg-warning" />
						) : null}
						{contradictedClaims > 0 ? (
							<span className="size-1.5 rounded-full bg-destructive" />
						) : null}
					</span>
				</button>
			) : null}

			{issues.length > 0 || (matchedRecord && status !== "verified") ? (
				<div
					className={cn(
						"mt-2 space-y-1.5 rounded-lg border p-2",
						status === "major"
							? "border-destructive-border bg-destructive-surface"
							: status === "minor"
								? "border-warning-border bg-warning-surface"
								: "border-(--hairline) bg-muted/35",
					)}
				>
					{issues.length > 0 ? (
						<ul className="space-y-1">
							{(allIssues ? issues : issues.slice(0, 2)).map((issue) => {
								const fieldLabel = isKnownIssueField(issue.field)
									? t(`checkField.${issue.field}`)
									: issue.field;
								return (
									<li
										key={`${issue.field}-${issue.message}`}
										className="flex items-start gap-1.5 text-caption leading-4"
									>
										<span
											className={cn(
												"mt-px shrink-0 rounded-chip px-1 py-px text-micro leading-tight font-medium",
												status === "major"
													? "bg-destructive/15 text-destructive-ink"
													: status === "minor"
														? "bg-warning/15 text-warning-ink"
														: "bg-muted text-muted-foreground",
											)}
										>
											{fieldLabel}
										</span>
										<span
											className={cn(
												"min-w-0 flex-1 break-words",
												status === "major"
													? "text-destructive-ink"
													: status === "minor"
														? "text-warning-ink"
														: "text-muted-foreground",
											)}
										>
											{issue.message}
										</span>
									</li>
								);
							})}
							{issues.length > 2 && !allIssues ? (
								<li>
									<button
										type="button"
										className={cn(
											AUDIT_FOCUS_RING,
											"text-micro font-medium text-muted-foreground hover:text-foreground hover:underline",
										)}
										aria-label={t("checkShowAllIssues")}
										onClick={(event) => {
											event.stopPropagation();
											setAllIssues(true);
										}}
									>
										+{issues.length - 2} {t("checkShowAllIssues")}
									</button>
								</li>
							) : null}
						</ul>
					) : null}

					{matchedRecord && status !== "verified" ? (
						<div className="border-t border-(--hairline) pt-1.5">
							<div className="flex items-center gap-1.5 text-micro leading-4 text-muted-foreground">
								{sourceLabel ? (
									<span className="shrink-0 rounded-chip bg-background/80 px-1 py-px font-medium ring-1 ring-(--hairline-ring)">
										{sourceLabel}
									</span>
								) : null}
								<span className="truncate font-medium text-foreground/85">
									{matchedRecord.title}
								</span>
							</div>
							{matchedRecord.year || matchedRecord.venue ? (
								<p className="mt-0.5 truncate text-micro leading-4 text-muted-foreground">
									{[
										matchedRecord.year != null
											? String(matchedRecord.year)
											: null,
										matchedRecord.venue || null,
									]
										.filter(Boolean)
										.join(" · ")}
								</p>
							) : null}
							<div className="mt-1.5 flex flex-wrap items-center gap-1.5">
								{canApply && onApply ? (
									<button
										type="button"
										disabled={applying}
										title={t("applyToBibHint", {
											key: citation.rawKey ?? "",
										})}
										className={cn(
											AUDIT_FOCUS_RING,
											"inline-flex items-center gap-1 rounded-md border border-brand-border bg-brand-surface px-1.5 py-0.5 text-micro font-medium text-brand-ink transition-colors duration-(--motion-duration-micro) hover:bg-brand/15 disabled:opacity-50",
										)}
										onClick={(event) => {
											event.stopPropagation();
											onApply(
												citation,
												matchedRecordBibtex(matchedRecord, citation.rawKey),
											);
										}}
									>
										{applying ? (
											<LoaderCircle
												className="size-2.5 animate-spin"
												aria-hidden
											/>
										) : (
											<WandSparkles className="size-2.5" aria-hidden />
										)}
										{t("applyToBib")}
									</button>
								) : null}
								{recordLink ? (
									<button
										type="button"
										className={cn(
											AUDIT_FOCUS_RING,
											"inline-flex items-center gap-1 rounded-md border border-(--hairline) bg-background/80 px-1.5 py-0.5 text-micro font-medium text-foreground/85 transition-colors duration-(--motion-duration-micro) hover:border-(--hairline-strong) hover:bg-background",
										)}
										title={matchedRecord.title}
										onClick={(event) => {
											event.stopPropagation();
											openExternalUrl(recordLink);
										}}
									>
										<ExternalLink className="size-2.5" aria-hidden />
										{t("checkOpenRecord")}
									</button>
								) : null}
								<button
									type="button"
									className={cn(
										AUDIT_FOCUS_RING,
										"inline-flex items-center gap-1 rounded-md border border-(--hairline) bg-background/80 px-1.5 py-0.5 text-micro font-medium text-foreground/85 transition-colors duration-(--motion-duration-micro) hover:border-(--hairline-strong) hover:bg-background",
									)}
									onClick={(event) => {
										event.stopPropagation();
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
										<Check className="size-2.5 text-success-ink" aria-hidden />
									) : (
										<Copy className="size-2.5" aria-hidden />
									)}
									{copied ? t("checkCopied") : t("checkCopyRecord")}
								</button>
							</div>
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
	claims,
	site,
	importing,
	applying,
	folders,
	lastImportParentDir,
	onOpenMatched,
	onLocateBib,
	onImport,
	onApply,
	onShowClaims,
}: {
	citation: Citation;
	ordinal: number;
	entry: CitationCheckEntry | null;
	claims: CitationClaimEntry[];
	site: BibEntrySite | null;
	importing: boolean;
	applying: boolean;
	folders: string[];
	lastImportParentDir: string;
	onOpenMatched: (citation: Citation) => void;
	onLocateBib: (site: BibEntrySite) => void;
	onImport: (citation: Citation, parentDir: string) => void;
	onApply: (citation: Citation, content: string) => void;
	onShowClaims: (citationId: string) => void;
}) {
	const { t } = useTranslation("citationAudit");
	const matched = Boolean(citation.localMatch);
	const matchedRecord = entry?.matched ?? null;
	const link = citationExternalUrl(citation, matchedRecord);
	const importable =
		!matched && citationImportIdentifier(citation, matchedRecord) != null;
	const canApply = Boolean(site && citation.rawKey);

	const cardTone =
		entry?.status === "major"
			? "border-(--hairline) border-l-2 border-l-destructive/80 bg-destructive-surface/40"
			: entry?.status === "minor"
				? "border-(--hairline) border-l-2 border-l-warning/80 bg-warning-surface/40"
				: "border-(--hairline) bg-(--surface-card-inset)";

	const handleImport = (folder: string) => {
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

	const body = (
		<ReferenceCardBody
			citation={citation}
			ordinal={ordinal}
			entry={entry}
			claims={claims}
			canApply={canApply}
			applying={applying}
			onApply={onApply}
			onShowClaims={onShowClaims}
		/>
	);

	const onActivate = matched
		? () => onOpenMatched(citation)
		: site
			? () => onLocateBib(site)
			: null;

	return (
		<div
			className={cn(
				"group relative rounded-card border px-2.5 py-2 transition-all hover:border-(--hairline-strong) hover:bg-card hover:shadow-raised",
				cardTone,
			)}
		>
			{onActivate ? (
				<PanelCardButton onActivate={onActivate}>{body}</PanelCardButton>
			) : (
				<div className="block w-full rounded-md text-left">{body}</div>
			)}

			{site || importable || link ? (
				<PanelCardActions className="top-1.5 right-1.5">
					{site ? (
						<TooltipProvider delayDuration={250}>
							<Tooltip>
								<TooltipTrigger asChild>
									<QuietIconButton
										aria-label={t("locateInBib")}
										onClick={() => onLocateBib(site)}
									>
										<Crosshair className="size-3.5" />
									</QuietIconButton>
								</TooltipTrigger>
								<TooltipContent side="bottom">
									{t("locateInBib")}
								</TooltipContent>
							</Tooltip>
						</TooltipProvider>
					) : null}
					{importable ? (
						<CitationImportPopover
							citationId={citation.id}
							folders={folders}
							lastImportParentDir={lastImportParentDir}
							importing={importing}
							onImport={handleImport}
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
						<TooltipProvider delayDuration={250}>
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
						</TooltipProvider>
					) : null}
				</PanelCardActions>
			) : null}
		</div>
	);
}
