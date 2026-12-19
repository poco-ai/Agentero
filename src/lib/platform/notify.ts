/**
 * Tier-1 Notification Port (zero UI/React/Sonner dependencies).
 *
 * The composition root (`src/main.tsx`) wires the concrete toast sink
 * (`sonner`) once at startup via {@link registerNotifySink}. Domain modules
 * in `src/lib/**` call these helpers without importing any UI library.
 */

import {
	BACKGROUND_TASK_CANCELLED_MESSAGE,
	errorMessage,
} from "@/lib/core/error";

export { errorMessage };

export type NotifyOptions = {
	/** Optional secondary line under the title. */
	description?: string;
	/** Stable id collapses duplicates (same id replaces the previous toast). */
	id?: string | number;
	/** Auto-dismiss ms; default 7s for errors. */
	duration?: number;
	/** Optional inline action (e.g. "Open settings" on a config error). */
	action?: { label: string; onClick: () => void };
};

export type UndoOptions = {
	actionLabel: string;
	onAction: () => void;
	/** Auto-dismiss ms; default 8s so the action stays reachable. */
	duration?: number;
};

export type ActionOptions = NotifyOptions & {
	actionLabel: string;
	onAction: () => void;
};

export type ReminderOptions = {
	description?: string;
	/** Stable id collapses duplicates (same id replaces the previous toast). */
	id?: string | number;
	/** Auto-dismiss ms; default 20s so both buttons stay reachable. */
	duration?: number;
	/** Primary action (e.g. "Open settings"). */
	actionLabel: string;
	onAction: () => void;
	/** Optional secondary action (e.g. "Don't remind again"). */
	dismissLabel?: string;
	onDismiss?: () => void;
};

export type NotifyToastKind =
	| "error"
	| "warning"
	| "success"
	| "info"
	| "neutral";

export type NotifySinkPayload = {
	kind: NotifyToastKind;
	message: string;
	description?: string;
	id?: string | number;
	duration?: number;
	action?: { label: string; onClick: () => void };
	cancel?: { label: string; onClick: () => void };
	classNames?: { toast?: string };
};

export type NotifySink = {
	show: (payload: NotifySinkPayload) => string | number;
	dismiss: (id?: string | number) => void;
};

let activeSink: NotifySink | null = null;

/** Register the UI toast presenter (called once in `src/main.tsx`). */
export function registerNotifySink(sink: NotifySink | null): void {
	activeSink = sink;
}

function emit(payload: NotifySinkPayload): string | number {
	return activeSink ? activeSink.show(payload) : "";
}

/** Dismiss an active notification by id (or all notifications when omitted). */
export function dismissNotify(id?: string | number): void {
	activeSink?.dismiss(id);
}

/** Show an error toast in the top-right stack. */
export function notifyError(
	message: string,
	opts: NotifyOptions = {},
): string | number {
	const text = message?.trim();
	if (!text) return "";
	// User-initiated cancel is not an error — do not toast.
	if (text === BACKGROUND_TASK_CANCELLED_MESSAGE) return "";
	reportNetworkFailureIfLikely(text, opts.description);
	return emit({
		kind: "error",
		message: text,
		description: opts.description,
		id: opts.id,
		// Keep the action reachable much longer than a plain error toast, so the
		// user has time to click through to the settings fix.
		duration: opts.duration ?? (opts.action ? 20_000 : 7000),
		action: opts.action,
	});
}

/** Warning / soft failure (e.g. import partial success with warnings). */
export function notifyWarning(
	message: string,
	opts: NotifyOptions = {},
): string | number {
	const text = message?.trim();
	if (!text) return "";
	reportNetworkFailureIfLikely(text, opts.description);
	return emit({
		kind: "warning",
		message: text,
		description: opts.description,
		id: opts.id,
		duration: opts.duration ?? (opts.action ? 20_000 : 6000),
		action: opts.action,
	});
}

/** Brief success feedback (optional; keep rare per UI simplicity rules). */
export function notifySuccess(
	message: string,
	opts: NotifyOptions = {},
): string | number {
	const text = message?.trim();
	if (!text) return "";
	return emit({
		kind: "success",
		message: text,
		description: opts.description,
		id: opts.id,
		duration: opts.duration ?? 3500,
	});
}

/** Informational toast (replaces direct `toast.info` calls in `src/lib/`). */
export function notifyInfo(
	message: string,
	opts: NotifyOptions = {},
): string | number {
	const text = message?.trim();
	if (!text) return "";
	return emit({
		kind: "info",
		message: text,
		description: opts.description,
		id: opts.id,
		duration: opts.duration,
		action: opts.action,
	});
}

/** Neutral toast with an inline action (e.g. "Deleted N · Undo"). */
export function notifyUndo(
	message: string,
	{ actionLabel, onAction, duration }: UndoOptions,
): string | number {
	const text = message?.trim();
	if (!text) return "";
	return emit({
		kind: "neutral",
		message: text,
		duration: duration ?? 8000,
		action: { label: actionLabel, onClick: onAction },
	});
}

/** Neutral notice with an explicit action, for non-destructive workflows. */
export function notifyAction(
	message: string,
	{ actionLabel, onAction, description, id, duration }: ActionOptions,
): string | number {
	const text = message?.trim();
	if (!text) return "";
	return emit({
		kind: "neutral",
		message: text,
		description,
		id,
		duration: duration ?? 12_000,
		action: { label: actionLabel, onClick: onAction },
	});
}

/**
 * Periodic config reminder with up to two choices: jump to the fix, and
 * optionally stop showing it.
 */
export function notifyReminder(
	message: string,
	{
		description,
		id,
		duration,
		actionLabel,
		onAction,
		dismissLabel,
		onDismiss,
	}: ReminderOptions,
): string | number {
	const text = message?.trim();
	if (!text) return "";
	const cancel =
		dismissLabel && onDismiss
			? { label: dismissLabel, onClick: onDismiss }
			: undefined;
	return emit({
		kind: "neutral",
		message: text,
		description,
		id,
		duration: duration ?? 20_000,
		action: { label: actionLabel, onClick: onAction },
		cancel,
		// Stack the actions below the text instead of Sonner's default inline row
		// (see `cn-reminder-toast` in index.css).
		classNames: { toast: "cn-reminder-toast" },
	});
}

/**
 * Network-ish failure text (Host errors are English; UI messages pass through).
 * Kept narrow so the proxy reminder only fires on real connectivity failures.
 */
const NETWORK_FAILURE_RE =
	/timed?\s*out|timeout|dns|name resolution|resolve host|connection (refused|reset|closed|aborted)|connect(ion)? (error|failed)|network (is )?unreachable|failed to (connect|fetch|resolve)|unreachable|\btls\b|handshake|certificate|\bproxy\b/i;

export function isLikelyNetworkFailure(message: string): boolean {
	return NETWORK_FAILURE_RE.test(message);
}

/**
 * Registered by the main window (`useConfigReminders`) to surface the proxy
 * reminder. Kept as a setter so this funnel stays a leaf.
 */
let networkFailureReporter: (() => void) | null = null;

export function setNetworkFailureReporter(fn: (() => void) | null): void {
	networkFailureReporter = fn;
}

function reportNetworkFailureIfLikely(
	message: string,
	description?: string,
): void {
	if (!isLikelyNetworkFailure(`${message} ${description ?? ""}`)) return;
	networkFailureReporter?.();
}
