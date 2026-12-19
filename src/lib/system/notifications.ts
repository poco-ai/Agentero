/**
 * OS-level notifications for work that finishes while Agentero is in the
 * background.
 *
 * In-app toasts stay the primary channel; this module only fires when the
 * user enabled Settings → General → System notifications and the current
 * window is unfocused. The toggle also asks for permission where the platform
 * has a real prompt; the app never prompts on its own.
 *
 * Every window can call this; callers that receive broadcast events (jobs,
 * updater) must nominate a single owning window themselves.
 *
 * Upstream macOS quirks — do not paper over them here:
 * - `tauri dev` runs unbundled, so tauri-plugin-notification sends as
 *   `com.apple.Terminal`; the banner icon/name are Terminal's until the app is
 *   packaged.
 * - Its desktop `request_permission` always reports granted and its
 *   `is_permission_granted` is always true, so enabling the setting cannot
 *   prompt, and a notification the user blocked looks allowed.
 * Both belong to tauri-plugin-notification / notify-rust, not to this app.
 */

import { logger } from "@/lib/platform/logger";
import { isTauri } from "@/lib/platform/tauri";
import { getSettings } from "@/lib/settings/store";

export type SystemNotificationInput = {
	title: string;
	body?: string;
	/** Collapses duplicates (e.g. the same job id) inside {@link DEDUPE_MS}. */
	key?: string;
};

/** Same event never notifies twice inside this window (replays, re-subscribes). */
const DEDUPE_MS = 5000;
/** Keep the dedupe map small; terminals are rare, so drop the oldest half. */
const MAX_KEYS = 256;
const lastSent = new Map<string, number>();

function dedupeKey(input: SystemNotificationInput): string {
	return input.key ?? `${input.title}\u0000${input.body ?? ""}`;
}

function isDuplicate(key: string, now: number): boolean {
	const previous = lastSent.get(key);
	if (previous !== undefined && now - previous < DEDUPE_MS) return true;
	lastSent.delete(key);
	lastSent.set(key, now);
	if (lastSent.size > MAX_KEYS) {
		for (const oldest of lastSent.keys()) {
			lastSent.delete(oldest);
			if (lastSent.size <= MAX_KEYS / 2) break;
		}
	}
	return false;
}

/** One line of at most `max` characters — notification bodies do not wrap. */
function oneLine(text: string | undefined, max = 180): string | undefined {
	const trimmed = text?.replace(/\s+/g, " ").trim();
	if (!trimmed) return undefined;
	return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

async function currentWindowIsFocused(): Promise<boolean> {
	try {
		const { getCurrentWindow } = await import("@tauri-apps/api/window");
		return await getCurrentWindow().isFocused();
	} catch (error) {
		logger.warn("system notification focus check failed", {
			error: String(error),
		});
		// Unknown focus means "assume the user is looking": stay quiet.
		return true;
	}
}

/**
 * Ask the OS whether Agentero may post notifications, prompting if needed.
 * Desktop permission is always granted (no system prompt); the call still
 * matters for the mobile webview builds.
 */
export async function requestSystemNotificationPermission(): Promise<boolean> {
	// Browser preview / tests have no OS notification surface.
	if (!isTauri()) return true;
	try {
		const { isPermissionGranted, requestPermission } = await import(
			"@tauri-apps/plugin-notification"
		);
		if (await isPermissionGranted()) return true;
		return (await requestPermission()) === "granted";
	} catch (error) {
		logger.warn("system notification permission request failed", {
			error: String(error),
		});
		return false;
	}
}

/**
 * Post one OS notification when the user enabled the setting and this window
 * is unfocused. Best-effort: failures never bubble into the caller's flow.
 */
export async function notifySystem(
	input: SystemNotificationInput,
): Promise<void> {
	if (!isTauri() || !getSettings().systemNotificationsEnabled) return;
	const body = oneLine(input.body);
	if (!input.title.trim()) return;
	if (isDuplicate(dedupeKey(input), Date.now())) return;
	if (await currentWindowIsFocused()) return;
	try {
		const { isPermissionGranted, sendNotification } = await import(
			"@tauri-apps/plugin-notification"
		);
		if (!(await isPermissionGranted())) return;
		sendNotification({
			title: oneLine(input.title) ?? input.title,
			body,
		});
	} catch (error) {
		logger.warn("system notification failed", { error: String(error) });
	}
}
