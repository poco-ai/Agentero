import type { TFunction } from "i18next";
import type { OpenReviewKind, OpenReviewNote } from "@/generated/bindings";

const order: Record<OpenReviewKind, number> = {
	decision: 0,
	review: 1,
	metaReview: 2,
	authorResponse: 3,
	reviewerComment: 3,
	comment: 3,
};

export type ReviewThread = {
	note: OpenReviewNote;
	replies: OpenReviewNote[];
	reviewNumber?: number;
};

export function openReviewSpeaker(
	note: OpenReviewNote,
	t: TFunction<"sidebar", "paperInfo.reviews">,
	reviewNumber?: number,
) {
	if (note.kind === "authorResponse") return t("author");
	if (note.kind === "review" || note.kind === "reviewerComment") {
		const number = note.kind === "review" ? reviewNumber : note.reviewerNumber;
		return number ? t("reviewer", { number }) : t("reviewerComment");
	}
	return t(note.kind);
}

export const REVIEW_BODY_FIELDS = [
	"summary",
	"strengths",
	"weaknesses",
	"questions",
] as const;
export const REVIEW_FIELDS = [
	"rating",
	"confidence",
	"decision",
	...REVIEW_BODY_FIELDS,
] as const;

/** Keep the original discussion order under each review. General responses
 * and replies with no visible parent stay separate from the reviewers. */
export function openReviewThreads(notes: OpenReviewNote[]): ReviewThread[] {
	const byId = new Map(notes.map((note) => [note.id, note]));
	const threads = new Map<string, ReviewThread>();
	for (const note of notes) {
		let root = note;
		const seen = new Set<string>();
		while (
			root.replyTo &&
			(root.kind === "comment" ||
				root.kind === "authorResponse" ||
				root.kind === "reviewerComment")
		) {
			seen.add(root.id);
			const parent = byId.get(root.replyTo);
			if (!parent || seen.has(parent.id)) {
				root = note;
				break;
			}
			root = parent;
		}
		const thread = threads.get(root.id) ?? { note: root, replies: [] };
		if (note !== root) thread.replies.push(note);
		threads.set(root.id, thread);
	}
	// A reply can precede its review. Number only the roots, in publication order.
	let number = 0;
	return notes
		.flatMap((note) => {
			const thread = threads.get(note.id);
			if (!thread) return [];
			if (note.kind === "review") thread.reviewNumber = ++number;
			return [thread];
		})
		.sort((a, b) => order[a.note.kind] - order[b.note.kind]);
}

/** Only shorten a score followed by its textual definition. Keep other
 * scales (including fractions or verbal ratings) as supplied by the venue. */
export function shortOpenReviewScore(score: string): string {
	return /^(-?\d+(?:\.\d+)?)\s*[:：]/.exec(score)?.[1] ?? score;
}
