import type { OpenReviewKind, OpenReviewNote } from "@/generated/bindings";

const order: Record<OpenReviewKind, number> = {
	decision: 0,
	review: 1,
	metaReview: 2,
	authorResponse: 3,
	comment: 3,
};

type ReviewThread = { note: OpenReviewNote; replies: OpenReviewNote[] };

export const OPENREVIEW_CONTEXT_CHARS = 48_000;
export const REVIEW_FIELDS = [
	"rating",
	"confidence",
	"decision",
	"summary",
	"strengths",
	"weaknesses",
	"questions",
] as const;

/** Include each review before spending the remaining budget on replies. */
export function openReviewContextNotes(notes: OpenReviewNote[]) {
	const threads = openReviewThreads(notes);
	return [
		...threads.map(({ note }) => note),
		...threads.flatMap(({ replies }) => replies),
	].slice(0, 64);
}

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
			(root.kind === "comment" || root.kind === "authorResponse")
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
	return [...threads.values()].sort(
		(a, b) => order[a.note.kind] - order[b.note.kind],
	);
}

/** Only shorten a score followed by its textual definition. Keep other
 * scales (including fractions or verbal ratings) as supplied by the venue. */
export function shortOpenReviewScore(score: string): string {
	return /^(-?\d+(?:\.\d+)?)\s*[:：]/.exec(score)?.[1] ?? score;
}
