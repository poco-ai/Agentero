import { MessageSquarePlus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { addSelectionToChat } from "@/components/selection/add-selection-to-chat";
import { Button } from "@/components/ui/button";
import type { OpenReviewForum, OpenReviewNote } from "@/generated/bindings";
import { openReviewQuote } from "@/lib/paper/openreview-quote";

export function OpenReviewChatButton({
	forum,
	thread,
}: {
	forum: OpenReviewForum;
	thread?: OpenReviewNote[];
}) {
	const { t, i18n } = useTranslation("sidebar", {
		keyPrefix: "paperInfo.reviews",
	});
	return (
		<Button
			type="button"
			data-review-chat=""
			variant="ghost"
			size="xs"
			title={t(thread ? "addThread" : "addDiscussion")}
			onClick={() => addSelectionToChat(openReviewQuote(forum, thread, t))}
		>
			<MessageSquarePlus
				className="hidden @[13rem]/reviews:block"
				aria-hidden
			/>
			{thread ? t("quoteThread") : i18n.t("sidebar:fileTree.addToChat")}
		</Button>
	);
}
