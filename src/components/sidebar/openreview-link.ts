import type { MouseEvent } from "react";
import { openReviewDiscussionHref } from "@/lib/paper/external-links";
import { openWebLink } from "@/lib/workspace/open-web-link";

/** Keep the PDF in view. Standard link modifiers still invert the destination. */
export function openReviewInSidebar(event: MouseEvent<HTMLAnchorElement>) {
	if (
		event.defaultPrevented ||
		event.button !== 0 ||
		event.shiftKey ||
		event.altKey
	)
		return;
	const url = openReviewDiscussionHref(event.currentTarget.href);
	if (!url) return;
	event.preventDefault();
	openWebLink(url, event, "sidebar");
}
