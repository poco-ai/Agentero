import { onBackButtonPress } from "@tauri-apps/api/app";
import { useEffect } from "react";
import { errorText } from "@/lib/core/error";
import { notifyError } from "@/lib/platform/notify";
import { isTauri } from "@/lib/platform/tauri";
import { toSafeDisposer } from "@/lib/platform/tauri-events";
import {
	closeTopOverlay,
	isAnyOverlayOpen,
	subscribeOverlayStack,
} from "@/lib/shell/overlay-stack";

type RegisterBackListener = (handler: () => void) => Promise<() => void>;

const defaultRegister: RegisterBackListener = (handler) =>
	onBackButtonPress(handler).then((listener) => () => listener.unregister());

/**
 * Bind the Android system back button to the shared overlay stack only while
 * at least one layer is registered. When the stack becomes empty, unregister
 * so Tauri's `AppPlugin` disables its `OnBackPressedCallback` and Android
 * handles back natively (preserving predictive back on API 36+).
 */
export function syncAndroidBackWithOverlayStack(
	register: RegisterBackListener = defaultRegister,
	onError: (message: string) => void = (message) => notifyError(message),
): () => void {
	let stop: (() => void) | undefined;

	const update = () => {
		if (isAnyOverlayOpen()) {
			if (stop) return;
			let active = true;
			const dispose = toSafeDisposer(
				register(() => {
					if (active) closeTopOverlay();
				}),
			);
			const stopCurrent = () => {
				active = false;
				dispose();
			};
			stop = stopCurrent;
			void dispose.ready.catch((error) => {
				if (stop === stopCurrent) stop = undefined;
				if (active) onError(errorText(error));
			});
		} else if (stop) {
			stop();
			stop = undefined;
		}
	};

	const unsubscribe = subscribeOverlayStack(update);
	update();
	return () => {
		unsubscribe();
		stop?.();
		stop = undefined;
	};
}

/** Attach Android back-button handling for the mobile shell only. */
export function useAndroidBackSync(): void {
	useEffect(() => {
		if (!isTauri() || !/Android/.test(navigator.userAgent)) return;
		return syncAndroidBackWithOverlayStack();
	}, []);
}
