// @vitest-environment happy-dom

import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import MobileApp from "@/components/mobile/mobile-app";

const { status } = vi.hoisted(() => ({
	status: { paired: true, connected: true },
}));

vi.mock("@/lib/shell/notify", () => ({ notifyError: vi.fn() }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: String }) }));
vi.mock("@/components/mobile/hooks/use-bridge-status", () => ({
	useBridgeStatus: () => ({ status, setStatus: vi.fn(), pairPending: null }),
}));
vi.mock("@/components/mobile/hooks/use-mobile-agents", () => ({
	useMobileAgents: () => ({ agents: [] }),
}));
vi.mock("@/components/mobile/hooks/use-mobile-papers", () => ({
	useMobilePapers: () => ({ papers: [] }),
}));
vi.mock("@/components/mobile/hooks/use-pair-offer-links", () => ({
	usePairOfferLinks: vi.fn(),
}));
vi.mock("@/components/mobile/mobile-agent-page", () => ({
	MobileAgentPage: () => null,
}));
vi.mock("@/components/mobile/mobile-feed-page", () => ({
	MobileFeedPage: () => null,
	useMobileFeed: () => ({
		items: [],
		loading: false,
		error: null,
		refresh: vi.fn(),
	}),
}));
vi.mock("@/components/mobile/mobile-library-page", () => ({
	MobileLibraryPage: () => "Library content",
}));
vi.mock("@/components/mobile/mobile-reader-page", () => ({
	MobileReaderPage: () => null,
}));

const css = readFileSync("src/index.css", "utf8");

function renderMobileApp() {
	const container = document.createElement("div");
	container.innerHTML = renderToStaticMarkup(createElement(MobileApp));
	return container.querySelector<HTMLElement>(".mobile-shell");
}

afterEach(() => {
	status.paired = true;
	vi.unstubAllGlobals();
});

describe("mobile safe area", () => {
	it("reserves the full fixed header height before the library, only below md", () => {
		const shell = renderMobileApp();
		const main = shell?.querySelector("main");
		const header = main?.firstElementChild;
		const spacer = header?.nextElementSibling;
		const headerHeight = "h-(--mobile-header-height)";
		expect(css).toMatch(
			/--mobile-header-height:\s*calc\(var\(--spacing\) \* 16 \+ var\(--mobile-safe-top\)\)/,
		);
		expect(header?.tagName).toBe("HEADER");
		expect(Array.from(header?.classList ?? [])).toEqual(
			expect.arrayContaining([
				"fixed",
				headerHeight,
				"pt-(--mobile-safe-top)",
				"md:static",
				"md:h-auto",
				"md:min-h-16",
				"md:pt-0",
			]),
		);
		expect(Array.from(spacer?.classList ?? [])).toEqual(
			expect.arrayContaining([headerHeight, "md:hidden"]),
		);
		expect(spacer?.nextElementSibling?.textContent).toBe("Library content");
		expect(
			main?.parentElement?.classList.contains("md:pt-(--mobile-safe-top)"),
		).toBe(true);
		expect(
			main?.parentElement?.classList.contains("pb-(--mobile-safe-bottom)"),
		).toBe(true);
	});

	it.each([
		["Android WebView", "Android", true, true],
		["Android browser", "Android", false, false],
		["iOS WebView", "iPhone", true, false],
	])("assigns safe-area ownership for %s", (_label, ua, tauri, native) => {
		vi.stubGlobal("navigator", { userAgent: ua });
		if (tauri) vi.stubGlobal("__TAURI_INTERNALS__", {});

		const nativeRule = css.match(
			/\.mobile-shell\[data-native-safe-area\]\s*\{([^}]+)\}/,
		)?.[1];
		expect(renderMobileApp()?.hasAttribute("data-native-safe-area")).toBe(
			native,
		);
		for (const edge of ["top", "right", "bottom", "left"]) {
			expect(css).toContain(
				`--mobile-safe-${edge}: env(safe-area-inset-${edge}, 0px);`,
			);
			expect(nativeRule).toContain(`--mobile-safe-${edge}: 0px;`);
		}

		status.paired = false;
		expect(renderMobileApp()?.hasAttribute("data-native-safe-area")).toBe(
			native,
		);
	});
});
