/**
 * Paper reference (citation) sidecar helpers.
 * Host parses references (online S2/Crossref → local bib/bbl fallback) into
 * the rebuildable `{paper}/source/agentero-cite.json`.
 */
import { commands } from "@/generated/bindings";
import { callCommand } from "@/lib/platform/ipc";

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

/** Detected reference category from tier-1 checking. */
export type ReferenceKind =
	| "paper"
	| "preprint"
	| "tech-report"
	| "blog"
	| "code"
	| "dataset"
	| "docs"
	| "webpage";

/** Citation-check verdict for one reference (`#1366`, tier 1). */
export type CitationCheckEntry = {
	citationId: string;
	status: "verified" | "minor" | "major" | "error";
	/** Detected reference type (blog, code, dataset, docs, webpage, preprint, tech-report, paper). */
	refKind?: ReferenceKind | string;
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
		pdfUrl?: string;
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
	/** One concise sentence explaining why the evidence settles or cannot settle the claim. */
	rationale?: string;
	/** Verbatim passage from the cited paper that settles the verdict. */
	evidence?: string;
	/** library | open-access-pdf | attached. */
	evidenceSource?: string;
	/** Vault-relative path of the attached full text, when there is one. */
	evidencePath?: string;
};

export type CitationClaimSummary = {
	total: number;
	supported: number;
	contradicted: number;
	inconclusive: number;
	noText: number;
	paywalled?: number;
	failed: number;
};

/** Read the persisted citation-check sidecar; `null` when not run yet. */
export async function citationCheckList(
	vaultPath: string,
	path: string,
): Promise<CitationCheckSidecar | null> {
	const sidecar = (await callCommand(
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
	await callCommand(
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
	await callCommand(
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
	await callCommand(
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

/** Read the existing reference sidecar; `null` when not parsed yet. */
export async function paperRefsList(
	vaultPath: string,
	path: string,
): Promise<CiteSidecar | null> {
	// Wire sidecars carry serde `null` on absent optionals; domain readers
	// treat them as absent, so fold once at the boundary.
	const sidecar = (await callCommand(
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
	return (await callCommand(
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
		void callCommand(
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
	return (await callCommand(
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

/**
 * Identifier usable by magic-wand import for an unmatched citation.
 * Falls back to the tier-1 matched record when the raw bibliography entry
 * carried no DOI or arXiv id of its own.
 */
export function citationImportIdentifier(
	citation: Citation,
	matched?: CitationCheckEntry["matched"],
): string | null {
	const arxivId = citation.metadata.arxivId?.trim() || matched?.arxivId?.trim();
	if (arxivId) return `arXiv:${arxivId}`;
	const doi = citation.metadata.doi?.trim() || matched?.doi?.trim();
	if (doi) return doi;
	return null;
}

/**
 * Best external link for a citation: url → DOI resolver → arXiv abs page,
 * falling back to the tier-1 matched record when the raw entry had none.
 */
export function citationExternalUrl(
	citation: Citation,
	matched?: CitationCheckEntry["matched"],
): string | null {
	const { url, doi, arxivId } = citation.metadata;
	if (url?.trim()) return url.trim();
	const effectiveDoi = doi?.trim() || matched?.doi?.trim();
	if (effectiveDoi) return `https://doi.org/${effectiveDoi}`;
	const effectiveArxiv = arxivId?.trim() || matched?.arxivId?.trim();
	if (effectiveArxiv) return `https://arxiv.org/abs/${effectiveArxiv}`;
	if (matched?.pdfUrl?.trim()) return matched.pdfUrl.trim();
	return null;
}

type MatchedRecord = NonNullable<CitationCheckEntry["matched"]>;

/** Best external URL for a tier-1 matched record itself. */
export function matchedRecordUrl(record: MatchedRecord): string | null {
	if (record.doi?.trim()) return `https://doi.org/${record.doi.trim()}`;
	if (record.arxivId?.trim())
		return `https://arxiv.org/abs/${record.arxivId.trim()}`;
	if (record.pdfUrl?.trim()) return record.pdfUrl.trim();
	return null;
}

function firstAuthorSurname(author: string | undefined): string | null {
	const trimmed = author?.trim();
	if (!trimmed) return null;
	const commaIdx = trimmed.indexOf(",");
	const head = commaIdx >= 0 ? trimmed.slice(0, commaIdx) : trimmed;
	return head.trim().split(/\s+/).pop()?.toLowerCase() ?? null;
}

function bibtexKey(
	record: MatchedRecord,
	preferredKey?: string | null,
): string {
	const cleanedPreferred = preferredKey?.trim().replace(/[\s,{}%\\]/g, "");
	if (cleanedPreferred) return cleanedPreferred;
	const surname = firstAuthorSurname(record.authors?.[0]) ?? "reference";
	const year = record.year != null ? String(record.year) : "";
	const ascii = `${surname}${year}`.replace(/[^a-z0-9]/g, "");
	return ascii || "reference";
}

function looksLikeConferenceVenue(venue: string | undefined): boolean {
	if (!venue) return false;
	return /\b(proceedings|proc\.?|conference|symposium|workshop|neurips|nips|icml|iclr|cvpr|iccv|eccv|wacv|bmvc|acl|emnlp|naacl|eacl|coling|aaai|ijcai|kdd|sigir|wsdm|www|icassp|interspeech|chi|icra|iros|corl|osdi|sosp|nsdi|ccs|icse|sigmod|vldb|miccai|aistats|uai|colt)\b/i.test(
		venue,
	);
}

/**
 * BibTeX entry for the record a reference matched, so a drifted bibliography
 * entry can be replaced with the authoritative one without breaking existing
 * `\cite{key}` keys when `preferredKey` is supplied.
 */
export function matchedRecordBibtex(
	record: MatchedRecord,
	preferredKey?: string | null,
): string {
	const isConference = looksLikeConferenceVenue(record.venue);
	const entryType = isConference ? "inproceedings" : "article";
	const venueField = isConference ? "booktitle" : "journal";
	const fields: [string, string | undefined][] = [
		["title", record.title],
		[
			"author",
			record.authors?.length ? record.authors.join(" and ") : undefined,
		],
		["year", record.year != null ? String(record.year) : undefined],
		[venueField, record.venue],
		["doi", record.doi],
		["eprint", record.arxivId],
		[
			"url",
			record.doi
				? `https://doi.org/${record.doi}`
				: record.arxivId
					? `https://arxiv.org/abs/${record.arxivId}`
					: undefined,
		],
	];
	const body = fields
		.filter(([, value]) => value?.trim())
		.map(([name, value]) => `  ${name} = {${(value ?? "").trim()}}`)
		.join(",\n");
	return `@${entryType}{${bibtexKey(record, preferredKey)},\n${body}\n}`;
}

/** True when a tier-1 error entry is a retryable lookup failure (not an unconfirmed different-author match). */
export function isRetryableCheckEntry(entry: CitationCheckEntry): boolean {
	if (entry.status !== "error") return false;
	return !(entry.issues ?? []).every((issue) => issue.field === "unconfirmed");
}

/**
 * Render a clean Markdown citation-audit report suitable for peer review,
 * research notes, or manuscript revision checklists.
 */
export function formatCitationAuditMarkdown(
	citations: Citation[],
	check: CitationCheckSidecar,
): string {
	const byId = new Map(
		citations.map((c, idx) => [c.id, { c, ordinal: idx + 1 }]),
	);
	const lines: string[] = ["# Citation Audit Report", ""];

	const { summary } = check;
	if (summary.total > 0) {
		lines.push(
			`- **References checked**: ${summary.total} (${summary.verified} verified, ${summary.minor} minor drift, ${summary.major} major/not found, ${summary.failed} unsettled)`,
		);
	}
	const claims = check.claims ?? [];
	if (claims.length > 0) {
		const counts = new Map<string, number>();
		for (const claim of claims) {
			counts.set(claim.verdict, (counts.get(claim.verdict) ?? 0) + 1);
		}
		const parts = [
			`${counts.get("supported") ?? 0} supported`,
			`${counts.get("contradicted") ?? 0} contradicted`,
			`${counts.get("inconclusive") ?? 0} inconclusive`,
			`${counts.get("paywalled") ?? 0} paywalled`,
			`${counts.get("no-text") ?? 0} no full text`,
		];
		lines.push(`- **Claims verified**: ${claims.length} (${parts.join(", ")})`);
	}

	const flaggedRefs = (check.entries ?? []).filter(
		(e) => e.status === "major" || e.status === "minor" || e.status === "error",
	);
	if (flaggedRefs.length > 0) {
		lines.push("", "## Reference Findings", "");
		const rank: Record<string, number> = { major: 0, minor: 1, error: 2 };
		flaggedRefs.sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9));
		for (const entry of flaggedRefs) {
			const hit = byId.get(entry.citationId);
			const label =
				hit?.c.display ?? (hit ? `[${hit.ordinal}]` : entry.citationId);
			const title =
				hit?.c.metadata.title ??
				hit?.c.raw ??
				hit?.c.rawKey ??
				entry.citationId;
			const tag = entry.status.toUpperCase();
			const kindSuffix =
				entry.refKind && entry.refKind !== "paper" ? ` (${entry.refKind})` : "";
			lines.push(`- **[${tag}] ${label}${kindSuffix}** ${title}`);
			for (const issue of entry.issues ?? []) {
				lines.push(`  - \`${issue.field}\`: ${issue.message}`);
			}
			if (entry.matched) {
				const meta = [
					entry.matched.year ? String(entry.matched.year) : null,
					entry.matched.venue ?? null,
					entry.matched.doi ? `doi:${entry.matched.doi}` : null,
				]
					.filter(Boolean)
					.join(" · ");
				lines.push(
					`  - Matched (${entry.matched.source}): *${entry.matched.title}*${meta ? ` (${meta})` : ""}`,
				);
			}
		}
	}

	const flaggedClaims = claims.filter(
		(c) =>
			c.verdict === "contradicted" ||
			c.verdict === "inconclusive" ||
			c.verdict === "paywalled" ||
			c.verdict === "no-text",
	);
	if (flaggedClaims.length > 0) {
		lines.push("", "## Claims Needing Review", "");
		const rank: Record<string, number> = {
			contradicted: 0,
			inconclusive: 1,
			paywalled: 2,
			"no-text": 3,
		};
		flaggedClaims.sort(
			(a, b) => (rank[a.verdict] ?? 9) - (rank[b.verdict] ?? 9),
		);
		for (const claim of flaggedClaims) {
			const hit = byId.get(claim.citationId);
			const refTitle = hit?.c.metadata.title ?? claim.citationId;
			lines.push(
				`- **[${claim.verdict.toUpperCase()}]** ${claim.sentence} *(cites: ${refTitle})*`,
			);
			if (claim.rationale) {
				lines.push(`  - Rationale: ${claim.rationale}`);
			}
			if (claim.evidence) {
				lines.push(`  - Evidence: "${claim.evidence}"`);
			}
		}
	}

	return lines.join("\n");
}
