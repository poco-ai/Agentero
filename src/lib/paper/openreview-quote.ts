import type { TFunction } from "i18next";
import type { OpenReviewForum, OpenReviewNote } from "@/generated/bindings";
import { OPENREVIEW_CONTEXT_CHARS } from "@/lib/agent/selection-source-kind";
import type { SelectionInput } from "@/lib/agent/selection-store";
import { openReviewPostHref } from "./external-links";
import {
	openReviewContextNotes,
	openReviewThreads,
	REVIEW_FIELDS,
} from "./openreview";

// Preserve tabs and mathematical comparisons. Only escape Agentero's own
// prompt delimiters, and keep every line inside the composer's quotation.
function clean(value: string | null | undefined) {
	return (
		value
			?.replace(/\r\n?|[\u2028\u2029]/g, "\n")
			.replace(/\p{Cc}/gu, (c) => (c === "\n" || c === "\t" ? c : ""))
			.replace(/<(?=\/?agentero_(?:context|turn|skill)\b)/gi, "&lt;")
			.trim() ?? ""
	);
}

/** Freeze the public source at click time. The recipient may be a popout or
 * remote Agent with no access to the local cache, or the file may be refreshed
 * before Send. This is a web quote, never a path or a request to fetch a URL. */
export function openReviewQuote(
	forum: OpenReviewForum,
	thread: OpenReviewNote[] | undefined,
	t: TFunction<"sidebar", "paperInfo.reviews">,
): SelectionInput {
	const notes = openReviewContextNotes(thread ?? forum.notes);
	const refs = new Map(notes.map((note, i) => [note.id, i + 1]));
	const reviews = openReviewThreads(forum.notes).filter(
		({ note }) => note.kind === "review",
	);
	const sourceUrl = thread?.[0]
		? openReviewPostHref(forum.url, thread[0].id)
		: forum.url;
	const title = clean(forum.title);
	const venue = clean(forum.venue);
	const rows = notes.map((note, i) => {
		const parent = note.replyTo && refs.get(note.replyTo);
		const role =
			note.kind === "review"
				? t("review", {
						number:
							reviews.findIndex(({ note: root }) => root.id === note.id) + 1,
					})
				: t(note.kind);
		return {
			role,
			heading: [
				`[${i + 1}] ${role}`,
				parent && t("replyTo", { number: parent }),
			]
				.filter(Boolean)
				.join(" · "),
			link: openReviewPostHref(forum.url, note.id),
			fields: [
				...REVIEW_FIELDS.flatMap((key) =>
					note[key] ? [`${t(key)}  ${note[key]}`] : [],
				),
				note.text,
			].map(clean),
		};
	});
	const scope = thread && rows[0] ? rows[0].role : t("discussion");
	const excerptLabel = t("chatExcerpt", { scope });
	let clipped = notes.length !== (thread ?? forum.notes).length;
	let limit = OPENREVIEW_CONTEXT_CHARS;
	const quote = (value: string) => {
		if (value.length <= limit) return value;
		clipped = true;
		return `${value.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "")}…`;
	};
	// Shorten long fields together so the last author response still fits.
	let text: string;
	do {
		text = [
			[quote(title), quote(venue), forum.fetchedAt.split("T")[0]]
				.filter(Boolean)
				.join(" · "),
			...rows.map(({ heading, link, fields }) =>
				[heading, link, ...fields.map(quote)].filter(Boolean).join("\n"),
			),
		].join("\n\n");
		limit = Math.floor(limit / 2);
	} while (text.length > OPENREVIEW_CONTEXT_CHARS && limit > 0);
	if (text.length > OPENREVIEW_CONTEXT_CHARS) clipped = true;
	const sourceTitle = clipped ? excerptLabel : `OpenReview · ${scope}`;
	return {
		origin: "markdown",
		surface: "openreview",
		sourcePath: sourceUrl,
		sourceUrl,
		sourceTitle,
		text: text
			.slice(0, OPENREVIEW_CONTEXT_CHARS)
			.replace(/[\uD800-\uDBFF]$/, ""),
		context: { status: "available", heading: t("chatEvidence") },
	};
}
