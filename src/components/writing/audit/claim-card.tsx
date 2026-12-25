import {
	ArrowUpRight,
	BookOpen,
	Check,
	ChevronDown,
	CircleAlert,
	CircleCheck,
	CircleHelp,
	CircleX,
	Copy,
	Crosshair,
	FileQuestion,
	Lock,
	Paperclip,
	Quote,
} from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";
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
} from "@/components/writing/audit/audit-summary";
import { errorText } from "@/lib/core/error";
import { basenameOf } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";
import type { Citation } from "@/lib/paper/refs";
import { copyTextToClipboard } from "@/lib/platform/clipboard";
import { notifyError } from "@/lib/platform/notify";
import { openExternalUrl } from "@/lib/platform/open-external";
import {
	type CitationCheckEntry,
	type CitationClaimEntry,
	citationExternalUrl,
} from "@/lib/writing/citation-audit";

const LONG_EVIDENCE_CHARS = 160;

const VERDICT_THEME: Record<
	ClaimVerdict,
	{
		icon: typeof CircleCheck;
		pill: string;
		cardEdge: string;
	}
> = {
	supported: {
		icon: CircleCheck,
		pill: "bg-success-surface text-success-ink",
		cardEdge: "border-(--hairline) border-l-2 border-l-success/75",
	},
	contradicted: {
		icon: CircleX,
		pill: "bg-destructive-surface text-destructive-ink",
		cardEdge:
			"border-destructive-border border-l-2 border-l-destructive bg-destructive-surface/40",
	},
	inconclusive: {
		icon: CircleHelp,
		pill: "bg-warning-surface text-warning-ink",
		cardEdge:
			"border-warning-border border-l-2 border-l-warning/80 bg-warning-surface/40",
	},
	paywalled: {
		icon: Lock,
		pill: "bg-warning-surface text-warning-ink",
		cardEdge: "border-(--hairline) border-l-2 border-l-warning/50",
	},
	"no-text": {
		icon: FileQuestion,
		pill: "bg-muted text-muted-foreground",
		cardEdge: "border-(--hairline)",
	},
	error: {
		icon: CircleAlert,
		pill: "bg-muted text-muted-foreground",
		cardEdge: "border-(--hairline)",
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
							className="mx-0.5 inline-block max-w-36 truncate align-baseline rounded-chip bg-brand-surface px-1 py-px font-mono text-micro leading-tight font-medium text-brand-ink"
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
 * Provenance card for one in-text manuscript claim:
 * verdict badge + `.tex` file:line jump, claim sentence, cited work attribution,
 * concise rationale, verbatim source evidence excerpt, and full-text attachment
 * action when evidence is missing or behind a paywall.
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
	onLocate: (claim: CitationClaimEntry) => void;
	onOpenCited: (citation: Citation, evidence?: string) => void;
	onOpenEvidence: (relPath: string, evidence?: string) => void;
	onInspectReference: (citationId: string) => void;
}) {
	const { t } = useTranslation("citationAudit");
	const [expanded, setExpanded] = useState(false);
	const [copied, setCopied] = useState(false);
	const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(
		() => () => {
			if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
		},
		[],
	);

	const verdict = claim.verdict;
	const { icon: VerdictIcon, pill, cardEdge } = VERDICT_THEME[verdict];
	const evidence = claim.evidence ?? "";
	const evidencePath = claim.evidencePath;
	const sourceLabel =
		claim.evidenceSource === "library" ||
		claim.evidenceSource === "open-access-pdf" ||
		claim.evidenceSource === "attached"
			? t(`claimsEvidenceSource.${claim.evidenceSource}`)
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
	const locationLabel = claim.path
		? `${basenameOf(claim.path)}:${claim.line ?? 1}`
		: null;

	const missingHint =
		verdict === "paywalled"
			? t("claimsPaywallHint")
			: verdict === "no-text"
				? t("claimsNoTextHint")
				: t("claimsErrorHint");

	return (
		<article
			className={cn(
				"rounded-card border bg-(--surface-card-inset) p-2.5 transition-all hover:border-(--hairline-strong) hover:bg-card hover:shadow-raised",
				cardEdge,
			)}
		>
			<div className="flex items-center justify-between gap-2">
				<span
					className={cn(
						"inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-micro leading-4 font-medium",
						pill,
					)}
				>
					<VerdictIcon className="size-3 shrink-0" aria-hidden />
					{t(`claimVerdict.${verdict}`)}
				</span>
				<TooltipProvider delayDuration={250}>
					<Tooltip>
						<TooltipTrigger asChild>
							<button
								type="button"
								className={cn(
									AUDIT_FOCUS_RING,
									"inline-flex max-w-36 items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-micro text-muted-foreground transition-colors duration-(--motion-duration-micro) hover:bg-muted hover:text-foreground",
								)}
								aria-label={t("claimsLocate")}
								onClick={() => onLocate(claim)}
							>
								<Crosshair className="size-3 shrink-0" aria-hidden />
								{locationLabel ? (
									<span className="truncate tabular-nums">{locationLabel}</span>
								) : null}
							</button>
						</TooltipTrigger>
						<TooltipContent side="bottom">{t("claimsLocate")}</TooltipContent>
					</Tooltip>
				</TooltipProvider>
			</div>

			<button
				type="button"
				className={cn(
					AUDIT_FOCUS_RING,
					"mt-1.5 block w-full text-left text-[12.5px] leading-relaxed text-foreground transition-colors duration-(--motion-duration-micro) hover:text-foreground/85",
				)}
				title={t("claimsLocate")}
				onClick={() => onLocate(claim)}
			>
				<span className="line-clamp-4">
					<HighlightedClaimSentence sentence={claim.sentence} />
				</span>
			</button>

			<div className="mt-1.5 flex items-center gap-1.5 text-caption leading-4 text-muted-foreground">
				{citation?.rawKey ? (
					<span className="max-w-28 shrink-0 truncate rounded-chip bg-muted/80 px-1 py-px font-mono text-micro font-medium tabular-nums">
						{citation.rawKey}
					</span>
				) : null}
				{citation?.localMatch ? (
					<button
						type="button"
						className={cn(
							AUDIT_FOCUS_RING,
							"inline-flex min-w-0 flex-1 items-center gap-1 truncate text-left font-medium text-foreground/75 transition-colors duration-(--motion-duration-micro) hover:text-brand-ink hover:underline",
						)}
						title={
							evidence ? t("claimsOpenCitedAtEvidence") : t("claimsOpenCited")
						}
						onClick={() => onOpenCited(citation, evidence)}
					>
						<BookOpen
							className="size-3 shrink-0 text-success-ink"
							aria-hidden
						/>
						<span className="truncate">{citedTitle}</span>
					</button>
				) : (
					<button
						type="button"
						className={cn(
							AUDIT_FOCUS_RING,
							"min-w-0 flex-1 truncate text-left transition-colors duration-(--motion-duration-micro) hover:text-foreground hover:underline",
						)}
						title={t("claimsInspectRef")}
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
									aria-label={t("openLink")}
									onClick={() => openExternalUrl(externalLink)}
								>
									<ArrowUpRight className="size-3" aria-hidden />
								</button>
							</TooltipTrigger>
							<TooltipContent side="bottom">{t("openLink")}</TooltipContent>
						</Tooltip>
					</TooltipProvider>
				) : null}
			</div>

			{claim.rationale && verdict !== "error" ? (
				<p className="mt-1.5 text-caption leading-relaxed text-foreground/80">
					{claim.rationale}
				</p>
			) : null}

			{evidence ? (
				<div className="mt-2 rounded-lg border border-(--hairline) bg-muted/35 p-2">
					<div className="flex items-center gap-1.5 text-micro leading-4 text-muted-foreground">
						<Quote className="size-3 shrink-0 opacity-70" aria-hidden />
						{sourceLabel ? (
							evidencePath ? (
								<button
									type="button"
									className={cn(
										AUDIT_FOCUS_RING,
										"truncate text-left font-medium text-brand-ink hover:underline",
									)}
									title={
										/\.pdf$/i.test(evidencePath)
											? t("claimsOpenCitedAtEvidence")
											: t("claimsOpenAttached")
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
										"truncate text-left font-medium text-brand-ink hover:underline",
									)}
									title={t("claimsOpenCitedAtEvidence")}
									onClick={() => onOpenCited(citation, evidence)}
								>
									{sourceLabel}
								</button>
							) : oaPdfUrl && claim.evidenceSource === "open-access-pdf" ? (
								<button
									type="button"
									className={cn(
										AUDIT_FOCUS_RING,
										"inline-flex items-center gap-0.5 truncate text-left font-medium text-brand-ink hover:underline",
									)}
									title={t("claimsOpenPdf")}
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
										? t("claimsCollapseEvidence")
										: t("claimsExpandEvidence")}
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
								{copied ? t("checkCopied") : t("claimsCopyEvidence")}
							</button>
						</span>
					</div>
					<blockquote
						className={cn(
							"mt-1.5 border-l-2 border-(--hairline-strong) pl-2 text-caption leading-relaxed text-muted-foreground",
							expanded ? "whitespace-pre-line" : "line-clamp-3",
						)}
					>
						“{evidence}”
					</blockquote>
				</div>
			) : null}

			{needsText ? (
				<div className="mt-2 rounded-lg border border-dashed border-warning-border bg-warning-surface/65 px-2.5 py-2">
					{verdict === "error" && claim.rationale ? (
						<p className="mb-1 break-words font-mono text-micro leading-4 text-destructive-ink">
							{claim.rationale}
						</p>
					) : null}
					<p className="text-caption leading-4 text-muted-foreground">
						{missingHint}
					</p>
					<button
						type="button"
						className={cn(
							AUDIT_FOCUS_RING,
							"mt-1.5 inline-flex items-center gap-1 rounded-md border border-brand-border bg-brand-surface px-2 py-1 text-caption font-medium text-brand-ink transition-colors duration-(--motion-duration-micro) hover:bg-brand/15",
						)}
						onClick={() => onAttachEvidence(claim.citationId)}
					>
						<Paperclip className="size-3 shrink-0" aria-hidden />
						{t("claimsAttach")}
					</button>
				</div>
			) : null}
		</article>
	);
}
