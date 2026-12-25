import { onBackButtonPress } from "@tauri-apps/api/app";
import { useLayoutEffect, useRef } from "react";
import { errorMessage, notifyError } from "@/lib/platform/notify";
import { isTauri } from "@/lib/platform/tauri";
import { toSafeDisposer } from "@/lib/platform/tauri-events";

// Tauri broadcasts back to every listener. Dispatch only to the last opened
// layer, and let Android handle back normally when the stack is empty.
const layers: Array<() => void> = [];
let stopListening: (() => void) | undefined;

function listen() {
	let active = true;
	const dispose = toSafeDisposer(
		onBackButtonPress(() => {
			if (active) layers.at(-1)?.();
		}).then((listener) => () => listener.unregister()),
	);
	void dispose.ready.catch((error) => {
		if (active) notifyError(errorMessage(error));
	});
	return () => {
		active = false;
		dispose();
	};
}

export function useAndroidBack(enabled: boolean, onBack: () => void) {
	const latest = useRef(onBack);
	useLayoutEffect(() => {
		latest.current = onBack;
	}, [onBack]);
	useLayoutEffect(() => {
		if (!enabled || !isTauri() || !/Android/.test(navigator.userAgent)) return;
		const handle = () => latest.current();
		layers.push(handle);
		stopListening ??= listen();
		return () => {
			layers.splice(layers.indexOf(handle), 1);
			if (!layers.length) {
				stopListening?.();
				stopListening = undefined;
			}
		};
	}, [enabled]);
}
