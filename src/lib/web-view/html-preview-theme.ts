import { DEFAULT_UI_THEME, UI_THEME_STYLE_ID } from "@/lib/ui/theme";

/** Host -> sandboxed local HTML iframe theme payload message type. */
export const LOCAL_HTML_THEME_MESSAGE = "agentero:theme";

/** Sandboxed local HTML iframe -> host handshake request message type. */
export const LOCAL_HTML_THEME_REQUEST = "agentero:theme-request";

/**
 * Agentero root CSS custom properties forwarded to sandboxed local HTML previews.
 *
 * The frame runs under an opaque origin (`sandbox="allow-scripts"` without
 * `allow-same-origin`), so it cannot read parent stylesheets directly.
 */
export const LOCAL_HTML_THEME_TOKENS = [
	"--brand",
	"--primary",
	"--primary-foreground",
	"--background",
	"--foreground",
	"--card",
	"--card-foreground",
	"--secondary",
	"--secondary-foreground",
	"--muted",
	"--muted-foreground",
	"--accent",
	"--accent-foreground",
	"--border",
	"--ring",
	"--destructive",
	"--success",
	"--warning",
	"--radius",
] as const;

export type LocalHtmlThemeMode = "light" | "dark";

export type LocalHtmlThemeMessage = {
	type: typeof LOCAL_HTML_THEME_MESSAGE;
	/** Resolved appearance mode matching the active host document. */
	theme: LocalHtmlThemeMode;
	/** Active Agentero UI color theme id (`"default"` or preset name). */
	uiTheme: string;
	/** Computed CSS custom properties (`--*`) for the active Agentero theme. */
	vars: Record<string, string>;
};

export type ReadHostPreviewThemeOptions = {
	uiTheme?: string;
	resolvedTheme?: string;
	root?: HTMLElement;
	getComputedStyleFn?: (elt: Element) => CSSStyleDeclaration;
};

/**
 * Snapshot the host window's active appearance mode and theme CSS variables.
 *
 * When Agentero's built-in `"default"` theme is active (or a custom theme style
 * tag has not mounted yet), `--primary` is mapped to `--brand` so preview pages
 * receive the chromatic Agentero brand color rather than neutral chrome ink.
 */
export function readHostPreviewTheme(
	options: ReadHostPreviewThemeOptions = {},
): LocalHtmlThemeMessage {
	const uiTheme = options.uiTheme || DEFAULT_UI_THEME;
	const root =
		options.root ??
		(typeof document !== "undefined" ? document.documentElement : undefined);
	const theme: LocalHtmlThemeMode = root
		? root.classList.contains("dark")
			? "dark"
			: "light"
		: options.resolvedTheme === "dark"
			? "dark"
			: "light";

	const vars: Record<string, string> = {};
	const compute =
		options.getComputedStyleFn ??
		(typeof getComputedStyle === "function" ? getComputedStyle : undefined);

	if (root && compute) {
		const style = compute(root);
		for (const token of LOCAL_HTML_THEME_TOKENS) {
			const value = style.getPropertyValue(token).trim();
			if (value) {
				vars[token] = value;
			}
		}

		const hasCustomThemeStyle = Boolean(
			root.ownerDocument?.getElementById(UI_THEME_STYLE_ID),
		);
		if (
			(uiTheme === DEFAULT_UI_THEME || !hasCustomThemeStyle) &&
			vars["--brand"]
		) {
			vars["--primary"] = vars["--brand"];
		}
	}

	return {
		type: LOCAL_HTML_THEME_MESSAGE,
		theme,
		uiTheme,
		vars,
	};
}

export function isLocalHtmlThemeRequest(data: unknown): boolean {
	return (
		typeof data === "object" &&
		data !== null &&
		(data as { type?: unknown }).type === LOCAL_HTML_THEME_REQUEST
	);
}

/**
 * Post the current host theme snapshot into a sandboxed iframe.
 *
 * `targetOrigin` must be `"*"` because `sandbox="allow-scripts"` gives the
 * iframe an opaque `"null"` origin; only public theme CSS tokens are sent.
 */
export function postHostPreviewTheme(
	targetWindow: Window | null | undefined,
	message: LocalHtmlThemeMessage,
): boolean {
	if (!targetWindow) return false;
	try {
		targetWindow.postMessage(message, "*");
		return true;
	} catch {
		return false;
	}
}
