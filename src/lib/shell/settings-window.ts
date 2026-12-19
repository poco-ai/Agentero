/**
 * Native settings window control (single instance; `?window=settings` route).
 */

import { commands } from "@/generated/bindings";
import { callCommandResult } from "@/lib/platform/ipc";
import { notifyError } from "@/lib/platform/notify";
import { isTauri } from "@/lib/platform/tauri";
import { getVaultPath } from "@/lib/vault/store";
import { setSettingsOpenState, uiStore } from "./ui-store";

export function openSettingsWindow(section?: string): void {
	void tryOpenSettingsWindow(section);
}

export async function tryOpenSettingsWindow(
	section?: string,
): Promise<boolean> {
	if (!isTauri()) return false;
	try {
		const res = await callCommandResult(() =>
			commands.settingsWindowOpen(section ?? null, getVaultPath()),
		);
		if (res.status === "error") {
			notifyError(res.error.message);
			return false;
		}
		setSettingsOpenState(true);
		return true;
	} catch (e) {
		notifyError(String(e));
		return false;
	}
}

export function closeSettingsWindow(): void {
	if (!isTauri()) return;
	void (async () => {
		try {
			const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
			const win = await WebviewWindow.getByLabel("settings");
			await win?.close();
		} catch {
			// ignore
		}
	})();
}

export function toggleSettingsWindow(): void {
	if (uiStore.getState().settingsOpen) closeSettingsWindow();
	else openSettingsWindow();
}
