import type { OpenReviewKind, OpenReviewNote } from "@/generated/bindings";

const order: Record<OpenReviewKind, number> = {
	review: 0,
	metaReview: 1,
	authorResponse: 2,
	reviewerComment: 2,
	comment: 2,
	decision: 3,
};

export type OpenReviewGroup = "review" | "metaReview" | "comment" | "decision";

export function openReviewGroup(kind: OpenReviewKind): OpenReviewGroup {
	if (kind === "review" || kind === "metaReview" || kind === "decision") {
		return kind;
	}
	return "comment";
}

export type ReviewThread = {
	note: OpenReviewNote;
	replies: OpenReviewNote[];
	reviewNumber?: number;
};

/** Keep the original discussion order under each review. General responses
 * and replies with no visible parent stay separate from the reviewers. */
export function openReviewThreads(notes: OpenReviewNote[]): ReviewThread[] {
	const byId = new Map(notes.map((note) => [note.id, note]));
	const threads = new Map<string, ReviewThread>();
	// Resolve each path once, including when children arrive first. A cycle
	// has no reliable root, so its notes stay separate.
	const roots = new Map<string, OpenReviewNote | null>();
	for (const note of notes) {
		let root: OpenReviewNote | null = note;
		const path = new Set<string>();
		while (
			root.replyTo &&
			(root.kind === "comment" ||
				root.kind === "authorResponse" ||
				root.kind === "reviewerComment")
		) {
			if (roots.has(root.id)) {
				root = roots.get(root.id) ?? null;
				break;
			}
			if (path.has(root.id)) {
				root = null;
				break;
			}
			path.add(root.id);
			const parent: OpenReviewNote | undefined = byId.get(root.replyTo);
			if (!parent) break;
			root = parent;
		}
		for (const id of path) roots.set(id, root);
		root ??= note;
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

function numericOpenReviewScore(
	score: string | null | undefined,
): number | null {
	if (!score) return null;
	const match = /^(-?\d+(?:\.\d+)?)(?:\s*[:：]|$)/.exec(score.trim());
	if (!match) return null;
	const value = Number(match[1]);
	return Number.isFinite(value) ? value : null;
}

/** Average numeric rating and confidence across public review notes only. */
export function openReviewAverages(threads: ReviewThread[]): {
	rating: number | null;
	confidence: number | null;
} {
	const average = (key: "rating" | "confidence") => {
		let sum = 0;
		let count = 0;
		for (const { note } of threads) {
			if (note.kind !== "review") continue;
			const value = numericOpenReviewScore(note[key]);
			if (value == null) continue;
			sum += value;
			count += 1;
		}
		return count > 0 ? sum / count : null;
	};
	return {
		rating: average("rating"),
		confidence: average("confidence"),
	};
}
