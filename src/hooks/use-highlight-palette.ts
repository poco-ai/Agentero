import { useStore } from "zustand";
import {
	getHighlightPalette,
	type HighlightPalette,
} from "@/lib/pdf/highlight/palette";
import { settingsStore } from "@/lib/settings/store";

/** Active PDF highlight palette group from settings. */
export function useHighlightPalette(): HighlightPalette {
	const id = useStore(settingsStore, (state) => state.pdfHighlightPalette);
	return getHighlightPalette(id);
}
