/**
 * Mount a scope from the agent store registry and release it on unmount.
 * The store itself outlives a cross-dock re-mount by a short grace period,
 * so moving a conversation between the rail and the main workspace keeps its
 * transcript and running turn.
 */

import { createContext, useContext, useEffect } from "react";
import { useStore } from "zustand";
import {
	agentScopeFor,
	releaseAgentScope,
	retainAgentScope,
} from "@/lib/agent/agent-scope-registry";
import {
	type AgentSessionScope,
	type AgentSessionStore,
	type AgentSessionStoreApi,
	agentSessionStore,
	EMPTY_CHAT_LINES,
	getActiveLines,
} from "@/lib/agent/agent-session-store";
import type { ChatLine } from "@/lib/agent/chat-state";

const DEFAULT_SCOPE: AgentSessionScope = {
	store: agentSessionStore,
	scopeId: null,
};

export const AgentSessionScopeContext =
	createContext<AgentSessionScope>(DEFAULT_SCOPE);

export function useAgentScope(scopeId: string | null): AgentSessionScope {
	const scope = agentScopeFor(scopeId);
	useEffect(() => {
		retainAgentScope(scopeId);
		return () => releaseAgentScope(scopeId);
	}, [scopeId]);
	return scope;
}

export function useAgentSessionScope(): AgentSessionScope {
	return useContext(AgentSessionScopeContext);
}

/** Store of the surrounding chat surface (rail by default). */
export function useAgentSessionStoreApi(): AgentSessionStoreApi {
	return useContext(AgentSessionScopeContext).store;
}

export function useAgentSessionStore<T>(
	selector: (s: AgentSessionStore) => T,
): T {
	return useStore(useAgentSessionStoreApi(), selector);
}

/** Active transcript — derived from sessions[activeTabId].lines (or draft). */
export function useActiveChatLines(enabled = true): ChatLine[] {
	return useAgentSessionStore((s) =>
		enabled
			? getActiveLines(s.sessions, s.activeTabId, s.draftLines)
			: EMPTY_CHAT_LINES,
	);
}
