/** @vitest-environment happy-dom */
import { expect, it } from "vitest";
import { NATIVE_WEBVIEW_OVERLAY_SELECTOR } from "@/lib/web-view/sidebar-browser-url";

function mountOverlay(markup: string): HTMLElement {
	const host = document.createElement("div");
	host.innerHTML = markup;
	document.body.append(host);
	return host;
}

it("hides the native web view for Dockview tab menus, not only Radix menus", () => {
	const radix = mountOverlay(
		'<div data-slot="context-menu-content"><div role="menuitem">Close</div></div>',
	);
	expect(document.querySelector(NATIVE_WEBVIEW_OVERLAY_SELECTOR)).toBe(
		radix.firstElementChild,
	);
	radix.remove();

	// Dockview builds this inside `.dv-popover-anchor` without any data-slot.
	const dockview = mountOverlay(
		'<div class="dv-popover-anchor"><div class="dv-context-menu"><div class="dv-context-menu-item" role="menuitem">Close</div></div></div>',
	);
	expect(dockview.querySelector(".dv-context-menu-item")?.textContent).toBe(
		"Close",
	);
	expect(document.querySelector(NATIVE_WEBVIEW_OVERLAY_SELECTOR)).toBe(
		dockview.querySelector(".dv-context-menu"),
	);
	dockview.remove();

	expect(document.querySelector(NATIVE_WEBVIEW_OVERLAY_SELECTOR)).toBeNull();
});
