import { useStore } from "zustand";
import {
	type TexLiveStatusState,
	texLiveStatusStore,
} from "@/lib/tex-live/status";

export function useTexLiveStatusStore<T>(
	selector: (state: TexLiveStatusState) => T,
): T {
	return useStore(texLiveStatusStore, selector);
}
