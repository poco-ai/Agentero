/**
 * Lazy enrichment for citation hover cards and the references panel:
 * EasyScholar venue metrics and "which of my papers also cite this".
 *
 * Both lookups are cache-once per identifier for the session (in-flight
 * promises deduped), because a hover card can re-expand the same reference
 * many times and the results are stable enough for a session.
 */
import { commands } from "@/generated/bindings";
import type { Citation, CitationCheckSidecar } from "@/lib/paper/refs";
import { citationCheckList } from "@/lib/paper/refs";
import type { PaperMetadata } from "@/lib/paper/types";
import { callCommand } from "@/lib/platform/ipc";
import { isTauri } from "@/lib/platform/tauri";

export type CitedByPaper = { path: string; title: string };

/** Promise-level cache: `null` = looked up, nothing found (or failed). */
const venueRanksCache = new Map<string, Promise<string[] | null>>();
const citedByCache = new Map<string, Promise<CitedByPaper[] | null>>();
const checkSidecarCache = new Map<
	string,
	Promise<CitationCheckSidecar | null>
>();

/**
 * The paper's citation-check sidecar, cached for the session. Hover cards
 * share one fetch per paper; the References panel refreshes it by re-running
 * the check (its own hook reloads and the cache key includes nothing stale).
 */
export function fetchCitationCheckSidecar(
	vaultPath: string,
	paperPath: string,
): Promise<CitationCheckSidecar | null> {
	const key = `${vaultPath}\0${paperPath}`;
	const cached = checkSidecarCache.get(key);
	if (cached) return cached;
	const pending = citationCheckList(vaultPath, paperPath).catch(() => null);
	// The panel's check job writes a fresh sidecar: drop the cached promise
	// once the job settles by simply re-keying on demand below.
	checkSidecarCache.set(key, pending);
	return pending;
}

/** Invalidate the cached check sidecar (after a check job settles). */
export function invalidateCitationCheckCache(): void {
	checkSidecarCache.clear();
}

/** Invalidate all session citation-extras caches (after re-parsing references). */
export function invalidateCitationExtrasCache(): void {
	checkSidecarCache.clear();
	citedByCache.clear();
}

/**
 * EasyScholar metric tags (`#easyscholar:if=25.6`, …) for a venue name,
 * or `null` when unavailable (no key configured / no data / offline).
 * Never throws: the hover card treats metrics as optional garnish.
 */
export function fetchVenueRanks(venue: string): Promise<string[] | null> {
	const key = venue.trim().toLowerCase();
	if (!key || !isTauri()) return Promise.resolve(null);
	const cached = venueRanksCache.get(key);
	if (cached) return cached;
	const pending = callCommand(() => commands.paperVenueRanks({ venue }), {
		fallback: "venue ranks failed",
	})
		.then((result) => (result.tags.length > 0 ? result.tags : null))
		.catch(() => null);
	venueRanksCache.set(key, pending);
	return pending;
}

/** Cache key for the cited-by lookup: the strongest identifiers first. */
function citationIdentity(
	citation: Citation,
	local: PaperMetadata | null,
): {
	doi?: string;
	arxivId?: string;
	title?: string;
} {
	const doi = citation.metadata.doi || local?.doi || undefined;
	const arxivId = citation.metadata.arxivId || local?.arxiv_id || undefined;
	const title = citation.metadata.title || local?.title || undefined;
	return {
		doi: doi?.trim() || undefined,
		arxivId: arxivId?.trim() || undefined,
		title: title?.trim() || undefined,
	};
}

/**
 * Other papers in the vault whose reference list also cites this citation
 * (same DOI → arXiv → normalized-title rules as the "In library" check).
 * `excludePath` is the paper currently being read, so its own bibliography
 * does not count. `null` when the lookup failed or the reference has no
 * usable identifiers.
 */
export function fetchCitationCitedBy(
	vaultPath: string,
	excludePath: string,
	citation: Citation,
	local: PaperMetadata | null,
): Promise<CitedByPaper[] | null> {
	const identity = citationIdentity(citation, local);
	if (!identity.doi && !identity.arxivId && !identity.title) {
		return Promise.resolve(null);
	}
	const key = JSON.stringify([
		vaultPath,
		excludePath,
		identity.doi ?? null,
		identity.arxivId ?? null,
		identity.title ?? null,
	]);
	const cached = citedByCache.get(key);
	if (cached) return cached;
	const pending = callCommand(
		() =>
			commands.citationCitedBy({
				vaultPath,
				excludePath,
				doi: identity.doi ?? null,
				arxivId: identity.arxivId ?? null,
				title: identity.title ?? null,
			}),
		{ fallback: "citation cited-by failed" },
	)
		.then((papers) => (papers.length > 0 ? papers : null))
		.catch(() => null);
	citedByCache.set(key, pending);
	return pending;
}
