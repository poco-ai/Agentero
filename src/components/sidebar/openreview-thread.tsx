import { ArrowRight, ExternalLink } from "lucide-react";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { openReviewInSidebar } from "@/components/sidebar/openreview-link";
import { TREE_ROW_TEXT_STATE } from "@/components/sidebar/tree-row-styles";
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
	isReply = false,
}: {
	note: OpenReviewNote;
	isReply?: boolean;
}) {
	const { t } = useTranslation("sidebar", { keyPrefix: "paperInfo.reviews" });
	return (
		<div className="select-text space-y-2 text-xs leading-relaxed @[18rem]/reviews:text-sm @[18rem]/reviews:leading-normal [overflow-wrap:anywhere]">
			{(isReply ? REVIEW_FIELDS : REVIEW_BODY_FIELDS).map((key) =>
				note[key] ? (
					<div key={key}>
						<div className="mb-0.5 font-medium text-muted-foreground text-xs">
							{t(key)}
						</div>
						<p className="whitespace-pre-wrap">{note[key]}</p>
					</div>
				) : null,
			)}
			{note.text && <p className="whitespace-pre-wrap">{note.text}</p>}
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

/** Link to the direct parent, even when other responses arrived in between. */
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
		const preview = parent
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
		const jump = parent && t("jumpToPost", { target });
		return (
			<div
				key={note.id}
				id={id}
				tabIndex={-1}
				className={cn(
					"group/post flow-root min-w-0 outline-none",
					index > 0 && "@[15rem]/reviews:ml-3",
				)}
			>
				<a
					className={cn(
						TREE_ROW_TEXT_STATE,
						"group/source float-right ml-1 inline-grid h-5 min-w-5 place-items-center rounded-sm text-caption tabular-nums group-focus/post:text-brand-ink focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
					)}
					href={openReviewPostHref(url, note.id)}
					onClick={openReviewInSidebar}
					target="_blank"
					rel="noreferrer"
					title={t("source")}
					aria-label={index ? `${t("source")} #${index}` : t("source")}
				>
					<ExternalLink
						className={cn(
							"col-start-1 row-start-1 size-3",
							index > 0 &&
								"opacity-0 group-hover/source:opacity-100 group-focus-visible/source:opacity-100",
						)}
						aria-hidden
					/>
					{index > 0 && (
						<span className="col-start-1 row-start-1 group-hover/source:opacity-0 group-focus-visible/source:opacity-0">
							#{index}
						</span>
					)}
				</a>
				{parent && (
					<button
						type="button"
						aria-controls={parent.id}
						title={quote ? `${jump}\n${quote}` : jump}
						aria-label={`${speaker} ${t("respondsTo", { target })}`}
						aria-description={quote || undefined}
						className="group/reply mb-0.5 flex min-h-5 cursor-pointer flex-wrap items-baseline gap-x-1.5 text-left text-xs leading-5 outline-none [overflow-wrap:anywhere] focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
						onClick={(e) => showParent(e.currentTarget, parent.id)}
					>
						<span className="font-medium group-focus/post:text-brand-ink group-focus/post:underline group-focus/post:underline-offset-2">
							{speaker}
						</span>
						<span className="inline-flex min-w-0 items-baseline gap-1 text-caption text-muted-foreground group-hover/reply:text-foreground group-hover/reply:underline">
							<ArrowRight className="size-3 shrink-0 self-center" aria-hidden />
							{target}
						</span>
					</button>
				)}
				<NoteText note={note} isReply={index > 0} />
			</div>
		);
	});
}
