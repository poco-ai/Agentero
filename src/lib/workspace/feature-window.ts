/**
 * Native singleton feature windows (Agent / Annotations).
 *
 * Policy: at most one surface per view. If a feature window is open, all open
 * intents focus that window and the main right-rail must not host
 * a second instance of the same view.
 *
 * Note: do not statically import `@/lib/shell/ui-store` — that store module is
 * read here; the opening actions that import this file live in
 * `ui-window-actions` (ui-window-actions → feature-window → ui-store).
 */

import { commands } from "@/generated/bindings";
import i18n from "@/i18n";
import { shouldScheduleAgentSessionHandoff } from "@/lib/agent/session-handoff";
import { callCommandResult } from "@/lib/platform/ipc";
import { notifyError } from "@/lib/platform/notify";
import { isTauri } from "@/lib/platform/tauri";
import type { FeatureViewType } from "@/lib/shell/ui-store";
import { getVaultPath } from "@/lib/vault/store";

export type { FeatureViewType };

const FEATURE_TAB_ORDER: FeatureViewType[] = ["agent", "annotations"];

function featureWindowTitle(view: FeatureViewType): string {
	switch (view) {
		case "agent":
			return i18n.t("app:windows.titleAgent");
		case "annotations":
			return i18n.t("app:windows.titleAnnotations");
	}
}

export function featureWindowLabel(view: FeatureViewType): string {
	return `feature-${view}`;
}

/**
 * Drop main-window *content* for a view that now lives in a singleton window
 * (avoids dual Agent panels, etc.). Does **not** collapse the right rail —
 * title-bar feature switcher buttons must stay available for other views.
 */
async function clearMainHostForFeature(
	view: FeatureViewType,
): Promise<boolean> {
	const ui = await import("@/lib/shell/ui-store");
	if (view === "agent" && agentHandoffIncomplete) return false;
	ui.setFeaturePoppedOut(view, true);
	return true;
}

/** Toggle native always-on-top pinning on the current window (used by floating Agent popout). */
export async function setCurrentWindowAlwaysOnTop(
	alwaysOnTop: boolean,
): Promise<boolean> {
	if (!isTauri()) return false;
	const res = await callCommandResult(() =>
		commands.windowSetAlwaysOnTop(alwaysOnTop),
	);
	if (res.status === "error") {
		notifyError(res.error.message);
		return false;
	}
	return res.data;
}

// A native window may exist before it owns any Agent sessions. Keep the
// source mounted after a failed transfer until a new window takes ownership.
let agentOpening: Promise<boolean> | undefined;
let agentHandoffIncomplete = false;

/** Reset incomplete-handoff latch when the Agent feature window closes. */
export function clearAgentHandoffIncomplete(): void {
	agentHandoffIncomplete = false;
}

/** Open or focus the singleton feature window for `view`. */
export function openFeatureWindow(view: FeatureViewType): Promise<boolean> {
	if (view !== "agent") return openOrFocusFeatureWindow(view);
	agentOpening ??= openOrFocusFeatureWindow(view).finally(() => {
		agentOpening = undefined;
	});
	return agentOpening;
}

async function openOrFocusFeatureWindow(
	view: FeatureViewType,
): Promise<boolean> {
	if (!isTauri()) {
		notifyError(i18n.t("app:windows.featureDesktopOnly"));
		return false;
	}
	let handoff: { delivered: Promise<boolean>; stop: () => void } | undefined;
	try {
		const { getActiveTabId, getTabs } = await import("@/lib/workspace/store");
		const activeId = getActiveTabId();
		const active = activeId
			? (getTabs().find((t) => t.id === activeId) ?? null)
			: null;
		const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
		let existingWin = await WebviewWindow.getByLabel(featureWindowLabel(view));
		if (view === "agent" && existingWin && agentHandoffIncomplete) {
			// A prior popout failed its session handoff and stayed open. Close it so
			// the user can retry cleanly instead of staying permanently wedged.
			const closed = await existingWin
				.close()
				.then(() => true)
				.catch(() => false);
			if (!closed) {
				notifyError(i18n.t("app:windows.agentMoveFailed"));
				return false;
			}
			agentHandoffIncomplete = false;
			existingWin = null;
		}
		const existed = existingWin != null;
		// Keep the main panel mounted and start listening
		// before the new webview can emit ready. An existing agent window is
		// not handed a snapshot.
		if (shouldScheduleAgentSessionHandoff(view, existed)) {
			const { beginAgentSessionHandoff } = await import(
				"@/lib/workspace/workspace-broadcast"
			);
			handoff = await beginAgentSessionHandoff(featureWindowLabel(view));
			agentHandoffIncomplete = true;
		}
		const res = await callCommandResult(() =>
			commands.featureWindowOpen(
				view,
				getVaultPath(),
				active?.path ?? null,
				active?.paperMeta?.title ?? null,
				featureWindowTitle(view),
			),
		);
		if (res.status === "error") {
			handoff?.stop();
			if (handoff) agentHandoffIncomplete = false;
			notifyError(res.error.message);
			return false;
		}
		if (handoff && !(await handoff.delivered)) {
			handoff.stop();
			// Close the unresponsive newly opened popout so the next attempt can
			// start fresh instead of wedging on `agentHandoffIncomplete`.
			const openedWin = await WebviewWindow.getByLabel(
				featureWindowLabel(view),
			).catch(() => null);
			const closed = openedWin
				? await openedWin
						.close()
						.then(() => true)
						.catch(() => false)
				: true;
			agentHandoffIncomplete = !closed;
			notifyError(i18n.t("app:windows.agentMoveFailed"));
			return false;
		}
		if (handoff) agentHandoffIncomplete = false;
		await clearMainHostForFeature(view);
		// Existing feature windows only get focused — re-broadcast so they follow.
		const { broadcastWorkspaceActive } = await import(
			"@/lib/workspace/workspace-broadcast"
		);
		broadcastWorkspaceActive({
			path: active?.path ?? null,
			vaultPath: getVaultPath(),
			paperTitle: active?.paperMeta?.title ?? null,
		});
		return true;
	} catch (e) {
		handoff?.stop();
		if (handoff) agentHandoffIncomplete = false;
		notifyError(String(e));
		return false;
	}
}

/**
 * Probe whether the singleton feature Webview exists and focus it.
 * Only clears `featurePoppedOut` when the label is confirmed missing — not on
 * transient focus/API errors (avoids opening a second rail instance).
 */
export async function focusFeatureWindow(
	view: FeatureViewType,
): Promise<boolean> {
	if (!isTauri()) return false;
	if (view === "agent") {
		await agentOpening;
	}
	let win: Awaited<
		ReturnType<
			typeof import("@tauri-apps/api/webviewWindow")["WebviewWindow"]["getByLabel"]
		>
	> = null;
	try {
		const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
		win = await WebviewWindow.getByLabel(featureWindowLabel(view));
	} catch {
		// Lookup failed — keep poppedOut flag; do not open a rail duplicate.
		return false;
	}
	if (!win) {
		if (view === "agent") agentHandoffIncomplete = false;
		const { setFeaturePoppedOut } = await import("@/lib/shell/ui-store");
		setFeaturePoppedOut(view, false);
		return false;
	}
	if (view === "agent" && agentHandoffIncomplete) return false;
	try {
		await win.setFocus();
		return await clearMainHostForFeature(view);
	} catch {
		// Window still exists; leave featurePoppedOut true.
		return false;
	}
}

export function isFeatureViewType(
	value: string | null | undefined,
): value is FeatureViewType {
	return FEATURE_TAB_ORDER.includes(value as FeatureViewType);
}

export function readFeatureWindowView(): FeatureViewType | null {
	try {
		const view = new URLSearchParams(window.location.search).get("view");
		return isFeatureViewType(view) ? view : null;
	} catch {
		return null;
	}
}
