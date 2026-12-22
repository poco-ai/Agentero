import { useStore } from "zustand";
import { settingsStore } from "@/lib/settings/store";

/**
 * React hook that tracks the current `uiScale` without re-rendering on other
 * settings changes. Useful for scale-aware virtualized lists.
 */
export function useUiScale(): number {
	return useStore(settingsStore, (s) => s.uiScale);
}
