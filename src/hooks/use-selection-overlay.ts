import { useEffect, useSyncExternalStore } from "react";
import {
	acquireSelectionOverlay,
	isSelectionOverlayActive,
	subscribeSelectionOverlay,
} from "@/lib/workspace/selection-overlay";

/** Keep a floating selection overlay registered for the component's lifetime. */
export function useSelectionOverlayGuard(): void {
	useEffect(() => acquireSelectionOverlay(), []);
}

/** Reactive {@link isSelectionOverlayActive} for the workspace. */
export function useSelectionOverlayActive(): boolean {
	return useSyncExternalStore(
		subscribeSelectionOverlay,
		isSelectionOverlayActive,
		isSelectionOverlayActive,
	);
}
