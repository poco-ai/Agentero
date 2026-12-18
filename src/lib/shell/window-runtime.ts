/**
 * Declarative window runtime descriptor for the 5 webview modes:
 * desktop-main, mobile, settings, feature, and doc.
 *
 * Centralizing mode resolution and capability flags here keeps `main.tsx`
 * free of scattered boolean guards and ensures mobile / popout windows never
 * accidentally inherit desktop-main boot steps or providers.
 */

import { isMobileApp } from "@/lib/platform/tauri";

export type WindowKind =
	| "desktop-main"
	| "mobile"
	| "settings"
	| "feature"
	| "doc";

export type WindowRuntime = {
	readonly kind: WindowKind;
	/** Restore LAST_VAULT_KEY into vaultStore on boot. */
	readonly needsVaultRestore: boolean;
	/** Load and sync desktop chrome layout (sidebars, rail widths). */
	readonly needsChromeLayout: boolean;
	/** Preload and restore per-window Dockview workspace layout. */
	readonly needsWorkspaceLayout: boolean;
	/** Mount PdfEngineHost outside StrictMode and load KaTeX styles. */
	readonly needsPdfEngine: boolean;
	/** Mount EditorDndProvider outside StrictMode (desktop editor DnD). */
	readonly needsEditorDnd: boolean;
	/** Wrap root in HintModeProvider at the main.tsx boundary (App.tsx mounts its own). */
	readonly needsHintMode: boolean;
	/** Run desktop-main startup services (updater, CLI sync). */
	readonly needsStartupServices: boolean;
	/** Mount SelectionChatPopover for text-selection ask actions. */
	readonly needsSelectionChat: boolean;
	/** Mount ChangelogHost for release notes dialogs. */
	readonly needsChangelog: boolean;
};

const WINDOW_RUNTIMES: Record<WindowKind, WindowRuntime> = {
	"desktop-main": {
		kind: "desktop-main",
		needsVaultRestore: true,
		needsChromeLayout: true,
		needsWorkspaceLayout: true,
		needsPdfEngine: true,
		needsEditorDnd: true,
		needsHintMode: false,
		needsStartupServices: true,
		needsSelectionChat: true,
		needsChangelog: true,
	},
	mobile: {
		kind: "mobile",
		needsVaultRestore: false,
		needsChromeLayout: false,
		needsWorkspaceLayout: false,
		needsPdfEngine: true,
		needsEditorDnd: false,
		needsHintMode: false,
		needsStartupServices: false,
		needsSelectionChat: false,
		needsChangelog: false,
	},
	settings: {
		kind: "settings",
		needsVaultRestore: false,
		needsChromeLayout: false,
		needsWorkspaceLayout: false,
		needsPdfEngine: false,
		needsEditorDnd: false,
		needsHintMode: true,
		needsStartupServices: false,
		needsSelectionChat: false,
		needsChangelog: true,
	},
	feature: {
		kind: "feature",
		needsVaultRestore: false,
		needsChromeLayout: false,
		needsWorkspaceLayout: false,
		needsPdfEngine: false,
		needsEditorDnd: false,
		needsHintMode: true,
		needsStartupServices: false,
		needsSelectionChat: true,
		needsChangelog: false,
	},
	doc: {
		kind: "doc",
		needsVaultRestore: false,
		needsChromeLayout: false,
		needsWorkspaceLayout: false,
		needsPdfEngine: true,
		needsEditorDnd: true,
		needsHintMode: true,
		needsStartupServices: false,
		needsSelectionChat: true,
		needsChangelog: false,
	},
};

export function resolveWindowKind(
	search: string = typeof window !== "undefined" ? window.location.search : "",
	mobile: boolean = isMobileApp(),
): WindowKind {
	const kind = new URLSearchParams(search).get("window");
	if (kind === "settings") return "settings";
	if (kind === "feature") return "feature";
	if (kind === "doc") return "doc";
	return mobile ? "mobile" : "desktop-main";
}

export function resolveWindowRuntime(
	search?: string,
	mobile?: boolean,
): WindowRuntime {
	return WINDOW_RUNTIMES[resolveWindowKind(search, mobile)];
}
