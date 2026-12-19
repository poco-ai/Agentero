import { useEffect, useRef } from "react";
import {
	listenEventSafe,
	listenWindowEventSafe,
	type ScopableTypedEventBinding,
	type TauriEventHandler,
	type TypedEventBinding,
} from "@/lib/platform/tauri-events";

export type UseTauriEventOptions = {
	scope?: "window" | "global";
	onReady?: (ready: boolean) => void;
};

/**
 * Subscribe to a typed specta event binding (`events.*`) for the lifetime of
 * the component.
 *
 * Pass `{ scope: "window" }` for events targeted to the current webview window
 * (`emit_to(EventTarget::webview_window(...))`): binding happens inside the
 * effect so the stable `events.<name>` dependency never churns across renders.
 *
 * The handler is held in a ref, so an inline closure does not resubscribe on
 * every render — only a changed `event` binding or `scope` does.
 */
export function useTauriEvent<T>(
	event: ScopableTypedEventBinding<T>,
	handler: TauriEventHandler<T>,
	options: UseTauriEventOptions & { scope: "window" },
): void;
export function useTauriEvent<T>(
	event: TypedEventBinding<T>,
	handler: TauriEventHandler<T>,
	options?: { scope?: "global" },
): void;
export function useTauriEvent<T>(
	event: TypedEventBinding<T> | ScopableTypedEventBinding<T>,
	handler: TauriEventHandler<T>,
	options?: UseTauriEventOptions,
): void {
	const scope = options?.scope ?? "global";
	const onReady = options?.onReady;
	const handlerRef = useRef(handler);
	handlerRef.current = handler;
	useEffect(() => {
		const forward = (payload: T) => handlerRef.current(payload);
		if (scope === "window") {
			const dispose = listenWindowEventSafe(
				event as ScopableTypedEventBinding<T>,
				forward,
			);
			if (!onReady) return dispose;
			let active = true;
			void dispose.ready.then(
				() => {
					if (active) onReady(true);
				},
				() => {
					if (active) onReady(false);
				},
			);
			return () => {
				active = false;
				dispose();
				onReady(false);
			};
		}
		return listenEventSafe(event, forward);
	}, [event, scope, onReady]);
}
