/**
 * Shared external-link targets for a paper.
 *
 * The Paper Info sidebar chips and the path-bar "Open links" menu must agree
 * on which services a paper exposes and which URL each one points at; this is
 * the single place that derives them from `PaperMetadata`.
 */

import { normalizeDoi } from "@/lib/bibtex";
import { arxivUrls, isArxivHostedUrl } from "@/lib/paper/arxiv";
import type { PaperMetadata } from "@/lib/paper/types";

/** `github.com/x/y` form is common when pasted; bare hosts need a scheme. */
export function repoHref(value: string): string {
	return /^https?:\/\//i.test(value) ? value : `https://${value}`;
}

export function openreviewHref(
	value: string | null | undefined,
): string | null {
	const trimmed = value?.trim();
	if (!trimmed) return null;
	try {
		const url = new URL(
			/^[a-z][a-z\d+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`,
		);
		return url.protocol === "https:" || url.protocol === "http:"
			? url.href
			: null;
	} catch {
		return null;
	}
}

function openReviewDestination(value?: string | null) {
	const href = openreviewHref(value);
	if (!href) return null;
	const url = new URL(href);
	if (
		url.protocol !== "https:" ||
		(url.hostname !== "openreview.net" &&
			!url.hostname.endsWith(".openreview.net"))
	)
		return null;
	const id = url.searchParams.get("id");
	if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) return null;
	if (
		!["/forum", "/pdf", "/attachment", "/notes/edits/attachment"].includes(
			url.pathname,
		)
	) {
		return null;
	}
	const note = url.searchParams.get("noteId");
	const forum = `https://openreview.net/forum?id=${id}`;
	return {
		forum,
		discussion:
			note && /^[a-zA-Z0-9_-]+$/.test(note)
				? openReviewPostHref(forum, note)
				: forum,
	};
}

/** Build post links from the canonical forum and the public note id only. */
export function openReviewPostHref(forum: string, noteId: string): string {
	return `${forum}&noteId=${encodeURIComponent(noteId)}`;
}

/** Reviews are fetched for the whole paper, even for a per-note link. */
export function openReviewSourceHref(value?: string | null): string | null {
	return openReviewDestination(value)?.forum ?? null;
}

/** Both paper actions and citations should open the same individual post. */
export function openReviewDiscussionHref(value?: string | null): string | null {
	return openReviewDestination(value)?.discussion ?? null;
}

/** Keep a forum's identity across verification. A sign-in page may already
 * be handling that discussion, but an explicit request to sign in must stay
 * on the form. Only canonical forum and note links can replace an address. */
export function openReviewBrowserUrl(
	current: string,
	purpose: "open" | "match" = "open",
): string {
	const origin = "https://openreview.net";
	if (!current.startsWith(`${origin}/`)) return current;
	let url = new URL(current);
	if (
		url.pathname === "/challenge" ||
		(purpose === "match" && url.pathname === "/login")
	) {
		const redirects = url.searchParams.getAll("redirect");
		if (redirects.length !== 1) return current;
		const [target] = redirects;
		if (!target.startsWith("/forum?") && !target.startsWith(`${origin}/forum?`))
			return current;
		url = new URL(target, origin);
	}
	if (url.pathname !== "/forum") return current;
	url.searchParams.sort();
	return openReviewDiscussionHref(url.href) === url.href ? url.href : current;
}

/** Only a live, unambiguous forum page can be retargeted to a different post. */
export function openReviewTabForum(value?: string | null): string | null {
	if (!value?.startsWith("https://openreview.net/forum?")) return null;
	const url = new URL(value);
	// OpenReview sets a fragment when it selects a discussion tab. Ignore
	// it for matching only. Never take over an editor or reply form.
	url.hash = "";
	url.searchParams.delete("referrer");
	const normalized = openReviewBrowserUrl(url.href);
	return openReviewDiscussionHref(normalized) === normalized
		? openReviewSourceHref(normalized)
		: null;
}

export type PaperLinkTargets = {
	/** Normalized arXiv id, when known. */
	arxivId: string | null;
	/** Normalized DOI, when known. */
	doi: string | null;
	/** arXiv chip target: prefer the stored PDF when arXiv hosts it. */
	arxivUrl: string | null;
	htmlUrl: string | null;
	doiUrl: string | null;
	pdfUrl: string | null;
	alphaXivUrl: string | null;
	modelScopeUrl: string | null;
	huggingFaceUrl: string | null;
	codeRepoUrl: string | null;
	openreviewUrl: string | null;
};

export function paperOpenReviewUrl(meta: PaperMetadata | null | undefined) {
	return (
		openreviewHref(meta?.openreview_url) ??
		openReviewDiscussionHref(meta?.source_url) ??
		openReviewDiscussionHref(meta?.html_url) ??
		openReviewDiscussionHref(meta?.pdf_url)
	);
}

export function paperLinkTargets(
	meta: PaperMetadata | null | undefined,
): PaperLinkTargets {
	const arxiv = meta?.arxiv_id ? arxivUrls(meta.arxiv_id) : null;
	const arxivId = arxiv?.id ?? null;
	const html = openReviewSourceHref(meta?.html_url)
		? null
		: openreviewHref(meta?.html_url);
	const doi = normalizeDoi(meta?.doi ?? undefined);
	const pdfUrl = meta?.pdf_url?.trim() || null;
	const codeRepo = meta?.code_repo?.trim();
	return {
		arxivId,
		doi,
		arxivUrl: arxiv
			? pdfUrl && isArxivHostedUrl(pdfUrl)
				? pdfUrl
				: arxiv.pdf
			: null,
		htmlUrl: html ?? arxiv?.html ?? null,
		doiUrl: doi ? `https://doi.org/${doi}` : null,
		pdfUrl,
		alphaXivUrl: arxivId ? `https://www.alphaxiv.org/abs/${arxivId}` : null,
		modelScopeUrl: arxivId
			? `https://modelscope.cn/papers/${arxivId}/overview`
			: null,
		huggingFaceUrl: arxivId ? `https://huggingface.co/papers/${arxivId}` : null,
		codeRepoUrl: codeRepo ? repoHref(codeRepo) : null,
		openreviewUrl: paperOpenReviewUrl(meta),
	};
}
