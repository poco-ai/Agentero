/**
 * Citation audit for the user's own writing workspace (LaTeX projects and
 * standalone `.bib` files).
 *
 * - Local hygiene: missing `\cite` keys, duplicate `.bib` keys, uncited entries
 * - Tier 1: verify every bibliography entry against OpenAlex / Crossref /
 *   arXiv / Semantic Scholar / web checks
 * - Tier 2: verify in-text manuscript claims against cited full texts
 *
 * Shared state is keyed by `(vaultPath, texPath)` so the panel, CodeMirror
 * lint squiggles, and the Problems popover stay in sync without cross-project
 * races or dropped post-job refreshes.
 */
import type { TFunction } from "i18next";
import { createStore } from "zustand/vanilla";
import { commands, type JobSnapshot } from "@/generated/bindings";
import { matchesVault, normalizePath, sameRelPaperPath } from "@/lib/core/path";
import { activeJobs } from "@/lib/jobs/job-store";
import { enqueueTask } from "@/lib/jobs/tasks";
import type { Citation } from "@/lib/paper/refs";
import { callCommand } from "@/lib/platform/ipc";

/** Detected reference category from Tier-1 checking. */
export type ReferenceKind =
	| "paper"
	| "preprint"
	| "tech-report"
	| "blog"
	| "code"
	| "dataset"
	| "docs"
	| "webpage";

export type MatchedRecord = {
	title: string;
	authors?: string[];
	year?: number;
	venue?: string;
	doi?: string;
	arxivId?: string;
	pdfUrl?: string;
	source: string;
};

/** Tier-1 verdict for one bibliography entry. */
export type CitationCheckEntry = {
	citationId: string;
	status: "verified" | "minor" | "major" | "error";
	refKind?: ReferenceKind | string;
	/** Omitted on the wire when empty. */
	issues?: { field: string; message: string }[];
	/** Omitted on the wire when `None`. */
	matched?: MatchedRecord | null;
	/** Fingerprint of the `.bib` metadata at verification time. */
	entryFingerprint?: string;
};

/** Tier-2 verdict for one in-text claim's attribution to a reference. */
export type CitationClaimEntry = {
	claimId: string;
	sentence: string;
	citationId: string;
	verdict:
		| "supported"
		| "contradicted"
		| "inconclusive"
		| "no-text"
		| "paywalled"
		| "error";
	/** One concise sentence explaining why the evidence settles or cannot settle the claim. */
	rationale?: string;
	/** Verbatim passage from the cited work that settles the verdict. */
	evidence?: string;
	/** library | open-access-pdf | attached. */
	evidenceSource?: string;
	/** Vault-relative path of the attached full text, when there is one. */
	evidencePath?: string;
	/** Vault-relative `.tex` file where the claim was written, and its cite line. */
	path?: string;
	line?: number;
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

/** Local bibliography hygiene finding (no network, no model call). */
export type StructureFinding = {
	kind: "missing-key" | "duplicate-key" | "unused-entry" | string;
	severity: "error" | "warning" | "info" | string;
	key: string;
	message: string;
	/** Vault-relative file the finding points at. */
	path: string;
	line: number;
};

/** Where one bibliography entry lives, for jump-to-source and `.bib` patching. */
export type BibEntrySite = {
	key: string;
	/** Vault-relative `.bib` file. */
	path: string;
	line: number;
};

export type WritingAudit = {
	texPath: string;
	projectPath: string;
	standaloneBib: boolean;
	citations: Citation[];
	sidecar?: CitationCheckSidecar | null;
	structure: StructureFinding[];
	entrySites: BibEntrySite[];
};

/** Read the project's bibliography, persisted verdicts, and hygiene findings. */
export async function readWritingAudit(
	vaultPath: string,
	texPath: string,
): Promise<WritingAudit> {
	return (await callCommand(
		() => commands.writingCitationAuditList({ vaultPath, texPath }),
		{ fallback: "writing_citation_audit_list failed" },
	)) as WritingAudit;
}

/** Enqueue Tier 1: verify every bibliography entry against scholarly APIs. */
export async function enqueueCitationCheck(
	vaultPath: string,
	texPath: string,
	force = false,
): Promise<void> {
	await enqueueTask({ kind: "citationCheck", vaultPath, texPath, force });
}

/** Enqueue Tier 2: verify every cited manuscript claim against cited full texts. */
export async function enqueueClaimCheck(
	vaultPath: string,
	texPath: string,
	force = false,
): Promise<void> {
	await enqueueTask({ kind: "claimCheck", vaultPath, texPath, force });
}

/**
 * Patch one bibliography entry in its `.bib` file, keeping its citation key,
 * existing extra fields, and line endings, and invalidating its stale verdict.
 */
export async function applyCitationCorrection(
	vaultPath: string,
	texPath: string,
	citationId: string,
	content: string,
): Promise<void> {
	await callCommand(
		() =>
			commands.writingCitationApply({
				vaultPath,
				texPath,
				citationId,
				content,
			}),
		{ fallback: "writing_citation_apply failed" },
	);
}

/**
 * Store a full text the user supplies for one cited reference under vault-level
 * audit storage so Tier-2 claim checking can read it.
 */
export async function attachClaimEvidence(
	vaultPath: string,
	texPath: string,
	citationId: string,
	sourcePath: string,
): Promise<string> {
	return callCommand(
		() =>
			commands.writingClaimEvidenceAttach({
				vaultPath,
				texPath,
				citationId,
				sourcePath,
			}),
		{ fallback: "writing_claim_evidence_attach failed" },
	);
}

/**
 * Identifier usable by library import for an unmatched bibliography entry.
 * Falls back to the Tier-1 matched record when the `.bib` entry lacked one.
 */
export function citationImportIdentifier(
	citation: Citation,
	matched?: MatchedRecord | null,
): string | null {
	const arxivId = citation.metadata.arxivId?.trim() || matched?.arxivId?.trim();
	if (arxivId) return `arXiv:${arxivId}`;
	const doi = citation.metadata.doi?.trim() || matched?.doi?.trim();
	if (doi) return doi;
	return null;
}

/**
 * Best external link for a bibliography entry: url -> DOI -> arXiv -> OA PDF.
 */
export function citationExternalUrl(
	citation: Citation,
	matched?: MatchedRecord | null,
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

/** Best external URL for a Tier-1 matched record itself. */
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
 * Escape BibTeX-special characters in prose fields (`title`, `author`, venue)
 * so writing back a matched record with `%`, `&`, `#`, `_`, `\`, or unbalanced
 * braces never corrupts the `.bib` file.
 */
function escapeBibtexText(value: string): string {
	return value
		.trim()
		.replace(/[\r\n]+/g, " ")
		.replace(/[\\%&#_{}]/g, (char) =>
			char === "\\" ? "\\textbackslash{}" : `\\${char}`,
		);
}

/** Sanitize verbatim identifier/URL fields without mangling URL `_` or `%`. */
function sanitizeBibtexVerbatim(value: string): string {
	return value
		.trim()
		.replace(/[\r\n]+/g, "")
		.replace(/[{}]/g, (char) => `\\${char}`);
}

/**
 * BibTeX entry for a Tier-1 matched record, keeping `preferredKey` so
 * existing `\cite{key}` references stay valid when written back or copied.
 */
export function matchedRecordBibtex(
	record: MatchedRecord,
	preferredKey?: string | null,
): string {
	const isConference = looksLikeConferenceVenue(record.venue);
	const entryType = isConference ? "inproceedings" : "article";
	const venueField = isConference ? "booktitle" : "journal";
	const fields: Array<{
		name: string;
		value: string | undefined;
		verbatim?: boolean;
	}> = [
		{ name: "title", value: record.title },
		{
			name: "author",
			value: record.authors?.length ? record.authors.join(" and ") : undefined,
		},
		{
			name: "year",
			value: record.year != null ? String(record.year) : undefined,
			verbatim: true,
		},
		{ name: venueField, value: record.venue },
		{ name: "doi", value: record.doi, verbatim: true },
		{ name: "eprint", value: record.arxivId, verbatim: true },
		{
			name: "url",
			value: record.doi
				? `https://doi.org/${record.doi}`
				: record.arxivId
					? `https://arxiv.org/abs/${record.arxivId}`
					: undefined,
			verbatim: true,
		},
	];
	const body = fields
		.filter(({ value }) => value?.trim())
		.map(({ name, value, verbatim }) => {
			const encoded = verbatim
				? sanitizeBibtexVerbatim(value ?? "")
				: escapeBibtexText(value ?? "");
			return `  ${name} = {${encoded}}`;
		})
		.join(",\n");
	return `@${entryType}{${bibtexKey(record, preferredKey)},\n${body}\n}`;
}

/** True when a Tier-1 error entry is an unconfirmed different-author match. */
export function isUnconfirmedEntry(entry: CitationCheckEntry): boolean {
	if (entry.status !== "error") return false;
	const issues = entry.issues ?? [];
	return (
		issues.length > 0 && issues.every((issue) => issue.field === "unconfirmed")
	);
}

/** True when a Tier-1 error entry is a retryable lookup failure (not unconfirmed). */
export function isRetryableCheckEntry(entry: CitationCheckEntry): boolean {
	return entry.status === "error" && !isUnconfirmedEntry(entry);
}

/**
 * Count actionable issues for the toolbar alert badge:
 * - Local hygiene errors/warnings (`missing-key`, `duplicate-key`; excludes benign `unused-entry`)
 * - Tier-1 `major` + `minor` findings
 * - Tier-2 `contradicted` claims
 */
export function auditAlertCount(audit: WritingAudit | null): number {
	if (!audit) return 0;
	let count = 0;
	for (const finding of audit.structure) {
		if (finding.severity === "error" || finding.severity === "warning") {
			count += 1;
		}
	}
	if (audit.sidecar) {
		count += audit.sidecar.summary.major + audit.sidecar.summary.minor;
		for (const claim of audit.sidecar.claims ?? []) {
			if (claim.verdict === "contradicted") count += 1;
		}
	}
	return count;
}

/** Localized message for one local structure finding. */
export function structureFindingMessage(
	t: TFunction<"citationAudit">,
	finding: StructureFinding,
): string {
	switch (finding.kind) {
		case "missing-key":
			return t("lintMissingKey", { key: finding.key });
		case "duplicate-key":
			return t("structureDuplicateKey", { key: finding.key });
		case "unused-entry":
			return t("structureUnusedEntry", { key: finding.key });
		default:
			return finding.message;
	}
}

/**
 * Render a concise Markdown citation-audit report suitable for manuscript
 * revision checklists, co-author review, or research notes.
 */
export function formatCitationAuditMarkdown(audit: WritingAudit): string {
	const { citations, sidecar } = audit;
	const byId = new Map(
		citations.map((c, idx) => [c.id, { c, ordinal: idx + 1 }]),
	);
	const lines: string[] = ["# Citation Audit Report", ""];

	if (sidecar && sidecar.summary.total > 0) {
		const { summary } = sidecar;
		lines.push(
			`- **References checked**: ${summary.total} (${summary.verified} verified, ${summary.minor} minor drift, ${summary.major} major/not found, ${summary.failed} unsettled)`,
		);
	}
	const claims = sidecar?.claims ?? [];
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
	if (audit.structure.length > 0) {
		lines.push(`- **Key issues**: ${audit.structure.length}`);
	}

	const flaggedRefs = (sidecar?.entries ?? []).filter(
		(e) => e.status === "major" || e.status === "minor" || e.status === "error",
	);
	if (flaggedRefs.length > 0) {
		lines.push("", "## Reference Findings", "");
		const rank: Record<string, number> = { major: 0, minor: 1, error: 2 };
		flaggedRefs.sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9));
		for (const entry of flaggedRefs) {
			const hit = byId.get(entry.citationId);
			const label =
				hit?.c.rawKey ??
				hit?.c.display ??
				(hit ? `[${hit.ordinal}]` : entry.citationId);
			const title =
				hit?.c.metadata.title ??
				hit?.c.raw ??
				hit?.c.rawKey ??
				entry.citationId;
			const tag = isUnconfirmedEntry(entry)
				? "UNCONFIRMED"
				: entry.status.toUpperCase();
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
			const at = claim.path ? ` *(${claim.path}:${claim.line ?? 1})*` : "";
			lines.push(
				`- **[${claim.verdict.toUpperCase()}]** ${claim.sentence}${at} *(cites: ${refTitle})*`,
			);
			if (claim.rationale) {
				lines.push(`  - Rationale: ${claim.rationale}`);
			}
			if (claim.evidence) {
				lines.push(`  - Evidence: "${claim.evidence}"`);
			}
		}
	}

	if (audit.structure.length > 0) {
		lines.push("", "## Bibliography Hygiene", "");
		for (const finding of audit.structure) {
			lines.push(
				`- **[${finding.severity.toUpperCase()}] ${finding.key}** ${finding.message} *(${finding.path}:${finding.line})*`,
			);
		}
	}

	return lines.join("\n");
}

type CitationAuditState = {
	vaultPath: string | null;
	texPath: string | null;
	audit: WritingAudit | null;
	loading: boolean;
	/** Running Tier-1 job snapshot (progress, phase, id to cancel); null when idle. */
	checkJob: JobSnapshot | null;
	/** Running Tier-2 job snapshot; null when idle. */
	claimJob: JobSnapshot | null;
};

const EMPTY: CitationAuditState = {
	vaultPath: null,
	texPath: null,
	audit: null,
	loading: false,
	checkJob: null,
	claimJob: null,
};

/**
 * Active writing target's audit snapshot, shared by the audit panel,
 * CodeMirror lint squiggles, and the Problems popover.
 */
export const citationAuditStore = createStore<CitationAuditState>(() => EMPTY);

function stateKey(vaultPath: string | null, texPath: string | null): string {
	if (!vaultPath || !texPath) return "";
	return `${normalizePath(vaultPath).toLowerCase()}\0${normalizePath(texPath).toLowerCase()}`;
}

let inFlightKey: string | null = null;
let inFlightPromise: Promise<void> | null = null;
let pendingRefreshKey: string | null = null;

function syncRunningJobsForTarget(
	vaultPath: string,
	texPath: string,
): { checkJob: JobSnapshot | null; claimJob: JobSnapshot | null } {
	let checkJob: JobSnapshot | null = null;
	let claimJob: JobSnapshot | null = null;
	for (const job of activeJobs()) {
		if (job.state !== "queued" && job.state !== "running") continue;
		if (!matchesVault(vaultPath, job.vaultId, job.vaultPath)) continue;
		if (!sameRelPaperPath(job.paperPath, texPath)) continue;
		if (job.kind === "citationCheck") checkJob = job;
		else if (job.kind === "claimCheck") claimJob = job;
	}
	return { checkJob, claimJob };
}

/** Reset the shared audit store (used on vault close / unit tests). */
export function resetCitationAuditStore(): void {
	inFlightKey = null;
	inFlightPromise = null;
	pendingRefreshKey = null;
	citationAuditStore.setState(EMPTY);
}

/** Point the shared audit store at a writing target and read its snapshot. */
export function bindCitationAudit(
	vaultPath: string | null,
	texPath: string | null,
): void {
	const current = citationAuditStore.getState();
	if (
		stateKey(current.vaultPath, current.texPath) ===
		stateKey(vaultPath, texPath)
	) {
		return;
	}
	if (!vaultPath || !texPath) {
		resetCitationAuditStore();
		return;
	}
	const jobs = syncRunningJobsForTarget(vaultPath, texPath);
	citationAuditStore.setState({
		...EMPTY,
		...jobs,
		vaultPath,
		texPath,
		loading: true,
	});
	void refreshCitationAudit();
}

/**
 * Re-read the active target's audit snapshot.
 * - Different targets never block on an older target's in-flight request.
 * - Same-target callers during an in-flight read coalesce into one trailing
 *   refresh so a post-job sidecar write is never dropped.
 */
export function refreshCitationAudit(): Promise<void> {
	const { vaultPath, texPath } = citationAuditStore.getState();
	if (!vaultPath || !texPath) return Promise.resolve();
	const key = stateKey(vaultPath, texPath);
	if (inFlightPromise && inFlightKey === key) {
		pendingRefreshKey = key;
		return inFlightPromise;
	}
	inFlightKey = key;
	pendingRefreshKey = null;
	citationAuditStore.setState({ loading: true });

	const run = readWritingAudit(vaultPath, texPath)
		.then((audit) => {
			const now = citationAuditStore.getState();
			if (stateKey(now.vaultPath, now.texPath) !== key) return;
			citationAuditStore.setState({ audit });
		})
		.catch(() => {
			const now = citationAuditStore.getState();
			if (stateKey(now.vaultPath, now.texPath) !== key) return;
			citationAuditStore.setState({ audit: null });
		})
		.finally(() => {
			if (inFlightPromise === run) {
				inFlightPromise = null;
				inFlightKey = null;
			}
			const now = citationAuditStore.getState();
			const stillCurrent = stateKey(now.vaultPath, now.texPath) === key;
			if (pendingRefreshKey === key && stillCurrent) {
				pendingRefreshKey = null;
				void refreshCitationAudit();
				return;
			}
			if (stillCurrent) {
				citationAuditStore.setState({ loading: false });
			}
		});
	inFlightPromise = run;
	return run;
}

/**
 * Fold a JobCenter delivery into the shared audit store. Returns true when a
 * matching audit job settled so the caller refreshes the persisted sidecar.
 */
export function trackCitationAuditJob(job: JobSnapshot): boolean {
	const { vaultPath, texPath } = citationAuditStore.getState();
	if (!vaultPath || !texPath) return false;
	if (!matchesVault(vaultPath, job.vaultId, job.vaultPath)) return false;
	if (job.kind !== "citationCheck" && job.kind !== "claimCheck") return false;
	if (!sameRelPaperPath(job.paperPath, texPath)) return false;
	const busy = job.state === "queued" || job.state === "running";
	const patch =
		job.kind === "claimCheck"
			? { claimJob: busy ? job : null }
			: { checkJob: busy ? job : null };
	citationAuditStore.setState(patch);
	return !busy;
}
