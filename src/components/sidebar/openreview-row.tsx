import { ChevronRight, MessageSquare } from "lucide-react";
import { useTranslation } from "react-i18next";
import { openReviewInSidebar } from "@/components/sidebar/openreview-link";
import type { OpenReviewForum } from "@/generated/bindings";
import { openReviewPostHref } from "@/lib/paper/external-links";
import {
	type ReviewThread,
	shortOpenReviewScore,
} from "@/lib/paper/openreview";

export function OpenReviewRow({
	forum,
	thread,
}: {
	forum: OpenReviewForum;
	thread: ReviewThread;
}) {
	const { t } = useTranslation("sidebar", { keyPrefix: "paperInfo.reviews" });
	const { note, replies, reviewNumber } = thread;
	const href = openReviewPostHref(forum.url, note.id);
	const label = reviewNumber
		? t("review", { number: reviewNumber })
		: note.kind === "reviewerComment" && note.reviewerNumber
			? t("reviewer", { number: note.reviewerNumber })
			: t(note.kind);
	return (
		<a
			href={href}
			onClick={openReviewInSidebar}
			target="_blank"
			rel="noreferrer"
			title={t("source")}
			className="flex w-full flex-wrap items-center gap-1 rounded-sm py-2 text-xs hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring @[13rem]/reviews:gap-x-2"
		>
			<span className="inline-flex items-center gap-1 font-medium">
				<ChevronRight className="size-3.5 text-muted-foreground" aria-hidden />
				{label}
			</span>
			{note.decision && (
				<span className="font-medium [overflow-wrap:anywhere]">
					{note.decision}
				</span>
			)}
			{(["rating", "confidence"] as const).map((key) => {
				const value = note[key];
				return value ? (
					<span
						key={key}
						className="min-w-0 truncate text-caption text-muted-foreground"
						title={value}
					>
						{t(key)} <span className="sr-only">{value}</span>
						<strong aria-hidden className="text-foreground tabular-nums">
							{shortOpenReviewScore(value)}
						</strong>
					</span>
				) : null;
			})}
			{replies.length > 0 && (
				<span
					className="ml-auto inline-flex items-center gap-1 text-caption text-muted-foreground"
					title={t("replies", { count: replies.length })}
				>
					<MessageSquare className="size-3" aria-hidden />
					<span aria-hidden>{replies.length}</span>
					<span className="sr-only">
						{t("replies", { count: replies.length })}
					</span>
				</span>
			)}
		</a>
	);
}
