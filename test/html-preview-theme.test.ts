import { describe, expect, it, vi } from "vitest";
import { UI_THEME_STYLE_ID } from "@/lib/ui/theme";
import {
	isLocalHtmlThemeRequest,
	LOCAL_HTML_THEME_MESSAGE,
	LOCAL_HTML_THEME_REQUEST,
	postHostPreviewTheme,
	readHostPreviewTheme,
} from "@/lib/web-view/html-preview-theme";

function fakeStyle(values: Record<string, string>): CSSStyleDeclaration {
	return {
		getPropertyValue: (name: string) => values[name] ?? "",
	} as unknown as CSSStyleDeclaration;
}

function fakeRoot(opts: { dark?: boolean; hasCustomThemeStyle?: boolean }) {
	return {
		classList: {
			contains: (cls: string) => cls === "dark" && Boolean(opts.dark),
		},
		ownerDocument: {
			getElementById: (id: string) =>
				id === UI_THEME_STYLE_ID && opts.hasCustomThemeStyle ? {} : null,
		},
	} as unknown as HTMLElement;
}

describe("readHostPreviewTheme", () => {
	it("maps --primary to --brand when the default Agentero theme is active", () => {
		const msg = readHostPreviewTheme({
			uiTheme: "default",
			root: fakeRoot({ dark: false, hasCustomThemeStyle: false }),
			getComputedStyleFn: () =>
				fakeStyle({
					"--brand": "oklch(0.623 0.214 259.815)",
					"--primary": "oklch(0.25 0.012 260)",
					"--background": "oklch(0.995 0.002 260)",
					"--foreground": "oklch(0.21 0.008 260)",
				}),
		});

		expect(msg).toEqual({
			type: LOCAL_HTML_THEME_MESSAGE,
			theme: "light",
			uiTheme: "default",
			vars: {
				"--brand": "oklch(0.623 0.214 259.815)",
				"--primary": "oklch(0.623 0.214 259.815)",
				"--background": "oklch(0.995 0.002 260)",
				"--foreground": "oklch(0.21 0.008 260)",
			},
		});
	});

	it("preserves the custom tweakcn --primary when its stylesheet is mounted", () => {
		const msg = readHostPreviewTheme({
			uiTheme: "claude",
			root: fakeRoot({ dark: true, hasCustomThemeStyle: true }),
			getComputedStyleFn: () =>
				fakeStyle({
					"--brand": "oklch(0.707 0.165 254.624)",
					"--primary": "oklch(0.67 0.13 38.76)",
					"--background": "oklch(0.18 0.01 40)",
				}),
		});

		expect(msg.theme).toBe("dark");
		expect(msg.uiTheme).toBe("claude");
		expect(msg.vars["--brand"]).toBe("oklch(0.707 0.165 254.624)");
		expect(msg.vars["--primary"]).toBe("oklch(0.67 0.13 38.76)");
	});

	it("prefers the DOM dark class over a lagging resolvedTheme value", () => {
		const msg = readHostPreviewTheme({
			uiTheme: "default",
			resolvedTheme: "dark",
			root: fakeRoot({ dark: false, hasCustomThemeStyle: false }),
			getComputedStyleFn: () =>
				fakeStyle({
					"--brand": "oklch(0.623 0.214 259.815)",
				}),
		});

		expect(msg.theme).toBe("light");
	});
});

describe("isLocalHtmlThemeRequest & postHostPreviewTheme", () => {
	it("recognizes valid theme handshake requests only", () => {
		expect(isLocalHtmlThemeRequest({ type: LOCAL_HTML_THEME_REQUEST })).toBe(
			true,
		);
		expect(isLocalHtmlThemeRequest({ type: "other" })).toBe(false);
		expect(isLocalHtmlThemeRequest(null)).toBe(false);
		expect(isLocalHtmlThemeRequest("agentero:theme-request")).toBe(false);
	});

	it("posts to opaque-origin iframe windows with wildcard targetOrigin", () => {
		const postMessage = vi.fn();
		const target = { postMessage } as unknown as Window;
		const payload = readHostPreviewTheme({
			uiTheme: "default",
			root: fakeRoot({ dark: false }),
			getComputedStyleFn: () =>
				fakeStyle({ "--brand": "oklch(0.62 0.21 260)" }),
		});

		expect(postHostPreviewTheme(target, payload)).toBe(true);
		expect(postMessage).toHaveBeenCalledWith(payload, "*");
		expect(postHostPreviewTheme(null, payload)).toBe(false);
	});
});
