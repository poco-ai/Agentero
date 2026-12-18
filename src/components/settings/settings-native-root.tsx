import { useCallback, useEffect, useMemo, useState } from "react";
import type { SettingsSection } from "@/components/settings/types";
import { TrafficLightSpacer } from "@/components/shell/traffic-light-spacer";
import { WindowControls } from "@/components/shell/window-controls";
import { applyLocale } from "@/i18n";
import { commands, events } from "@/lib/core/bindings";
import { errorMessage, notifyError } from "@/lib/core/notify";
import { isMacOS, isTauri } from "@/lib/core/tauri";
import { listenWindowEventSafe } from "@/lib/core/tauri-events";
import {
	applyDocumentChrome,
	ensureSettingsLoaded,
	loadSettings,
	saveSettingsAsync,
	subscribeSettings,
} from "@/lib/settings";
import { applyExternalSettings } from "@/lib/settings/store";
import { closeCurrentWindow } from "@/lib/shell/close-window";
import { resolveShortcutId } from "@/lib/shell/shortcuts";
import { SettingsContent } from "./settings-content";

function readSearchParams() {
	const params = new URLSearchParams(window.location.search);
	const section = (params.get("section") ?? "general") as SettingsSection;
	const vaultPath = params.get("vault_path");
	return { section, vaultPath };
}

/**
 * Native Settings window chrome + content.
 *
 * Loaded by `main.tsx` when `?window=settings` is present. It does not mount
 * the full `App`, so the second webview stays lightweight.
 */
export function SettingsNativeRoot() {
	const [{ section, vaultPath }, setSearchParams] = useState(readSearchParams);
	const [settings, setSettings] = useState(loadSettings);
	const isMac = useMemo(() => isMacOS(), []);

	useEffect(() => {
		let cancelled = false;
		void ensureSettingsLoaded().then(() => {
			if (!cancelled) setSettings(loadSettings());
		});
		return () => {
			cancelled = true;
		};
	}, []);

	useEffect(() => {
		return subscribeSettings((next) => {
			setSettings(next);
		});
	}, []);

	// Mirror main-window chrome (scale + interface/mono fonts) so pickers preview live.
	useEffect(() => {
		applyDocumentChrome({
			uiScale: settings.uiScale,
			interfaceFontFamily: settings.interfaceFontFamily,
			monoFontFamily: settings.monoFontFamily,
		});
	}, [settings.uiScale, settings.interfaceFontFamily, settings.monoFontFamily]);

	// Settings webview does not mount `useAppBootstrap`; apply locale here so
	// Appearance → Language switches the settings UI immediately (Fix #437).
	useEffect(() => {
		const resolved = applyLocale(settings.locale);
		if (!isTauri()) return;
		void (async () => {
			try {
				await commands.setLocale(resolved);
			} catch {
				// Native menu keeps its previous locale; non-fatal.
			}
		})();
	}, [settings.locale]);

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (
				event.defaultPrevented ||
				document.querySelector("[data-shortcut-recording]")
			)
				return;
			const id = resolveShortcutId(event, { settingsOpen: true });
			if (id === "closeSheet" || id === "closeTab" || id === "settings") {
				event.preventDefault();
				closeCurrentWindow();
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, []);

	const handleSectionChange = useCallback((next: SettingsSection) => {
		setSearchParams((prev) => ({ ...prev, section: next }));
		const url = new URL(window.location.href);
		url.searchParams.set("section", next);
		window.history.replaceState(null, "", url.toString());
	}, []);

	useEffect(
		() =>
			listenWindowEventSafe(events.settingsSectionRequested, (next) => {
				handleSectionChange(next as SettingsSection);
			}),
		[handleSectionChange],
	);

	// The Settings window is a singleton: opening it from another Vault must
	// retarget the panes (sync binds per Vault) instead of keeping the first
	// opener's `vault_path`.
	const handleVaultChange = useCallback((next: string) => {
		const path = next.trim();
		if (!path) return;
		setSearchParams((prev) => ({ ...prev, vaultPath: path }));
		const url = new URL(window.location.href);
		url.searchParams.set("vault_path", path);
		window.history.replaceState(null, "", url.toString());
	}, []);

	useEffect(
		() =>
			listenWindowEventSafe(events.settingsVaultRequested, handleVaultChange),
		[handleVaultChange],
	);

	const handleChange = useCallback(async (next: typeof settings) => {
		const previous = loadSettings();
		setSettings(next);
		try {
			await saveSettingsAsync(next);
		} catch (e) {
			applyExternalSettings(previous);
			setSettings(previous);
			notifyError(errorMessage(e));
		}
	}, []);

	return (
		<div className="flex h-screen w-screen flex-col overflow-hidden bg-background">
			{/*
			  Window chrome: macOS reserves a drag strip for the native traffic
			  lights (Overlay title bar). Windows / Linux windows are frameless,
			  so the same strip hosts the app's caption buttons.
			*/}
			<header
				data-settings-titlebar
				data-tauri-drag-region="deep"
				className="flex h-8 shrink-0 items-center border-b border-sidebar-border/80 bg-sidebar/80 backdrop-blur-xl backdrop-saturate-150 select-none supports-backdrop-blur:bg-sidebar/65"
			>
				{isMac ? (
					/*
					  Traffic lights: x=14, three ~14px buttons + gaps → ends ~68px.
					  Keep the same reserved strip as the main title bar so the drag
					  region layout matches across windows (collapses in native
					  fullscreen, where the lights are hidden), then let the rest of
					  the header be draggable too.
					*/
					<TrafficLightSpacer />
				) : (
					<div className="w-2 shrink-0 self-stretch" data-tauri-drag-region />
				)}
				<div className="min-w-0 flex-1 self-stretch" data-tauri-drag-region />
				<WindowControls />
			</header>

			{/* Content */}
			<div className="flex min-h-0 flex-1">
				<SettingsContent
					section={section}
					onSectionChange={handleSectionChange}
					settings={settings}
					onChange={handleChange}
					vaultPath={vaultPath}
				/>
			</div>
		</div>
	);
}
