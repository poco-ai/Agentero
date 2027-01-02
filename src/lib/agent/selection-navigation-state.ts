import { createStore } from "zustand/vanilla";
import type { AgentSessionStoreApi } from "./agent-session-store";

export const selectionNavigationStore = createStore<{
	store?: AgentSessionStoreApi;
	messageId: string | null;
	tabId: string | null;
	nonce: number;
	onSettled?: (reached: boolean) => void;
}>(() => ({ messageId: null, tabId: null, nonce: 0 }));

/** Drop retained AgentSessionStoreApi and callback closure on vault switch. */
export function clearSelectionNavigationVaultState(): void {
	selectionNavigationStore.setState((state) => ({
		store: undefined,
		messageId: null,
		tabId: null,
		nonce: state.nonce,
		onSettled: undefined,
	}));
}
