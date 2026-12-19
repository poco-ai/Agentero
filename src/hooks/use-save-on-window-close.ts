import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect } from "react";

import { logger } from "@/lib/platform/logger";
import { isMobileApp, isTauri } from "@/lib/platform/tauri";
import { prepareLeave } from "@/lib/workspace/prepare-leave";

export function useSaveOnWindowClose() {
	useEffect(() => {
		if (!isTauri() || isMobileApp()) return;
		let closing = false;
		const listener = getCurrentWindow().onCloseRequested(async (event) => {
			if (closing) return event.preventDefault();
			closing = true;
			try {
				if (await prepareLeave({ reason: "close-window" })) return;
			} catch (error) {
				logger.warn("Window save failed", { error: String(error) });
			}
			closing = false;
			event.preventDefault();
		});
		void listener.catch((error) =>
			logger.warn("Could not register window save on close", {
				error: String(error),
			}),
		);
		return () => {
			void listener.then(
				(unlisten) => unlisten(),
				() => {},
			);
		};
	}, []);
}
