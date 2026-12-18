import { useStore } from "zustand";
import { type LabState, labStore } from "@/lib/experiments/lab-store";

export function useLabStore<T>(selector: (state: LabState) => T): T {
	return useStore(labStore, selector);
}
