import { openExternalUrl } from "@/lib/platform/open-external";
import { isMacOS } from "@/lib/platform/tauri";
import { getSettings } from "@/lib/settings/store";
import {
	sidebarBrowserUrl,
	supportsSidebarBrowser,
} from "@/lib/web-view/sidebar-browser-url";
import {
	canOpenSidebarTab,
	openOrActivateSidebarTarget,
} from "@/lib/workspace/sidebar-tabs";

export type LinkModifiers = Pick<MouseEvent, "metaKey" | "ctrlKey">;

/** Use the activating gesture only. Explicit system-browser actions bypass this. */
export function openWebLink(
	url: string,
	event?: LinkModifiers,
	preferredTarget = getSettings().browserLinkTarget,
): void {
	const reverse = isMacOS() ? event?.metaKey : event?.ctrlKey;
	const defaultSidebar = preferredTarget === "sidebar";
	const useSidebar = reverse ? !defaultSidebar : defaultSidebar;
	if (
		useSidebar &&
		/^https?:\/\//i.test(url) &&
		supportsSidebarBrowser() &&
		canOpenSidebarTab()
	) {
		const target = sidebarBrowserUrl(url);
		if (target) {
			void openOrActivateSidebarTarget({ kind: "browser", url: target });
			return;
		}
	}
	openExternalUrl(url);
}
