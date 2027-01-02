/**
 * Shared settings-driven theme, native caption, document chrome (scale +
 * fonts), and locale sync. Mounted inside `<ThemeProvider>` for every window
 * mode so desktop-main, mobile, settings, feature, and doc webviews stay in
 * lockstep with Host `settings.json`.
 */

import { useTheme } from "next-themes";
import { useEffect } from "react";
import { useStore } from "zustand";
import { applyLocale } from "@/i18n";
import { applyDocumentChrome } from "@/lib/settings";
import { settingsStore } from "@/lib/settings/store";
import { applyNativeWindowTheme } from "@/lib/shell/native-window-theme";
import { applyUiTheme } from "@/lib/ui/theme";

export function WindowChromeSync(): null {
	const { setTheme } = useTheme();
	const theme = useStore(settingsStore, (s) => s.theme);
	const uiTheme = useStore(settingsStore, (s) => s.uiTheme);
	const uiScale = useStore(settingsStore, (s) => s.uiScale);
	const interfaceFontFamily = useStore(
		settingsStore,
		(s) => s.interfaceFontFamily,
	);
	const monoFontFamily = useStore(settingsStore, (s) => s.monoFontFamily);
	const locale = useStore(settingsStore, (s) => s.locale);

	useEffect(() => {
		setTheme(theme);
		applyNativeWindowTheme(theme);
	}, [theme, setTheme]);

	useEffect(() => {
		void applyUiTheme(uiTheme).catch((e) => {
			console.warn("[theme] failed to apply UI theme", e);
		});
	}, [uiTheme]);

	useEffect(() => {
		applyDocumentChrome({
			uiScale,
			interfaceFontFamily,
			monoFontFamily,
		});
	}, [uiScale, interfaceFontFamily, monoFontFamily]);

	useEffect(() => {
		applyLocale(locale);
	}, [locale]);

	return null;
}
