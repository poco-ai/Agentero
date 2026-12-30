/**
 * Optional enrichment for citation cards (#1367): EasyScholar venue metrics
 * and "which of my papers also cite this reference". Shared by the PDF hover
 * card and the References panel. Everything is lazy (only while a card is
 * expanded), best-effort and cached per identifier for the session.
 */
import { Library } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { PaperTitle } from "@/components/paper/paper-title";
import { useSettings } from "@/hooks/use-app-stores";
import {
	type CitedByPaper,
	fetchCitationCitedBy,
	fetchVenueRanks,
} from "@/lib/paper/citation-extras";
import type { Citation } from "@/lib/paper/refs";
import type { PaperMetadata } from "@/lib/paper/types";
import { isRepositoryVenue, venueInfo } from "@/lib/paper/venue-info";

export type CitationExtrasData = {
	/** Formatted, settings-filtered EasyScholar metrics (`CCF-A`, `IF 25.6`…). */
	metrics: string[];
	/** Other vault papers citing this reference; `null` = none / not loaded. */
	citedBy: CitedByPaper[] | null;
	loading: boolean;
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

	return { metrics, citedBy, loading };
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
							<PaperTitle text={paper.title} title="" />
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
