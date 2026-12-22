import type {
	EventCallback,
	EventTarget,
	UnlistenFn,
} from "@tauri-apps/api/event";
import {
	getCurrentWebviewWindow,
	type WebviewWindow,
} from "@tauri-apps/api/webviewWindow";
import { isTauri } from "@/lib/platform/tauri";

export type TauriEventHandler<T> = (payload: T) => void;

/** One generated specta event binding (`events.*` in `@/generated/bindings`). */
export type TypedEventBinding<T> = {
	listen: (cb: EventCallback<T>) => Promise<UnlistenFn>;
};

/**
 * Generated specta event binding that can also be scoped to a specific
 * `WebviewWindow` (`events.<name>(getCurrentWebviewWindow()).listen(...)`).
 */
export type ScopableTypedEventBinding<T> = TypedEventBinding<T> &
	((target: WebviewWindow) => TypedEventBinding<T>);

/** Generated specta event binding supporting targeted `emitTo`. */
export type TypedEmitToBinding<T> = {
	emitTo: (target: EventTarget | string, payload: T) => Promise<void>;
};

/**
 * Idempotent disposer returned by safe event subscription helpers.
 * `ready` resolves once the underlying Tauri listener is attached (or rejects
 * if subscribing failed) so callers with a listening barrier can await it
 * without bypassing safe disposal.
 */
export type SafeDisposer = (() => void) & {
	readonly ready: Promise<void>;
};

function noopDisposer(): SafeDisposer {
	return Object.assign(() => undefined, { ready: Promise.resolve() });
}

/**
 * Wrap a promise-returning subscribe so its disposer is safe to call at any
 * time, including before the subscribe resolves.
 *
 * Subscribing needs a round-trip, so the naive
 * `let off; void subscribe().then((o) => { off = o }); return () => off?.()`
 * shape leaks the listener forever whenever the caller disposes before that
 * round-trip lands — which StrictMode makes happen on every dev mount.
 * Chaining the disposer off the pending promise is always correct.
 */
export function toSafeDisposer(pending: Promise<() => void>): SafeDisposer {
	// Keep terminal branches so a failed subscribe never surfaces as an
	// unhandled rejection when nobody disposes or observes `.ready`.
	pending.catch(() => undefined);
	const ready = pending.then(() => undefined);
	ready.catch(() => undefined);
	let disposed = false;
	const dispose = () => {
		if (disposed) return;
		disposed = true;
		void pending.then((off) => off()).catch(() => undefined);
	};
	return Object.assign(dispose, { ready });
}

export function subscribeSafe<T>(
	start: (cb: EventCallback<T>) => Promise<UnlistenFn>,
	handler: TauriEventHandler<T>,
): SafeDisposer {
	if (!isTauri()) return noopDisposer();
	let active = true;
	let pending: Promise<UnlistenFn>;
	try {
		pending = start((e) => {
			if (active) handler(e.payload);
		});
	} catch (error) {
		pending = Promise.reject(error);
	}
	const inner = toSafeDisposer(pending);
	const dispose = () => {
		active = false;
		inner();
	};
	return Object.assign(dispose, { ready: inner.ready });
}

/** Subscribe to a typed specta event binding globally (`EventTarget::Any`). No-op outside the Tauri shell. */
export function listenEventSafe<T>(
	event: TypedEventBinding<T>,
	handler: TauriEventHandler<T>,
): SafeDisposer {
	return subscribeSafe((cb) => event.listen(cb), handler);
}

/**
 * Subscribe to a typed specta event binding scoped to the current webview
 * window (`EventTarget::WebviewWindow`). No-op outside the Tauri shell.
 */
export function listenWindowEventSafe<T>(
	event: ScopableTypedEventBinding<T>,
	handler: TauriEventHandler<T>,
): SafeDisposer {
	return subscribeSafe(
		(cb) => event(getCurrentWebviewWindow()).listen(cb),
		handler,
	);
}

/**
 * Emit a typed specta event to a specific window/webview label or `EventTarget`.
 * No-op outside the Tauri shell.
 */
export async function emitToWindowSafe<T>(
	event: TypedEmitToBinding<T>,
	target: EventTarget | string,
	payload: T,
): Promise<void> {
	if (!isTauri()) return;
	await event.emitTo(target, payload);
}

/** Emit a global Tauri wire event. No-op outside the Tauri shell; failures are non-fatal. */
export function broadcastSafe(event: string, payload?: unknown): void {
	if (!isTauri()) return;
	void (async () => {
		try {
			const { emit } = await import("@tauri-apps/api/event");
			await emit(event, payload);
		} catch {
			// non-fatal
		}
	})();
}
