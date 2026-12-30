import { createStore } from "zustand/vanilla";
import type { AgentSessionStoreApi } from "./agent-session-store";

export const selectionNavigationStore = createStore<{
	store?: AgentSessionStoreApi;
	messageId: string | null;
	tabId: string | null;
	nonce: number;
	onSettled?: (reached: boolean) => void;
}>(() => ({ messageId: null, tabId: null, nonce: 0 }));
