/**
 * Paper reference (citation) sidecar helpers.
 * Host parses references (online S2/Crossref → local bib/bbl fallback) into
 * the rebuildable `{paper}/source/agentero-cite.json`.
 */
import { commands } from "@/lib/core/bindings";
import { callApi, callApiResult } from "@/lib/core/ipc";

export type CitationMeta = {
	title?: string;
	authors?: string[];
	year?: number;
	venue?: string;
	doi?: string;
	arxivId?: string;
	url?: string;
};

export type CitationLocalMatch = {
	/** Vault-relative path of the matched library paper. */
	paperPath: string;
	matchBy: "doi" | "arxiv" | "title";
};

export type Citation = {
	id: string;
	rawKey?: string;
	/** In-text marker like `[12]` when bibliography order is known. */
	display?: string;
	/** Raw bibliography entry text (always present for bbl/tex sources). */
	raw?: string;
	metadata: CitationMeta;
	localMatch?: CitationLocalMatch;
	/** e.g. `bbl`, `bib`, `s2`, `bbl+s2`. */
	source: string;
	status: "resolved" | "unresolved";
};

export type CiteSidecar = {
	schemaVersion: number;
	source: { mode: string; generatedAt: string; fingerprint: string };
	citations: Citation[];
	messages: string[];
};

/** Citation-check verdict for one reference (`#1366`, tier 1). */
export type CitationCheckEntry = {
	citationId: string;
	status: "verified" | "minor" | "major" | "error";
	/** Omitted on the wire when empty. */
	issues?: { field: string; message: string }[];
	/** Omitted on the wire when `None`. */
	matched?: {
		title: string;
		authors?: string[];
		year?: number;
		venue?: string;
		doi?: string;
		arxivId?: string;
		source: string;
	} | null;
};

export type CitationCheckSidecar = {
	schemaVersion: number;
	generatedAt: string;
	summary: {
		total: number;
		verified: number;
		minor: number;
		major: number;
		failed: number;
	};
	/** Omitted on the wire when empty. */
	entries?: CitationCheckEntry[];
	/** Tier-2 claim verdicts (omitted until the claim check runs). */
	claims?: CitationClaimEntry[];
	claimSummary?: CitationClaimSummary;
};

/** Tier-2 verdict for one in-text claim's attribution to a reference. */
export type CitationClaimEntry = {
	claimId: string;
	sentence: string;
	citationId: string;
	/** supported | contradicted | inconclusive | no-text | paywalled | error. */
	verdict:
		| "supported"
		| "contradicted"
		| "inconclusive"
		| "no-text"
		| "paywalled"
		| "error";
	/** Verbatim passage from the cited paper that settles the verdict. */
	evidence?: string;
	/** library | open-access-pdf. */
	evidenceSource?: string;
};

export type CitationClaimSummary = {
	total: number;
	supported: number;
	contradicted: number;
	inconclusive: number;
	noText: number;
	failed: number;
};

/** Read the persisted citation-check sidecar; `null` when not run yet. */
export async function citationCheckList(
	vaultPath: string,
	path: string,
): Promise<CitationCheckSidecar | null> {
	const sidecar = (await callApi(
		() => commands.paperCitationCheckList({ vaultPath, path }),
		{ fallback: "paper_citation_check_list failed" },
	)) as CitationCheckSidecar | null;
	return sidecar ?? null;
}

/**
 * Enqueue the background citation existence check. The sidecar reloads via
 * `useCitationCheckSidecar` when the job settles.
 */
export async function enqueueCitationCheck(
	vaultPath: string,
	path: string,
	force = false,
): Promise<void> {
	await callApiResult(
		() => commands.jobCitationCheckEnqueue({ vaultPath, path, force }),
		{ fallback: "citation check enqueue failed" },
	);
}

/**
 * Enqueue the tier-2 claim entailment check: every in-text claim is
 * verified against the cited paper's full text through the decision
 * provider. Verdicts merge into the same sidecar's `claims` section.
 */
export async function enqueueClaimCheck(
	vaultPath: string,
	path: string,
	force = false,
): Promise<void> {
	await callApiResult(
		() => commands.jobClaimCheckEnqueue({ vaultPath, path, force }),
		{ fallback: "claim check enqueue failed" },
	);
}

/**
 * Store a full text the user supplies for one cited reference, so the claim
 * check can read it when the open-access copy is behind a login wall.
 */
export async function attachClaimEvidence(
	vaultPath: string,
	path: string,
	citationId: string,
	sourcePath: string,
): Promise<void> {
	await callApi(
		() =>
			commands.paperClaimEvidenceAttach({
				vaultPath,
				path,
				citationId,
				sourcePath,
			}),
		{ fallback: "attach claim evidence failed" },
	);
}

/**
 * A short, marker-free fragment of a claim sentence that the PDF find bar can
 * match: a whole sentence rarely survives the text layer's line breaks and
 * hyphenation, and cite markers are rendered, not part of the page text.
 */
export function claimFindQuery(sentence: string): string | null {
	const text = sentence
		.replace(/\[[^\]]*\]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!text) return null;
	let query = "";
	for (const word of text.split(" ")) {
		const next = query ? `${query} ${word}` : word;
		if (next.length > 60) break;
		query = next;
		if (query.split(" ").length >= 8) break;
	}
	// A removed marker leaves " ." behind, which never occurs on the page.
	const cleaned = query
		.replace(/\s+([.,;:!?])/g, "$1")
		.replace(/^[\s.,;:!?]+|[\s.,;:!?]+$/g, "");
	return cleaned.length >= 8 ? cleaned : null;
}

/** Read the existing reference sidecar; `null` when not parsed yet. */
export async function paperRefsList(
	vaultPath: string,
	path: string,
): Promise<CiteSidecar | null> {
	// Wire sidecars carry serde `null` on absent optionals; domain readers
	// treat them as absent, so fold once at the boundary.
	const sidecar = (await callApi(
		() => commands.paperRefsList({ vaultPath, path }),
		{ fallback: "paper_refs_list failed" },
	)) as CiteSidecar | null;
	return sidecar ?? null;
}

/** Parse (or force-refresh) references for one paper and persist the sidecar. */
export async function paperRefsParse(
	vaultPath: string,
	path: string,
	force = false,
): Promise<CiteSidecar> {
	return (await callApiResult(
		() => commands.paperRefsParse({ vaultPath, path, force }),
		{ fallback: "paper_refs_parse failed" },
	)) as CiteSidecar;
}

/**
 * Load the reference sidecar for a paper (read-only). When it does not yet
 * exist, enqueue a JobCenter `ParseRefs` job to backfill it; the caller
 * reloads on `job:changed`. Replaces the old blocking list→parse fallback
 * (`loadPaperRefsAuto`), whose dedup is now the JobCenter's fingerprint key.
 */
export async function loadPaperRefsReadOnly(
	vaultPath: string,
	path: string,
): Promise<CiteSidecar | null> {
	const sidecar = await paperRefsList(vaultPath, path).catch(() => null);
	if (!sidecar) {
		void callApiResult(
			() => commands.jobParseRefsEnqueue({ vaultPath, path, force: false }),
			{ fallback: "refs parse enqueue failed" },
		).catch(() => undefined);
	}
	return sidecar;
}

/** A new paper that cites the library but is not imported yet. */
export type CitingCandidate = {
	s2Id: string;
	title: string;
	date: string;
	arxivId?: string;
	doi?: string;
	/** Ready for `lookupSubmit`: `arXiv:{id}` or a bare DOI. */
	identifier: string;
	/** Vault-relative paths of my papers this candidate cites. */
	citedByMine: string[];
	/** IDF-weighted overlap; the primary ranking signal. */
	weight: number;
	similarity?: number;
	citationCount: number;
	oaPdfUrl?: string;
};

export type CitingScanResult = {
	generatedAt: string;
	sinceDate: string;
	libraryTotal: number;
	seedsTotal: number;
	seedsFetched: number;
	skippedMegaCited: number;
	skippedUncited: number;
	skippedUnknown: number;
	rawCiting: number;
	afterFilters: number;
	gatePassed: number;
	similarityThreshold?: number;
	candidates: CitingCandidate[];
	cancelled: boolean;
	messages: string[];
};

/**
 * Reverse citations — who cites *my* library. The opposite direction from the
 * rest of this module, and online-only: local TeX/`.bbl` cannot know it.
 *
 * `taskId` is the JobCenter job id; Host routes `job:progress` events to it
 * and polls it for cancellation.
 */
export async function libraryCitingScan(
	vaultPath: string,
	opts: {
		taskId?: string;
		sinceDays?: number;
		budget?: number;
		force?: boolean;
	} = {},
): Promise<CitingScanResult> {
	return (await callApiResult(
		() =>
			commands.libraryCitingScan({
				vaultPath,
				taskId: opts.taskId ?? null,
				sinceDays: opts.sinceDays ?? null,
				budget: opts.budget ?? null,
				force: opts.force ?? false,
			}),
		{ fallback: "library_citing_scan failed" },
	)) as CitingScanResult;
}

/** Identifier usable by magic-wand import for an unmatched citation. */
export function citationImportIdentifier(citation: Citation): string | null {
	const { arxivId, doi } = citation.metadata;
	if (arxivId?.trim()) return `arXiv:${arxivId.trim()}`;
	if (doi?.trim()) return doi.trim();
	return null;
}

/** Best external link for a citation: url → DOI resolver → arXiv abs page. */
export function citationExternalUrl(citation: Citation): string | null {
	const { url, doi, arxivId } = citation.metadata;
	if (url?.trim()) return url.trim();
	if (doi?.trim()) return `https://doi.org/${doi.trim()}`;
	if (arxivId?.trim()) return `https://arxiv.org/abs/${arxivId.trim()}`;
	return null;
}

type MatchedRecord = NonNullable<CitationCheckEntry["matched"]>;

function bibtexKey(record: MatchedRecord): string {
	const surname =
		record.authors?.[0]?.trim().split(/\s+/).pop()?.toLowerCase() ??
		"reference";
	const year = record.year != null ? String(record.year) : "";
	const ascii = `${surname}${year}`.replace(/[^a-z0-9]/g, "");
	return ascii || "reference";
}

/**
 * BibTeX entry for the record a reference matched, so a drifted bibliography
 * entry can be replaced with the authoritative one.
 */
export function matchedRecordBibtex(record: MatchedRecord): string {
	const fields: [string, string | undefined][] = [
		["title", record.title],
		[
			"author",
			record.authors?.length ? record.authors.join(" and ") : undefined,
		],
		["year", record.year != null ? String(record.year) : undefined],
		["journal", record.venue],
		["doi", record.doi],
		["eprint", record.arxivId],
		["url", record.doi ? `https://doi.org/${record.doi}` : undefined],
	];
	const body = fields
		.filter(([, value]) => value?.trim())
		.map(([name, value]) => `  ${name} = {${(value ?? "").trim()}}`)
		.join(",\n");
	return `@article{${bibtexKey(record)},\n${body}\n}`;
}
