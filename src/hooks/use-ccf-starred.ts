import { useStore } from "zustand";
import { type CcfStarredState, ccfStarredStore } from "@/lib/plaza/ccf-starred";

export function useCcfStarredStore<T>(
	selector: (state: CcfStarredState) => T,
): T {
	return useStore(ccfStarredStore, selector);
}
