import type { MouseEvent } from "react";
import { openReviewSourceHref } from "@/lib/paper/external-links";
import { supportsSidebarBrowser } from "@/lib/web-view/sidebar-browser-url";
import { openOrActivateSidebarTarget } from "@/lib/workspace/sidebar-tabs";

/** Normal clicks keep the PDF visible. Preserve the anchor's native behavior
 * for modifier clicks, manual non-forum links and unsupported platforms. */
export function openReviewInSidebar(event: MouseEvent<HTMLAnchorElement>) {
	if (
		event.defaultPrevented ||
		event.button !== 0 ||
		event.ctrlKey ||
		event.metaKey ||
		event.shiftKey ||
		event.altKey ||
		!supportsSidebarBrowser()
	)
		return;
	const href = event.currentTarget.href;
	const forum = openReviewSourceHref(href);
	if (!forum) return;
	const note = new URL(href).searchParams.get("noteId");
	const url = note ? `${forum}&noteId=${encodeURIComponent(note)}` : forum;
	event.preventDefault();
	void openOrActivateSidebarTarget({ kind: "browser", url });
}
