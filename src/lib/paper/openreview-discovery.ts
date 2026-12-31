import type {
	OpenReviewCandidate_Serialize,
	OpenReviewForum,
	OpenReviewSummary_Serialize,
} from "@/generated/bindings";
import type { PaperMetadata } from "@/lib/paper/types";
import { openReviewSourceHref, paperOpenReviewUrl } from "./external-links";

export type ReviewCandidate = OpenReviewCandidate_Serialize;
export type ReviewSummary = Omit<OpenReviewSummary_Serialize, "path">;
export type ReviewHints = {
	title: string;
	authors: string[];
	publication?: string | null;
	year?: number | null;
};

export function paperForum(paper: PaperMetadata) {
	return openReviewSourceHref(paperOpenReviewUrl(paper));
}

/** Presentation only. Keep the original venue label on the forum. */
export function conference(
	venue?: string | null,
	fallbackYear?: number | null,
) {
	const label = venue?.trim().replaceAll("_", " ") ?? "";
	const year =
		label.match(/\b(?:19|20)\d{2}\b/)?.[0] ?? String(fallbackYear ?? "");
	const name = label
		.replace(/\b(?:19|20)\d{2}\b/g, "")
		.replace(
			/\b(?:oral|spotlight|poster|conference|submission|rejected|withdrawn|accepted|paper)\b/gi,
			"",
		)
		.replace(/[\s(),:/_-]+/g, " ")
		.trim();
	return { venue: name, year };
}

export function reviewOutcome(decision?: string | null) {
	if (!decision) return "unknown";
	if (
		/^(?:desk[ -]?)?reject(?:ed|ion)?\b|^not accepted\b/i.test(decision.trim())
	)
		return "rejected";
	if (/^accept(?:ed|ance)?\b/i.test(decision.trim())) return "accepted";
	if (/^withdraw(?:n|al)?\b/i.test(decision.trim())) return "withdrawn";
	return "other";
}

export function summarizeForum(forum: OpenReviewForum): ReviewSummary {
	const reviews = forum.notes.filter((note) => note.kind === "review");
	return {
		url: forum.url,
		venue: forum.venue ?? null,
		fetchedAt: forum.fetchedAt,
		reviewCount: reviews.length,
		ratings: reviews.flatMap((note) => (note.rating ? [note.rating] : [])),
		decision:
			[...forum.notes]
				.reverse()
				.find((note) => note.kind === "decision" && note.decision)?.decision ??
			null,
	};
}

export type ReviewProblem =
	| "verification"
	| "accessRequired"
	| "notPublic"
	| "failed"
	| "rateLimited";

export function reviewProblemStatus(problem: ReviewProblem) {
	switch (problem) {
		case "accessRequired":
		case "verification":
			return "blocked";
		case "notPublic":
			return "noPublic";
		case "failed":
		case "rateLimited":
			return "failed";
	}
}

export type ReviewListing = {
	problem?: ReviewProblem;
	url: string | null;
	summary?: ReviewSummary;
	venue: string;
	year: string;
	candidates?: ReviewCandidate[];
};

export function reviewListing(
	url: string | null,
	summary?: ReviewSummary,
	venue?: string | null,
	year?: number | null,
): ReviewListing {
	const checked = url && summary?.url === url ? summary : undefined;
	const details = conference(checked?.venue);
	const fallback = conference(venue, year);
	return {
		url,
		summary: checked,
		venue: details.venue || fallback.venue,
		year: details.year || fallback.year,
	};
}

export type ReviewFilter = {
	status:
		| "all"
		| "reviews"
		| "empty"
		| "linked"
		| "unlinked"
		| "candidates"
		| "unchecked"
		| ReturnType<typeof reviewProblemStatus>;
	outcome: "all" | ReturnType<typeof reviewOutcome>;
	venue: string;
	year: string;
};
export const NO_REVIEW_FILTER: ReviewFilter = {
	status: "all",
	outcome: "all",
	venue: "",
	year: "",
};

export function filteringReviews(filter: ReviewFilter) {
	return (
		filter.status !== "all" ||
		filter.outcome !== "all" ||
		!!filter.venue ||
		!!filter.year
	);
}

export function matchesReviewFilter(row: ReviewListing, filter: ReviewFilter) {
	if (filter.venue && row.venue.toLowerCase() !== filter.venue.toLowerCase())
		return false;
	if (filter.year && row.year !== filter.year) return false;
	if (
		filter.outcome !== "all" &&
		(!row.summary || reviewOutcome(row.summary.decision) !== filter.outcome)
	)
		return false;
	switch (filter.status) {
		case "reviews":
			return !!row.summary?.reviewCount;
		case "empty":
			return row.summary?.reviewCount === 0;
		case "linked":
			return !!row.url;
		case "unlinked":
			return !row.url;
		case "candidates":
			return !!row.candidates?.length;
		case "unchecked":
			return !!row.url && !row.summary && !row.problem;
		case "noPublic":
		case "blocked":
		case "failed":
			return (
				!!row.problem && reviewProblemStatus(row.problem) === filter.status
			);
		case "all":
			return true;
	}
}

function words(text: string): string[] {
	return (
		text
			.normalize("NFKD")
			.toLowerCase()
			.replace(/\p{Mark}/gu, "")
			.match(/[\p{Letter}\p{Number}]+/gu) ?? []
	);
}

function titleSimilarity(a: string, b: string) {
	const left = words(a),
		right = words(b);
	if (!left.length || !right.length) return 0;
	if (left.join("") === right.join("")) return 1;
	const terms = new Set(right);
	const shared = new Set(left.filter((word) => terms.has(word))).size;
	return shared < 3 ? 0 : (2 * shared) / (new Set(left).size + terms.size);
}

/** Use authors and publication to order plausible title matches locally.
 * A score never writes a link. Multiple submissions remain separate choices. */
export function rankCandidates(
	hints: ReviewHints,
	candidates: ReviewCandidate[],
	matchesOnly = false,
) {
	const names = new Set(
		hints.authors.map((name) => words(name).sort().join(" ")).filter(Boolean),
	);
	const known = conference(hints.publication, hints.year);
	return candidates
		.map((candidate) => {
			const title = titleSimilarity(hints.title, candidate.title);
			const author = candidate.authors.some((name) =>
				names.has(words(name).sort().join(" ")),
			);
			const found = conference(candidate.venue);
			const venue =
				!!found.venue &&
				found.venue.toLowerCase() === known.venue.toLowerCase();
			const year = !!found.year && found.year === known.year;
			return {
				candidate,
				title,
				score:
					title * 100 +
					Number(author) * 15 +
					Number(venue) * 8 +
					Number(year) * 3,
			};
		})
		.filter((item) => !matchesOnly || item.title >= 0.64)
		.sort((a, b) => b.score - a.score)
		.map((item) => item.candidate);
}
