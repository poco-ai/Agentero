/**
 * Kick the Host layout-model download job when the model is still missing.
 * The JobCenter dedupes with the startup-enqueued `modelDownload` job; the
 * tasks-panel projection shows progress and cancellation.
 */
import { useEffect } from "react";
import { prefetchLayoutModel } from "@/lib/pdf/layout/model";
import { isTauri } from "@/lib/platform/tauri";

export function useLayoutModelPrefetch(): void {
	useEffect(() => {
		if (!isTauri()) return;
		prefetchLayoutModel();
	}, []);
}
