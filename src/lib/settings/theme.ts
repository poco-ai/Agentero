import tweakcnManifest from "@/themes/tweakcn-manifest.json";

/**
 * Bundled tweakcn UI theme presets (colors + radius only; fonts/shadows are
 * intentionally excluded so Appearance font stacks stay intact).
 * Full theme data is loaded on-demand from `@/themes/tweakcn-themes.json`;
 * the manifest only contains the metadata needed for the settings dropdown.
 *
 * `tweakcn-themes.json` is checked-in source data; the upstream fetch script
 * was removed, so palette fixes belong in the file itself.
 */
export type UiThemeMeta = {
	name: string;
	title: string;
};

export type UiThemeDef = UiThemeMeta & {
	light: Record<string, string>;
	dark: Record<string, string>;
};

export const UI_THEMES = tweakcnManifest as UiThemeMeta[];

/** Built-in look from index.css — no variable overrides injected. */
export const DEFAULT_UI_THEME = "default";

export function isKnownUiTheme(name: unknown): name is string {
	return (
		name === DEFAULT_UI_THEME ||
		(typeof name === "string" && UI_THEMES.some((t) => t.name === name))
	);
}
