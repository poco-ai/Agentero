/**
 * Minimal Tier-1 host-action port so Tier-2 domain services (`update`,
 * `paper/openreview-download`) can ask the shell to open the Settings window
 * or show a shell-aware download error without importing `src/lib/shell/`.
 *
 * Registered explicitly during window bootstrap (`main.tsx`).
 */

import { notifyError } from "@/lib/platform/notify";

type OpenSettingsFn = (section?: string) => void;
type DownloadErrorFn = (
	message: string,
	error: unknown,
	description?: string,
) => void;

let openSettingsHandler: OpenSettingsFn | null = null;
let downloadErrorHandler: DownloadErrorFn | null = null;

export function registerOpenSettingsHandler(fn: OpenSettingsFn | null): void {
	openSettingsHandler = fn;
}

export function requestOpenSettingsWindow(section?: string): void {
	openSettingsHandler?.(section);
}

export function registerReleaseDownloadErrorHandler(
	fn: DownloadErrorFn | null,
): void {
	downloadErrorHandler = fn;
}

export function reportReleaseDownloadError(
	message: string,
	error: unknown,
	description?: string,
): void {
	if (downloadErrorHandler) {
		downloadErrorHandler(message, error, description);
		return;
	}
	notifyError(message, { description });
}
