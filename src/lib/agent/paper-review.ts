import { z } from "zod";
import i18n from "@/i18n";
import {
	parsePostSemanticTag,
	type SwarmPost,
	type SwarmSnapshot,
} from "@/lib/agent/swarm-types";

export const PAPER_REVIEW_SKILL = "paper-review";
const text = z.string().trim().min(1);
const issueId = z.string().regex(/^R[1-9]\d{0,2}$/);
const finding = z.object({
	id: issueId,
	severity: z.enum(["blocking", "major", "minor"]),
	source: z.string().regex(/^[SP][1-9]\d{0,3}$/),
	quote: text.min(6).max(800),
	issue: text,
	impact: text,
	action: text,
	check: text,
	edit: z.enum(["prose", "evidence"]).optional(),
	replacement: text.max(1000).nullish(),
});
const metaReview = z.object({
	kind: z.literal("metaReview"),
	summary: text,
	reviews: z.array(z.number().int().positive()).min(2),
	findings: z.array(finding).max(8),
	filtered: z
		.array(
			z.object({
				reason: z.enum(["generic", "unsuited", "nitpicky", "invalid"]),
				detail: text,
			}),
		)
		.default([]),
});
const authorResponse = z.object({
	kind: z.literal("authorResponse"),
	id: issueId,
	decision: z.enum(["accepted", "declined", "deferred", "applied", "pending"]),
	note: z.string().max(500).optional(),
});
const reviewEvent = z.discriminatedUnion("kind", [
	metaReview,
	authorResponse,
	z.object({
		kind: z.literal("recheck"),
		request: text,
		items: z
			.array(z.object({ id: issueId, passage: text.max(2400) }))
			.min(1)
			.max(8),
	}),
	z.object({
		kind: z.literal("comment"),
		request: text,
		checks: z.array(
			z.object({
				id: issueId,
				result: z.enum(["resolved", "open"]),
				reason: text,
			}),
		),
	}),
]);

export type ReviewDecision = z.infer<typeof authorResponse>["decision"];
export type ReviewFinding = z.infer<typeof finding> & {
	status: ReviewDecision | "reviewing" | "resolved" | "open";
	applied: boolean;
	note?: string;
	reason?: string;
	request?: string;
	passage?: string;
};
export type ReviewLedger = Omit<z.infer<typeof metaReview>, "findings"> & {
	findings: ReviewFinding[];
};

export function isPaperReview(swarm: SwarmSnapshot) {
	return (
		!!swarm.skillIds?.includes(PAPER_REVIEW_SKILL) &&
		!!swarm.sourcePaths?.length
	);
}

export function reviewBlock(data: object) {
	return ["```paper-review", JSON.stringify(data), "```"].join("\n");
}

const block = /^```(?:paper-review|json)[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/im;
function payload(post: SwarmPost) {
	const value = block.exec(post.content)?.[1];
	if (!value) return null;
	try {
		return reviewEvent.safeParse(JSON.parse(value)).data;
	} catch {
		return null;
	}
}

/** Keep the protocol on the board, out of streamed prose and chat previews. */
export function reviewProse(raw: string) {
	return raw.split(/^```(?:paper-review|json)\s*$/im, 1)[0].trim();
}

export function reviewPostText(post: SwarmPost) {
	const data = payload(post);
	if (!data) return post.content;
	if (post.from === "user" && post.kind === "user") {
		if (data.kind === "authorResponse" && post.to[0] === "user")
			return [
				`${data.id} · ${i18n.t(`agent:paperReview.${data.decision}`)}`,
				data.note,
			]
				.filter(Boolean)
				.join("\n\n");
		if (data.kind === "recheck" && post.to[0] === "coordinator")
			return data.items
				.map(
					(item) =>
						`${item.id} · ${i18n.t("agent:paperReview.recheck")}\n\n> ${item.passage.replaceAll("\n", "\n> ")}`,
				)
				.join("\n\n");
	}
	if (post.from === "coordinator" && post.to.includes("user")) {
		const prose = reviewProse(post.content);
		if (data.kind === "metaReview") return prose || data.summary;
		if (data.kind === "comment")
			return (
				prose ||
				data.checks
					.map(
						(c) =>
							`${c.id} · ${i18n.t(`agent:paperReview.${c.result}`)}\n\n${c.reason}`,
					)
					.join("\n\n")
			);
	}
	return post.content;
}

export function canRecheck(item: ReviewFinding) {
	return (
		item.status === "accepted" ||
		item.status === "applied" ||
		item.status === "reviewing" ||
		item.status === "open" ||
		item.status === "resolved"
	);
}

export function isReviewReport(post: SwarmPost) {
	const { tag, body } = parsePostSemanticTag(post.content);
	return (
		post.kind === "message" &&
		post.to.includes("coordinator") &&
		!!body.trim() &&
		(tag === null || tag === "DONE")
	);
}

/** The existing Swarm board is an append-only journal. An agent cannot
 * approve an edit, replace the original findings or settle a newer request. */
export function reviewLedger(
	swarm: SwarmSnapshot,
	initialOnly = false,
): ReviewLedger | null {
	if (!isPaperReview(swarm)) return null;
	let ledger: ReviewLedger | null = null;
	const reports = new Map<number, string>();
	const requests = new Set<string>();
	for (const post of swarm.posts) {
		if (post.from !== "coordinator" && post.from !== "user") {
			if (
				isReviewReport(post) &&
				swarm.members.some((m) => !m.isCoordinator && m.name === post.from)
			) {
				reports.set(post.id, post.from);
			}
			continue;
		}
		const data = payload(post);
		if (!data) continue;
		if (post.from === "coordinator" && post.to.includes("user")) {
			if (!ledger && data.kind === "metaReview") {
				const { reviews, findings } = data;
				if (
					!reviews.every((id) => reports.has(id)) ||
					new Set(reviews.map((id) => reports.get(id))).size !==
						reviews.length ||
					new Set(findings.map((item) => item.id)).size !== findings.length
				)
					continue;
				ledger = {
					...data,
					findings: findings.map((item) => ({
						...item,
						status: "pending",
						applied: false,
					})),
				};
				if (initialOnly) return ledger;
			} else if (ledger && data.kind === "comment") {
				if (new Set(data.checks.map((c) => c.id)).size !== data.checks.length)
					continue;
				for (const verdict of data.checks) {
					const item = ledger.findings.find((f) => f.id === verdict.id);
					if (item?.status !== "reviewing" || item.request !== data.request)
						continue;
					item.status = verdict.result;
					item.reason = verdict.reason;
				}
			}
		} else if (
			ledger &&
			post.kind === "user" &&
			post.from === "user" &&
			post.to.length === 1
		) {
			if (post.to[0] === "user" && data.kind === "authorResponse") {
				const item = ledger.findings.find((f) => f.id === data.id);
				if (!item) continue;
				if (
					data.decision === "applied" &&
					(item.status !== "accepted" || !item.replacement || item.applied)
				)
					continue;
				if (
					data.decision !== "pending" &&
					data.decision !== "applied" &&
					item.status !== "pending"
				)
					continue;
				item.status = data.decision;
				item.note = data.note ?? item.note;
				item.applied ||= item.status === "applied";
				item.reason = undefined;
				item.request = undefined;
			} else if (
				post.to[0] === "coordinator" &&
				data.kind === "recheck" &&
				!requests.has(data.request)
			) {
				requests.add(data.request);
				for (const { id, passage } of data.items) {
					const item = ledger.findings.find((f) => f.id === id);
					if (!item || !canRecheck(item)) continue;
					item.status = "reviewing";
					item.request = data.request;
					item.passage = passage;
					item.reason = undefined;
				}
			}
		}
	}
	return ledger;
}

/** Selection stays stable when an asynchronous verdict arrives. Continue
 * first visits unanswered findings, then unfinished revisions, in paper order. */
export function reviewQueue(
	items: ReviewFinding[],
	locations: Record<string, { stale: boolean } | null>,
	selected?: string | null,
) {
	const verified = (f: ReviewFinding) =>
		f.status === "resolved" && locations[f.id]?.stale === false;
	const remaining = items.filter(
		(f) => f.status !== "declined" && f.status !== "deferred" && !verified(f),
	);
	const index = items.findIndex((f) => f.id === selected);
	const candidates = [
		...items.slice(index + 1),
		...items.slice(0, Math.max(0, index)),
	].filter(
		(f) =>
			remaining.includes(f) &&
			!(f.status === "resolved" && locations[f.id] === undefined),
	);
	const next =
		candidates.find((f) => f.status === "pending") ??
		candidates.find((f) => f.status !== "reviewing") ??
		candidates[0];
	return {
		remaining,
		next,
		decidedCount: items.filter((f) => f.status !== "pending").length,
		verifiedCount: items.filter(verified).length,
	};
}

/** Whitespace folding handles PDF line wraps. Require uniqueness even for
 * overlapping matches. A write additionally requires a literal match. */
export function locateReviewQuote(doc: string, quote: string) {
	if (!quote.trim()) return null;
	const parts = quote
		.trim()
		.split(/\s+/)
		.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
	const pattern = new RegExp(parts.join("\\s+"), "gu");
	const match = pattern.exec(doc);
	if (!match) return null;
	pattern.lastIndex =
		match.index + ((match[0].codePointAt(0) ?? 0) > 0xffff ? 2 : 1);
	if (pattern.exec(doc)) return null;
	return {
		from: match.index,
		to: match.index + match[0].length,
		line: doc.slice(0, match.index).split("\n").length,
		column: match.index - doc.lastIndexOf("\n", match.index - 1),
		exact: match[0] === quote,
	};
}

export function reviewQuote(item: ReviewFinding) {
	return (
		item.passage ??
		(item.applied && item.replacement ? item.replacement : item.quote)
	);
}

/** Never interpret a model-supplied patch. Only permit a single prose span. */
export function canApplyReviewEdit(item: ReviewFinding) {
	const plain = (line: string) =>
		!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\\%{}#$&^_~]/u.test(line.replace(/\\%/g, ""));
	return (
		item.edit === "prose" &&
		item.source.startsWith("S") &&
		!item.applied &&
		!item.passage &&
		!!item.replacement &&
		item.quote !== item.replacement &&
		plain(item.quote) &&
		plain(item.replacement)
	);
}
