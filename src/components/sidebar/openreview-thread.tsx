import { ExternalLink } from "lucide-react";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { openReviewInSidebar } from "@/components/sidebar/openreview-link";
import type { OpenReviewNote } from "@/generated/bindings";
import { cn } from "@/lib/core/utils";
import { openReviewPostHref } from "@/lib/paper/external-links";
import {
	openReviewSpeaker,
	REVIEW_BODY_FIELDS,
	REVIEW_FIELDS,
	type ReviewThread,
} from "@/lib/paper/openreview";

function NoteText({
	note,
	url,
	isReply = false,
}: {
	note: OpenReviewNote;
	url: string;
	isReply?: boolean;
}) {
	const { t } = useTranslation("sidebar", { keyPrefix: "paperInfo.reviews" });
	return (
		<div className="flex select-text flex-col gap-2 text-xs leading-relaxed [overflow-wrap:anywhere]">
			{(isReply ? REVIEW_FIELDS : REVIEW_BODY_FIELDS).map((key) =>
				note[key] ? (
					<div key={key}>
						<div className="font-medium text-muted-foreground">{t(key)}</div>
						<p className="whitespace-pre-wrap">{note[key]}</p>
					</div>
				) : null,
			)}
			{note.text && <p className="whitespace-pre-wrap">{note.text}</p>}
			<a
				className="inline-flex w-fit items-center gap-1 text-muted-foreground hover:text-foreground hover:underline"
				href={openReviewPostHref(url, note.id)}
				onClick={openReviewInSidebar}
				target="_blank"
				rel="noreferrer"
			>
				{t("source")}
				<ExternalLink className="size-3" aria-hidden />
			</a>
		</div>
	);
}

// Scrolling all ancestors with scrollIntoView can hide the panel's Back
// button. Only move the discussion, allowing for a wrapped sticky summary.
function showParent(button: HTMLButtonElement, id: string) {
	const target = button.ownerDocument.getElementById(id);
	const viewport = target?.closest<HTMLElement>("[data-review-scroll]");
	if (!target || !viewport) return;
	target.focus({ preventScroll: true });
	const summary = target.closest("details")?.querySelector("summary");
	const bounds = viewport.getBoundingClientRect();
	const start = bounds.top + (summary?.getBoundingClientRect().height ?? 0);
	const { top, bottom } = target.getBoundingClientRect();
	if (top < start || bottom > bounds.bottom)
		viewport.scrollTop += top - start - 4;
}

/** A single indentation level leaves room for the actual discussion at narrow
 * widths. Each link addresses its immediate parent, not the previous row. */
export function OpenReviewPosts({
	thread,
	url,
}: {
	thread: ReviewThread;
	url: string;
}) {
	const { t } = useTranslation("sidebar", { keyPrefix: "paperInfo.reviews" });
	const prefix = useId();
	const posts = [thread.note, ...thread.replies].map((note, index) => ({
		note,
		index,
		id: `${prefix}-${index}`,
		speaker: openReviewSpeaker(note, t, thread.reviewNumber),
	}));
	const byId = new Map(posts.map((post) => [post.note.id, post]));
	return posts.map(({ note, index, id, speaker }) => {
		const parent = index && note.replyTo ? byId.get(note.replyTo) : undefined;
		const target = parent?.index
			? `${parent.speaker} #${parent.index}`
			: parent?.speaker;
		const preview = parent?.index
			? (parent.note.text ??
				parent.note.questions ??
				parent.note.summary ??
				parent.note.weaknesses ??
				parent.note.strengths)
			: null;
		const quote = preview
			?.slice(0, 128)
			.replace(/[\uD800-\uDBFF]$/, "")
			.replace(/\s+/g, " ")
			.trim();
		return (
			<div
				key={note.id}
				id={id}
				tabIndex={-1}
				className={cn(
					"min-w-0 rounded-sm outline-none focus:bg-primary/5 focus:ring-1 focus:ring-inset focus:ring-primary/40",
					index > 0 && "border-l-2 pl-2",
				)}
			>
				{parent && (
					<button
						type="button"
						aria-controls={parent.id}
						title={t("jumpToPost", { target })}
						className="group/reply mb-1 block w-full min-w-0 cursor-pointer rounded-sm text-left outline-none focus-visible:ring-1 focus-visible:ring-ring"
						onClick={(e) => showParent(e.currentTarget, parent.id)}
					>
						<span className="flex flex-wrap items-baseline gap-x-1 text-xs [overflow-wrap:anywhere]">
							<span className="font-medium">{speaker}</span>
							<span className="text-muted-foreground group-hover/reply:underline">
								{t("respondsTo", { target })}
							</span>
							<span className="ml-auto text-caption text-muted-foreground tabular-nums">
								#{index}
							</span>
						</span>
						{quote && (
							<span
								aria-hidden
								className="mt-1 block truncate rounded-sm bg-primary/5 px-1.5 py-1 text-caption text-muted-foreground group-hover/reply:bg-primary/10"
							>
								{quote}
							</span>
						)}
					</button>
				)}
				<NoteText note={note} url={url} isReply={index > 0} />
			</div>
		);
	});
}
