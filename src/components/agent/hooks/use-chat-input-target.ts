import { useStore } from "zustand";
import { useAgentSessionScope } from "@/hooks/use-agent-scope";
import {
	useUiStore,
	useWorkspaceStore,
	useZenStore,
} from "@/hooks/use-app-stores";
import { isZenVirtualPath } from "@/lib/agent/zen-path";
import { zenScopeId } from "@/lib/agent/zen-store";
import { sidebarChatState } from "@/lib/workspace/sidebar-tabs";

export function useChatInputTarget(): boolean {
	const { scopeId } = useAgentSessionScope();
	const zenTabActive = useWorkspaceStore((s) =>
		s.tabs.some(
			(tab) => tab.id === s.activeTabId && isZenVirtualPath(tab.path),
		),
	);
	const agentWindowOpen = useUiStore((s) => s.agentWindowOpen);
	const activeSlotId = useZenStore((s) => s.activeSlotId);
	const sidebarScope = useStore(sidebarChatState, (state) => state.scopeId);
	const zenOwns = agentWindowOpen || zenTabActive;
	return zenOwns && activeSlotId !== null
		? scopeId === zenScopeId(activeSlotId)
		: scopeId === sidebarScope;
}
