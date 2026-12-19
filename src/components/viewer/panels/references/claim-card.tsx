import {
	AlertCircle,
	ArrowUpRight,
	BookOpen,
	Check,
	CheckCircle2,
	ChevronDown,
	CircleHelp,
	Copy,
	Crosshair,
	FileQuestion,
	Lock,
	Paperclip,
	Quote,
	XCircle,
} from "lucide-react";
import { Fragment, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import {
	AUDIT_FOCUS_RING,
	type ClaimVerdict,
} from "@/components/viewer/panels/references/audit-summary";
import { errorText } from "@/lib/core/error";
import { cn } from "@/lib/core/utils";
import {
	type Citation,
	type CitationCheckEntry,
	type CitationClaimEntry,
	citationExternalUrl,
} from "@/lib/paper/refs";
import { copyTextToClipboard } from "@/lib/platform/clipboard";
import { notifyError } from "@/lib/platform/notify";
import { openExternalUrl } from "@/lib/platform/open-external";

const LONG_EVIDENCE_CHARS = 160;

const VERDICT_THEME: Record<
	ClaimVerdict,
	{
		icon: typeof CheckCircle2;
		pill: string;
		cardEdge: string;
	}
> = {
	supported: {
		icon: CheckCircle2,
		pill: "bg-emerald-500/12 text-emerald-700 dark:text-emerald-400",
		cardEdge: "border-border/55 border-l-2 border-l-emerald-500/70",
	},
	contradicted: {
		icon: XCircle,
		pill: "bg-destructive/12 text-destructive",
		cardEdge:
			"border-destructive/25 border-l-2 border-l-destructive bg-destructive/[0.02]",
	},
	inconclusive: {
		icon: CircleHelp,
		pill: "bg-amber-500/12 text-amber-700 dark:text-amber-400",
		cardEdge:
			"border-amber-500/25 border-l-2 border-l-amber-500/80 bg-amber-500/[0.02]",
	},
	paywalled: {
		icon: Lock,
		pill: "bg-amber-500/10 text-amber-700 dark:text-amber-400",
		cardEdge: "border-border/60 border-l-2 border-l-amber-500/50",
	},
	"no-text": {
		icon: FileQuestion,
		pill: "bg-muted text-muted-foreground",
		cardEdge: "border-border/55",
	},
	error: {
		icon: AlertCircle,
		pill: "bg-muted text-muted-foreground",
		cardEdge: "border-border/55",
	},
};

/** Render inline `[key]` / `[12]` citation markers inside a claim as crisp pills. */
function HighlightedClaimSentence({ sentence }: { sentence: string }) {
	let offset = 0;
	const tokens = sentence.split(/(\[[^\]]+\])/g).map((text) => {
		const start = offset;
		offset += text.length;
		return { text, key: `${start}:${text}` };
	});
	return (
		<>
			{tokens.map(({ text, key }) => {
				if (text.startsWith("[") && text.endsWith("]") && text.length <= 48) {
					return (
						<span
							key={key}
							className="mx-0.5 inline-block max-w-36 truncate align-baseline rounded bg-primary/10 px-1 py-px font-mono text-[10px] leading-tight font-medium text-primary"
						>
							{text}
						</span>
					);
				}
				return <Fragment key={key}>{text}</Fragment>;
			})}
		</>
	);
}

/**
 * Antigravity-inspired provenance card for one in-text claim:
 * verdict badge + locate-in-manuscript control, styled claim sentence,
 * cited reference link, concise AI rationale, verbatim source evidence card,
 * and actionable full-text attachment strip when evidence is missing.
 */
export function ClaimCard({
	claim,
	citation,
	checkEntry,
	onAttachEvidence,
	onLocate,
	onOpenCited,
	onOpenEvidence,
	onInspectReference,
}: {
	claim: CitationClaimEntry;
	citation?: Citation;
	checkEntry?: CitationCheckEntry | null;
	onAttachEvidence: (citationId: string) => void;
	onLocate: (sentence: string) => void;
	onOpenCited: (citation: Citation, evidence?: string) => void;
	onOpenEvidence: (relPath: string, evidence?: string) => void;
	onInspectReference: (citationId: string) => void;
}) {
	const { t } = useTranslation("viewer");
	const [expanded, setExpanded] = useState(false);
	const [copied, setCopied] = useState(false);
	const verdict = claim.verdict;
	const { icon: VerdictIcon, pill, cardEdge } = VERDICT_THEME[verdict];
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
	const citedTitle =
		citation?.metadata.title ??
		checkEntry?.matched?.title ??
		citation?.rawKey ??
		claim.citationId;
	const externalLink = citation
		? citationExternalUrl(citation, checkEntry?.matched)
		: null;
	const oaPdfUrl = checkEntry?.matched?.pdfUrl ?? null;

	const missingHint =
		verdict === "paywalled"
			? t("references.claimsPaywallHint")
			: verdict === "no-text"
				? t("references.claimsNoTextHint")
				: t("references.claimsErrorHint");

	return (
		<article
			className={cn(
				"rounded-xl border bg-background/65 p-2.5 transition-all hover:border-border/90 hover:bg-background/95 hover:shadow-2xs",
				cardEdge,
			)}
		>
			{/* Verdict header + manuscript locator */}
			<div className="flex items-center justify-between gap-2">
				<span
					className={cn(
						"inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] leading-4 font-medium",
						pill,
					)}
				>
					<VerdictIcon className="size-3 shrink-0" aria-hidden />
					{t(`references.claimVerdict.${verdict}`)}
				</span>
				<TooltipProvider delayDuration={250}>
					<Tooltip>
						<TooltipTrigger asChild>
							<button
								type="button"
								className={cn(
									AUDIT_FOCUS_RING,
									"inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
								)}
								aria-label={t("references.claimsLocate")}
								onClick={() => onLocate(claim.sentence)}
							>
								<Crosshair className="size-3 shrink-0" aria-hidden />
							</button>
						</TooltipTrigger>
						<TooltipContent side="bottom">
							{t("references.claimsLocate")}
						</TooltipContent>
					</Tooltip>
				</TooltipProvider>
			</div>

			{/* Manuscript claim sentence (clickable to highlight in PDF) */}
			<button
				type="button"
				className={cn(
					AUDIT_FOCUS_RING,
					"mt-1.5 block w-full text-left text-[12.5px] leading-relaxed text-foreground transition-colors hover:text-foreground/85",
				)}
				title={t("references.claimsLocate")}
				onClick={() => onLocate(claim.sentence)}
			>
				<span className="line-clamp-4">
					<HighlightedClaimSentence sentence={claim.sentence} />
				</span>
			</button>

			{/* Cited reference attribution row */}
			<div className="mt-1.5 flex items-center gap-1.5 text-[11px] leading-4 text-muted-foreground">
				{citation?.display ? (
					<span className="shrink-0 rounded bg-muted/80 px-1 py-px font-mono text-[10px] font-medium tabular-nums">
						{citation.display}
					</span>
				) : null}
				{citation?.localMatch ? (
					<button
						type="button"
						className={cn(
							AUDIT_FOCUS_RING,
							"inline-flex min-w-0 flex-1 items-center gap-1 truncate text-left font-medium text-foreground/75 transition-colors hover:text-primary hover:underline",
						)}
						title={
							evidence
								? t("references.claimsOpenCitedAtEvidence")
								: t("references.claimsOpenCited")
						}
						onClick={() => onOpenCited(citation, evidence)}
					>
						<BookOpen
							className="size-3 shrink-0 text-emerald-600 dark:text-emerald-500"
							aria-hidden
						/>
						<span className="truncate">{citedTitle}</span>
					</button>
				) : (
					<button
						type="button"
						className={cn(
							AUDIT_FOCUS_RING,
							"min-w-0 flex-1 truncate text-left transition-colors hover:text-foreground hover:underline",
						)}
						title={t("references.claimsInspectRef")}
						onClick={() => onInspectReference(claim.citationId)}
					>
						→ {citedTitle}
					</button>
				)}
				{!citation?.localMatch && externalLink ? (
					<TooltipProvider delayDuration={250}>
						<Tooltip>
							<TooltipTrigger asChild>
								<button
									type="button"
									className={cn(
										AUDIT_FOCUS_RING,
										"shrink-0 p-0.5 text-muted-foreground hover:text-foreground",
									)}
									aria-label={t("references.openLink")}
									onClick={() => openExternalUrl(externalLink)}
								>
									<ArrowUpRight className="size-3" aria-hidden />
								</button>
							</TooltipTrigger>
							<TooltipContent side="bottom">
								{t("references.openLink")}
							</TooltipContent>
						</Tooltip>
					</TooltipProvider>
				) : null}
			</div>

			{/* Concise AI rationale (for settled verdicts; error reasons show in the failure strip below) */}
			{claim.rationale && verdict !== "error" ? (
				<p className="mt-1.5 text-[11px] leading-relaxed text-foreground/80">
					{claim.rationale}
				</p>
			) : null}

			{/* Verbatim source evidence provenance card */}
			{evidence ? (
				<div className="mt-2 rounded-lg border border-border/55 bg-muted/35 p-2">
					<div className="flex items-center gap-1.5 text-[10.5px] leading-4 text-muted-foreground">
						<Quote className="size-3 shrink-0 opacity-70" aria-hidden />
						{sourceLabel ? (
							evidencePath ? (
								<button
									type="button"
									className={cn(
										AUDIT_FOCUS_RING,
										"truncate text-left font-medium text-primary hover:underline",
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
							) : citation?.localMatch && claim.evidenceSource === "library" ? (
								<button
									type="button"
									className={cn(
										AUDIT_FOCUS_RING,
										"truncate text-left font-medium text-primary hover:underline",
									)}
									title={t("references.claimsOpenCitedAtEvidence")}
									onClick={() => onOpenCited(citation, evidence)}
								>
									{sourceLabel}
								</button>
							) : oaPdfUrl && claim.evidenceSource === "open-access-pdf" ? (
								<button
									type="button"
									className={cn(
										AUDIT_FOCUS_RING,
										"inline-flex items-center gap-0.5 truncate text-left font-medium text-primary hover:underline",
									)}
									title={t("references.claimsOpenPdf")}
									onClick={() => openExternalUrl(oaPdfUrl)}
								>
									<span className="truncate">{sourceLabel}</span>
									<ArrowUpRight className="size-2.5 shrink-0" aria-hidden />
								</button>
							) : (
								<span className="truncate font-medium">{sourceLabel}</span>
							)
						) : null}
						<span className="ml-auto flex shrink-0 items-center gap-1">
							{evidence.length > LONG_EVIDENCE_CHARS ? (
								<button
									type="button"
									className={cn(
										AUDIT_FOCUS_RING,
										"inline-flex items-center gap-0.5 px-1 text-muted-foreground hover:text-foreground",
									)}
									onClick={() => setExpanded((value) => !value)}
								>
									{expanded
										? t("references.claimsCollapseEvidence")
										: t("references.claimsExpandEvidence")}
									<ChevronDown
										className={cn(
											"size-3 transition-transform",
											expanded && "rotate-180",
										)}
										aria-hidden
									/>
								</button>
							) : null}
							<button
								type="button"
								className={cn(
									AUDIT_FOCUS_RING,
									"inline-flex items-center gap-0.5 px-1 text-muted-foreground hover:text-foreground",
								)}
								onClick={() => {
									void copyTextToClipboard(evidence).then(
										() => {
											setCopied(true);
											setTimeout(() => setCopied(false), 1500);
										},
										(error) => notifyError(errorText(error)),
									);
								}}
							>
								{copied ? (
									<Check
										className="size-3 text-emerald-600 dark:text-emerald-500"
										aria-hidden
									/>
								) : (
									<Copy className="size-3" aria-hidden />
								)}
								{copied
									? t("references.checkCopied")
									: t("references.claimsCopyEvidence")}
							</button>
						</span>
					</div>
					<blockquote
						className={cn(
							"mt-1.5 border-l-2 border-border/70 pl-2 text-[11.5px] leading-relaxed text-muted-foreground",
							expanded ? "whitespace-pre-line" : "line-clamp-3",
						)}
					>
						“{evidence}”
					</blockquote>
				</div>
			) : null}

			{/* Actionable attach full-text strip for paywalled / no-text / failed claims */}
			{needsText ? (
				<div className="mt-2 rounded-lg border border-dashed border-amber-500/35 bg-amber-500/[0.04] px-2.5 py-2">
					{verdict === "error" && claim.rationale ? (
						<p className="mb-1 break-words font-mono text-[10.5px] leading-4 text-destructive/90">
							{claim.rationale}
						</p>
					) : null}
					<p className="text-[11px] leading-4 text-muted-foreground">
						{missingHint}
					</p>
					<button
						type="button"
						className={cn(
							AUDIT_FOCUS_RING,
							"mt-1.5 inline-flex items-center gap-1 rounded-md border border-primary/30 bg-primary/[0.08] px-2 py-1 text-[11px] font-medium text-primary transition-colors hover:bg-primary/15",
						)}
						onClick={() => onAttachEvidence(claim.citationId)}
					>
						<Paperclip className="size-3 shrink-0" aria-hidden />
						{t("references.claimsAttach")}
					</button>
				</div>
			) : null}
		</article>
	);
}
