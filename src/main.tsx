import { ThemeProvider } from "next-themes";
import React from "react";
import ReactDOM from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import i18n, { applyLocale } from "@/app/bootstrap/i18n";
import { initNotifySink } from "@/app/bootstrap/notify-sink";
import {
	ChangelogHost,
	openChangelog,
} from "@/components/shell/changelog-host";
import { WindowChromeSync } from "@/components/shell/window-chrome-sync";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { commands } from "@/generated/bindings";
import { startComposerQuickActionsSync } from "@/lib/agent/composer-quick-actions";
import { errorText } from "@/lib/core/error";
import { startGraphNodeStyleSync } from "@/lib/graph/node-style";
import {
	ensureChromeLayoutLoaded,
	initChromeLayoutSync,
	installLayoutFlushListeners,
	preloadWorkspaceLayout,
} from "@/lib/layout";
import {
	registerOpenSettingsHandler,
	registerReleaseDownloadErrorHandler,
} from "@/lib/platform/host-actions";
import { fireCommand } from "@/lib/platform/ipc";
import { initLogger, logger } from "@/lib/platform/logger";
import { notifyError, notifyReminder } from "@/lib/platform/notify";
import { perfActive, perfEmit } from "@/lib/platform/perf";
import { initAutoHideScrollbars } from "@/lib/platform/scrollbars";
import { isMobileApp, isTauri } from "@/lib/platform/tauri";
import { currentWindowLabel } from "@/lib/platform/window-label";
import { startCcfStarredSync } from "@/lib/plaza/ccf-starred";
import {
	applyDocumentChrome,
	ensureSettingsLoaded,
	initSettingsSync,
	loadSettings,
} from "@/lib/settings";
import { initSettingsStore } from "@/lib/settings/store";
import { notifyReleaseDownloadError } from "@/lib/shell/download-error";
import { applyNativeWindowTheme } from "@/lib/shell/native-window-theme";
import { openSettingsWindow } from "@/lib/shell/settings-window";
import { startSidebarLauncherPinsSync } from "@/lib/shell/sidebar-launcher-pins";
import { startUiChromeSync } from "@/lib/shell/ui-store";
import {
	resolveWindowRuntime,
	type WindowKind,
} from "@/lib/shell/window-runtime";
import { notifySystem } from "@/lib/system/notifications";
import { startSoundUnlock } from "@/lib/ui/sound";
import { applyUiTheme } from "@/lib/ui/theme";
import { getVaultPath, initVaultStore } from "@/lib/vault/store";

import "./index.css";

/**
 * WebKit and Chromium report a ResizeObserver settling pass as a window
 * `error`, but nothing in the app threw: notifications that arrived mid-frame
 * were dropped and are re-delivered on the next one. Any panel whose box moves
 * during a CSS transition (rail slide, dock sash) produces it, and the event
 * carries no filename or stack (`:0:0`), so logging it as an ERROR only fills
 * the log with lines nobody can act on. Suspect a genuine layout oscillation
 * instead: observe the element with a wrapped callback and log its box.
 */
const RESIZE_OBSERVER_NOISE =
	/^ResizeObserver loop (completed with undelivered notifications|limit exceeded)\.?(\s|$)/;

window.addEventListener("error", (e) => {
	if (RESIZE_OBSERVER_NOISE.test(e.message)) return;
	const location = e.filename ? ` at ${e.filename}:${e.lineno}:${e.colno}` : "";
	logger.error(`[window.error] ${e.message}${location}`);
});
window.addEventListener("unhandledrejection", (e) => {
	const reason =
		e.reason instanceof Error
			? e.reason.stack || e.reason.message
			: String(e.reason);
	logger.error(`[unhandledrejection] ${reason}`);
});

const searchParams = new URLSearchParams(window.location.search);
const runtime = resolveWindowRuntime(window.location.search);

// `performance.now()` is measured from navigation start, so these numbers cover
// index.html + main.tsx module loading too, not just the boot chain. `boot` is a
// serial await chain and in dev every step is a module request, so a slow window
// needs per-stage numbers to be actionable rather than guesswork.
const bootElapsed = () => Math.round(performance.now());
let bootMark = 0;
function bootStage(name: string) {
	const now = bootElapsed();
	logger.info(`boot stage=${name} ms=${now}`);
	perfEmit(`boot.${name}`, (now - bootMark) * 1000);
	bootMark = now;
}

function windowLogTag(kind: WindowKind): string {
	return kind === "desktop-main" ? "main" : kind;
}

async function loadRootComponent(
	kind: WindowKind,
): Promise<React.ComponentType> {
	switch (kind) {
		case "settings": {
			// Load the shell and the pane for the requested section together: the pane
			// is behind `lazy()`, so leaving it until after render would stall the
			// window right when it first looks interactive.
			const [{ SettingsNativeRoot }] = await Promise.all([
				import("@/components/settings/settings-native-root"),
				import("@/components/settings/settings-content").then((m) =>
					m.preloadSettingsPane(searchParams.get("section") ?? "general"),
				),
			]);
			return SettingsNativeRoot;
		}
		case "feature": {
			const { FeatureWindowRoot } = await import(
				"@/components/shell/feature-window-root"
			);
			return FeatureWindowRoot;
		}
		case "doc": {
			const { DocWindowRoot } = await import(
				"@/components/shell/doc-window-root"
			);
			return DocWindowRoot;
		}
		case "mobile": {
			const { default: MobileApp } = await import(
				"./components/mobile/mobile-app"
			);
			return MobileApp;
		}
		case "desktop-main": {
			const { default: App } = await import("./App");
			return App;
		}
	}
}

initNotifySink();
registerOpenSettingsHandler(openSettingsWindow);
registerReleaseDownloadErrorHandler(notifyReleaseDownloadError);

async function boot() {
	void initLogger();
	logger.info("op start frontend_boot");
	bootStage("entry");

	if (runtime.needsVaultRestore) {
		initVaultStore();
	}
	const initialVault = runtime.needsWorkspaceLayout ? getVaultPath() : null;

	// Host XDG settings.json + layout chrome + initial vault workspace in parallel.
	await Promise.all([
		ensureSettingsLoaded(),
		runtime.needsChromeLayout
			? ensureChromeLayoutLoaded(window.innerWidth)
			: Promise.resolve(),
		initialVault
			? preloadWorkspaceLayout(initialVault, {
					label: currentWindowLabel(),
					fresh: searchParams.get("fresh") === "1",
				})
			: Promise.resolve(),
	]);
	// Every window must hydrate the React mirror before it can patch settings.
	initSettingsStore();
	bootStage("settings");
	initSettingsSync();
	startSoundUnlock();
	startComposerQuickActionsSync();
	startSidebarLauncherPinsSync();
	startGraphNodeStyleSync();
	startCcfStarredSync();
	if (runtime.needsChromeLayout) {
		initChromeLayoutSync();
		startUiChromeSync();
		installLayoutFlushListeners();
	}
	const initialSettings = loadSettings();
	// Apply native caption, scale/fonts, UI theme, and locale before first paint
	// so no window flashes defaults; `<WindowChromeSync />` keeps later changes in sync.
	applyNativeWindowTheme(initialSettings.theme);
	applyDocumentChrome({
		uiScale: initialSettings.uiScale,
		interfaceFontFamily: initialSettings.interfaceFontFamily,
		monoFontFamily: initialSettings.monoFontFamily,
	});
	await applyUiTheme(initialSettings.uiTheme).catch((e) => {
		console.warn("[theme] failed to apply initial UI theme", e);
	});
	bootStage("theme");
	initAutoHideScrollbars();
	const resolvedLocale = applyLocale(initialSettings.locale);
	if (isTauri() && currentWindowLabel() === "main") {
		void fireCommand(() => commands.setLocale(resolvedLocale), "setLocale");
	}
	bootStage("i18n");

	// Lazy-load the mode's root and only the heavyweight providers it needs:
	// settings/feature windows never pay for PDFium; settings never pays for KaTeX;
	// mobile skips desktop EditorDndProvider, ChangelogHost, and SelectionChatPopover.
	const needsKatexSetup = runtime.needsPdfEngine || runtime.kind === "feature";
	const needsWorkspaceStore =
		runtime.needsWorkspaceLayout ||
		runtime.kind === "doc" ||
		runtime.kind === "feature";
	const [
		RootComponent,
		PdfEngineHost,
		EditorDndProvider,
		SelectionChatPopover,
		workspaceStoreMod,
	] = await Promise.all([
		loadRootComponent(runtime.kind),
		runtime.needsPdfEngine
			? Promise.all([
					import("@/components/viewer/pdf/engine-provider"),
					import("katex/dist/katex.min.css"),
					import("@/lib/math/katex-setup"),
				]).then(([m]) => m.PdfEngineHost)
			: needsKatexSetup
				? import("@/lib/math/katex-setup").then(() => null)
				: Promise.resolve(null),
		runtime.needsEditorDnd
			? import("@/components/editor/plugins/dnd-kit").then(
					(m) => m.EditorDndProvider,
				)
			: Promise.resolve(null),
		runtime.needsSelectionChat
			? import("@/components/selection/selection-chat-popover").then(
					(m) => m.SelectionChatPopover,
				)
			: Promise.resolve(null),
		needsWorkspaceStore
			? import("@/lib/workspace/store")
			: Promise.resolve(null),
	]);
	bootStage(`${runtime.kind}-module`);

	if (workspaceStoreMod) {
		if (runtime.needsWorkspaceLayout) {
			workspaceStoreMod.initWorkspaceStore();
		} else {
			workspaceStoreMod.initWorkspaceStore({ restoreLayout: false });
		}
	}

	const root = document.getElementById("root") as HTMLElement;
	let tree: React.ReactNode = (
		<React.StrictMode>
			<I18nextProvider i18n={i18n}>
				<ThemeProvider attribute="class" defaultTheme="system" enableSystem>
					<WindowChromeSync />
					<TooltipProvider delayDuration={300}>
						<RootComponent />
						{runtime.needsChangelog ? <ChangelogHost /> : null}
						{SelectionChatPopover ? <SelectionChatPopover /> : null}
						{/* Global error / notice stack (top-right); use notifyError from @/lib/notify */}
						<Toaster />
					</TooltipProvider>
				</ThemeProvider>
			</I18nextProvider>
		</React.StrictMode>
	);

	// HTML5Backend cannot remount under StrictMode — drag sources go dead.
	if (EditorDndProvider) {
		tree = <EditorDndProvider>{tree}</EditorDndProvider>;
	}
	// Keep the PDF engine host outside StrictMode so dev effect replay cannot
	// initialize a second PDFium instance.
	if (PdfEngineHost) {
		tree = <PdfEngineHost>{tree}</PdfEngineHost>;
	}

	ReactDOM.createRoot(root).render(tree);

	const tag = windowLogTag(runtime.kind);
	logger.info(
		`op end frontend_boot ok=true duration_ms=${bootElapsed()} window=${tag}`,
	);
	if (runtime.kind === "desktop-main") {
		perfEmit("frontend_boot", bootElapsed() * 1000, true, "window=main");
	}
	if (!runtime.needsStartupServices || perfActive()) return;
	void checkForStartupUpdate();
	// Install the same-version CLI, or re-align it after a GUI-only update.
	void syncCliAtStartup();
	// Layout model download is a Host background task; App mounts
	// `useLayoutModelPrefetch` to surface it in the tasks panel.
}

/** A single main window owns the background update notification. */
async function checkForStartupUpdate(): Promise<void> {
	if (!isTauri() || isMobileApp()) return;
	try {
		const { getCurrentWindow } = await import("@tauri-apps/api/window");
		if (getCurrentWindow().label !== "main") return;
		if (!import.meta.env.DEV) {
			void import("@/lib/update/changelog").then(({ refreshChangelog }) =>
				refreshChangelog(),
			);
		}
		const { checkForUpdate, installAvailableUpdate } = await import(
			"@/lib/update"
		);
		const update = await checkForUpdate({ retryOnTimeout: true });
		const version = update.availableVersion;
		if (update.phase !== "available" || !version) return;
		notifyReminder(
			i18n.t("settings:about.update.toastTitle", {
				version,
			}),
			{
				id: "app-update-available",
				description: i18n.t("settings:about.update.toastDescription"),
				dismissLabel: i18n.t("settings:about.update.releaseNotes"),
				onDismiss: () => openChangelog({ kind: "release", version }),
				actionLabel: i18n.t("settings:about.update.downloadInstall"),
				onAction: () => {
					void installAvailableUpdate();
				},
			},
		);
		void notifySystem({
			title: i18n.t("settings:about.update.toastTitle", { version }),
			body: i18n.t("settings:about.update.toastDescription"),
			key: `update:${version}`,
		});
	} catch (error) {
		logger.warn("op end updater_startup_check ok=false", {
			error: errorText(error),
		});
	}
}

/**
 * Install the same-version CLI on startup, or refresh it after a GUI update.
 * The Host preserves an explicit uninstall. Best-effort, silent on success.
 */
async function syncCliAtStartup(): Promise<void> {
	if (!isTauri() || isMobileApp()) return;
	try {
		const { getCurrentWindow } = await import("@tauri-apps/api/window");
		if (getCurrentWindow().label !== "main") return;
		const { syncCliWithApp } = await import("@/lib/cli/api");
		// The updater publishes the desktop package and separate CLI archive
		// independently. A just-relaunched app can reach the new desktop build
		// before its matching CLI asset is downloadable, so retry installation.
		for (const delayMs of [0, 15_000, 60_000]) {
			if (delayMs > 0) {
				await new Promise<void>((resolve) => {
					window.setTimeout(resolve, delayMs);
				});
			}
			const outcome = await syncCliWithApp();
			if (outcome !== "failed") return;
		}
		notifyError(i18n.t("settings:about.cli.syncFailed"));
	} catch (error) {
		logger.warn("op end cli_sync ok=false", {
			error: errorText(error),
		});
	}
}

void boot().catch((e) => {
	// A failed boot used to leave an empty <body> with no key handlers, so the
	// window (especially the separate Settings webview) looked blank and could
	// not be dismissed from the keyboard. Surface the error and wire Esc/⌘W so
	// the window is always closable.
	console.error("[boot] failed", e);
	const root = document.getElementById("root");
	if (root) {
		root.textContent = `Failed to start: ${errorText(e)}`;
		root.setAttribute(
			"style",
			"padding:24px;font:13px system-ui;white-space:pre-wrap;",
		);
	}
	window.addEventListener("keydown", (event) => {
		const quit =
			event.key === "Escape" ||
			((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "w");
		if (!quit) return;
		void import("@tauri-apps/api/window")
			.then(({ getCurrentWindow }) => getCurrentWindow().close())
			.catch(() => undefined);
	});
});
