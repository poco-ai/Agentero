/**
 * Optional enrichment for citation cards (#1367): EasyScholar venue metrics
 * and "which of my papers also cite this reference". Shared by the PDF hover
 * card and the References panel. Everything is lazy (only while a card is
 * expanded), best-effort and cached per identifier for the session.
 */
import {
	CircleAlert,
	CircleCheck,
	CircleX,
	Library,
	OctagonAlert,
	TriangleAlert,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSettings } from "@/hooks/use-app-stores";
import {
	type CitedByPaper,
	fetchCitationCheckSidecar,
	fetchCitationCitedBy,
	fetchVenueRanks,
} from "@/lib/paper/citation-extras";
import type { Citation, CitationCheckEntry } from "@/lib/paper/refs";
import type { PaperMetadata } from "@/lib/paper/types";
import { isRepositoryVenue, venueInfo } from "@/lib/paper/venue-info";

export type CitationExtrasData = {
	/** Formatted, settings-filtered EasyScholar metrics (`CCF-A`, `IF 25.6`…). */
	metrics: string[];
	/** Other vault papers citing this reference; `null` = none / not loaded. */
	citedBy: CitedByPaper[] | null;
	loading: boolean;
	/** Citation-check verdict for this reference; `null` = unchecked. */
	checkEntry: CitationCheckEntry | null;
	/** Number of contradicted claims citing this reference. */
	contradictedClaims: number;
};

/**
 * In-library citations read their synced `#easyscholar:` tags; references
 * outside the library look the venue up by name (cached, key-gated).
 * The cited-by scan runs for both.
 */
export function useCitationExtras({
	vaultPath,
	paperPath,
	citation,
	local,
	active,
}: {
	vaultPath: string | null;
	/** Paper currently being read: excluded from the cited-by list. */
	paperPath: string | null;
	citation: Citation;
	local: PaperMetadata | null;
	/** Only fetch while the card is expanded. */
	active: boolean;
}): CitationExtrasData {
	const ranks = useSettings((s) => s.easyScholarRanks);

	// In-library: metrics come from synced tags, synchronously.
	const localMetrics = useMemo(
		() => (local ? venueInfo(local, ranks).metrics : []),
		[local, ranks],
	);

	const venue = (citation.metadata.venue ?? local?.publication ?? "").trim();
	const [remoteTags, setRemoteTags] = useState<string[] | null>(null);
	useEffect(() => {
		if (!active || local || !venue || isRepositoryVenue(venue)) {
			setRemoteTags(null);
			return;
		}
		let cancelled = false;
		void fetchVenueRanks(venue).then((tags) => {
			if (!cancelled) setRemoteTags(tags);
		});
		return () => {
			cancelled = true;
		};
	}, [active, local, venue]);

	const remoteMetrics = useMemo(
		() =>
			remoteTags
				? venueInfo({ publication: venue, tags: remoteTags }, ranks).metrics
				: [],
		[remoteTags, venue, ranks],
	);
	const metrics = local ? localMetrics : remoteMetrics;

	const [citedBy, setCitedBy] = useState<CitedByPaper[] | null>(null);
	const [loading, setLoading] = useState(false);
	const [checkEntry, setCheckEntry] = useState<CitationCheckEntry | null>(null);
	const [contradictedClaims, setContradictedClaims] = useState(0);
	// The verdict chip shows even on a collapsed row: fetch the paper's check
	// sidecar (session-cached) as soon as the row mounts.
	useEffect(() => {
		setCheckEntry(null);
		setContradictedClaims(0);
		if (!vaultPath || !paperPath) return;
		let cancelled = false;
		void fetchCitationCheckSidecar(vaultPath, paperPath).then((sidecar) => {
			if (cancelled) return;
			setCheckEntry(
				sidecar?.entries?.find((e) => e.citationId === citation.id) ?? null,
			);
			setContradictedClaims(
				(sidecar?.claims ?? []).filter(
					(c) => c.citationId === citation.id && c.verdict === "contradicted",
				).length,
			);
		});
		return () => {
			cancelled = true;
		};
	}, [vaultPath, paperPath, citation.id]);
	const identity = useMemo(
		() => ({
			doi: citation.metadata.doi?.trim() || local?.doi || undefined,
			arxivId:
				citation.metadata.arxivId?.trim() || local?.arxiv_id || undefined,
			title: citation.metadata.title?.trim() || local?.title || undefined,
		}),
		[citation, local],
	);
	const identityKey = JSON.stringify(identity);
	useEffect(() => {
		const identity = JSON.parse(identityKey) as {
			doi?: string;
			arxivId?: string;
			title?: string;
		};
		if (
			!active ||
			!vaultPath ||
			(!identity.doi && !identity.arxivId && !identity.title)
		) {
			setCitedBy(null);
			setLoading(false);
			return;
		}
		let cancelled = false;
		setLoading(true);
		void fetchCitationCitedBy(vaultPath, paperPath ?? "", citation, local).then(
			(papers) => {
				if (cancelled) return;
				setCitedBy(papers);
				setLoading(false);
			},
		);
		return () => {
			cancelled = true;
		};
	}, [active, vaultPath, paperPath, citation, local, identityKey]);

	return { metrics, citedBy, loading, checkEntry, contradictedClaims };
}

/**
 * Citation-check verdict pill for the hover card's header row: crisp tinted
 * badge for minor drift, major/not-found, unconfirmed or lookup error, plus an
 * optional alert pill when tier-2 found contradicted claims citing this paper.
 */
export function CitationCheckChip({
	entry,
	contradictedClaims = 0,
}: {
	entry: CitationCheckEntry | null;
	contradictedClaims?: number;
}) {
	const { t } = useTranslation("viewer");
	const issueTitle = (entry?.issues ?? [])
		.map((issue) => issue.message)
		.join("\n");

	let refBadge: React.ReactNode = null;
	if (entry?.status === "verified") {
		refBadge = (
			<span
				className="inline-flex items-center text-success-ink"
				title={t("references.checkFlag.verified")}
			>
				<CircleCheck className="size-3.5" aria-hidden />
			</span>
		);
	} else if (entry?.status === "minor") {
		refBadge = (
			<span
				className="inline-flex items-center gap-1 rounded-full border border-warning-border bg-warning-surface px-1.5 py-0.5 text-micro leading-none font-medium text-warning-ink"
				title={issueTitle}
			>
				<TriangleAlert className="size-3" aria-hidden />
				{t("references.checkFlag.minor")}
			</span>
		);
	} else if (entry?.status === "major") {
		refBadge = (
			<span
				className="inline-flex items-center gap-1 rounded-full border border-destructive-border bg-destructive-surface px-1.5 py-0.5 text-micro leading-none font-medium text-destructive-ink"
				title={issueTitle}
			>
				<OctagonAlert className="size-3" aria-hidden />
				{t("references.checkFlag.major")}
			</span>
		);
	} else if (entry?.status === "error") {
		const isUnconfirmed =
			(entry.issues ?? []).length > 0 &&
			(entry.issues ?? []).every((issue) => issue.field === "unconfirmed");
		refBadge = (
			<span
				className="inline-flex items-center gap-1 rounded-full bg-muted px-1.5 py-0.5 text-micro leading-none font-medium text-muted-foreground"
				title={issueTitle}
			>
				<CircleAlert className="size-3 text-warning-ink" aria-hidden />
				{isUnconfirmed
					? t("references.checkFlag.unconfirmed")
					: t("references.checkFlag.error")}
			</span>
		);
	}

	const webKind =
		entry?.refKind === "blog" ||
		entry?.refKind === "code" ||
		entry?.refKind === "dataset" ||
		entry?.refKind === "docs" ||
		entry?.refKind === "webpage"
			? entry.refKind
			: null;
	const kindBadge = webKind ? (
		<span className="inline-flex items-center rounded-full border border-sky-500/25 bg-sky-500/10 px-1.5 py-0.5 text-[10px] leading-none font-medium text-sky-700 dark:text-sky-400">
			{t(`references.refKind.${webKind}`)}
		</span>
	) : null;

	const claimBadge =
		contradictedClaims > 0 ? (
			<span className="inline-flex items-center gap-1 rounded-full bg-destructive/12 px-1.5 py-0.5 text-[10.5px] leading-none font-medium text-destructive">
				<CircleX className="size-3" aria-hidden />
				{t("references.claimsContradictedBadge", {
					count: contradictedClaims,
				})}
			</span>
		) : null;

	if (!refBadge && !kindBadge && !claimBadge) return null;
	return (
		<>
			{refBadge}
			{kindBadge}
			{claimBadge}
		</>
	);
}

/**
 * Compact presentation of the extras: metric chips plus a cited-by line
 * whose paper titles jump to the library papers. Rendered only when there
 * is something to show.
 */
export function CitationExtras({
	metrics,
	citedBy,
	onOpenPaper,
}: {
	metrics: string[];
	citedBy: CitedByPaper[] | null;
	onOpenPaper: (path: string) => void;
}) {
	const { t } = useTranslation("viewer");
	const showCitedBy = Boolean(citedBy && citedBy.length > 0);
	if (!metrics.length && !showCitedBy) {
		return null;
	}
	return (
		<div className="flex flex-wrap items-center gap-1">
			{metrics.map((metric) => (
				<span
					key={metric}
					className="rounded bg-muted px-1.5 py-px font-medium text-[11px] leading-4 text-muted-foreground"
				>
					{metric}
				</span>
			))}
			{showCitedBy && citedBy ? (
				<span className="flex min-w-0 flex-wrap items-center gap-1 text-caption text-muted-foreground">
					<Library className="size-3 shrink-0" aria-hidden />
					<span className="shrink-0">
						{t("references.citedByCount", { count: citedBy.length })}
					</span>
					{citedBy.slice(0, 2).map((paper) => (
						<button
							key={paper.path}
							type="button"
							className="max-w-32 truncate text-primary hover:underline"
							title={paper.title}
							onClick={(event) => {
								event.stopPropagation();
								onOpenPaper(paper.path);
							}}
						>
							{paper.title}
						</button>
					))}
					{citedBy.length > 2 ? (
						<span className="shrink-0">+{citedBy.length - 2}</span>
					) : null}
				</span>
			) : null}
		</div>
	);
}
