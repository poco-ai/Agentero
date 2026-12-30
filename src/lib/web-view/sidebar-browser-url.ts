import { getPlatformOS, isMobileApp, isTauri } from "@/lib/platform/tauri";
import { isHtmlPath, isMarkdownPath } from "@/lib/vault/path-kinds";

export type SidebarBrowserTarget = { kind: "browser"; url: string | null };

/**
 * Overlays the native web view must yield to. It is an OS-level child
 * window, so no DOM z-index can layer above it; a matching overlay hides
 * the web view until it closes. Dockview's own popovers carry no
 * `data-slot`, hence the `.dv-context-menu` entry.
 */
export const NATIVE_WEBVIEW_OVERLAY_SELECTOR = [
	'[data-slot="dropdown-menu-content"]',
	'[data-slot="context-menu-content"]',
	".dv-context-menu",
	'[data-slot="dialog-content"]',
	'[role="alertdialog"]',
].join(", ");

export function supportsSidebarBrowser(): boolean {
	return isTauri() && !isMobileApp() && getPlatformOS() !== "other";
}

/** OpenReview redirects a forum to a verification page in the same tab.
 * Reuse that tab for its exact destination without interrupting verification. */
export function matchesSidebarBrowserUrl(
	current: string | null,
	requested: string | null,
): boolean {
	if (!current || !requested) return false;
	if (current === requested) return true;
	const origin = "https://openreview.net";
	if (
		!current.startsWith(`${origin}/challenge?`) ||
		!requested.startsWith(`${origin}/forum?id=`)
	)
		return false;
	const redirect = new URL(current).searchParams.get("redirect");
	return redirect === requested || redirect === requested.slice(origin.length);
}

export function sidebarBrowserUrl(
	input: string,
	allowBareFileName = false,
): string | null {
	const text = input.trim();
	if (!text || /[\s\\]/.test(text)) return null;
	const explicit = /^https?:\/\//i.test(text);
	if (!explicit) {
		const host = text.split(/[/?#]/, 1)[0];
		if (!/^(?:localhost|[^.:]+(?:\.[^.:]+)+)(?::\d+)?$/i.test(host))
			return null;
		if (
			!allowBareFileName &&
			(isHtmlPath(host) || isMarkdownPath(host) || /\.pdf$/i.test(host))
		)
			return null;
		if (
			!/^localhost(?::\d+)?$/i.test(host) &&
			!/\.[\p{L}][\p{L}\d-]*(?::\d+)?$/u.test(host) &&
			!/^\d+(?:\.\d+){3}(?::\d+)?$/.test(host)
		)
			return null;
	}
	try {
		const url = new URL(explicit ? text : `https://${text}`);
		return url.hostname && !url.username && !url.password ? url.href : null;
	} catch {
		return null;
	}
}
