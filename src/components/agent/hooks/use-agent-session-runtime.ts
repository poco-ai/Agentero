/**
 * Thin React lifecycle binding over the headless Agent session runtime
 * controller (`src/lib/agent/runtime/session-controller.ts`).
 */

import {
	type Dispatch,
	type SetStateAction,
	useEffect,
	useRef,
	useState,
} from "react";
import type {
	AgentPanelRefs,
	AgentPanelT,
} from "@/components/agent/hooks/use-agent-panel-context";
import { useAgentSessionScope } from "@/hooks/use-agent-scope";
import type {
	AgentEffortChoice,
	AgentModelChoice,
	AgentPhaseState,
	AgentPlanEvent,
	AgentResultPayload,
	AgentStreamEvent,
	AgentToolEvent,
} from "@/lib/agent";
import { onAgentScopeReleased } from "@/lib/agent/agent-scope-registry";
import type { AgentSessionRecord } from "@/lib/agent/agent-session-store";
import type { ToolAskUserRequest } from "@/lib/agent/chat-state";
import {
	type AgentSessionController,
	type AgentSessionControllerOptions,
	bindAgentRuntimePagehide,
	createAgentSessionController,
	ensureAgentRuntimeListeners,
	getAgentRuntimeScope,
	registerAgentRuntimeScope,
	unregisterAgentRuntimeScope,
} from "@/lib/agent/runtime/session-controller";
import type { AcpCommand } from "@/lib/agent/slash-commands";
import { onZenSlotRemoved } from "@/lib/agent/zen-store";
import { isTauri } from "@/lib/platform/tauri";

export type UseAgentSessionRuntimeOptions = {
	refs: Pick<
		AgentPanelRefs,
		| "activeConversationRef"
		| "activeTabRef"
		| "knownSessionIdsRef"
		| "pendingPaperRefBySessionRef"
		| "pendingSessionEventsRef"
		| "pendingSubmissionSessionIdRef"
		| "pendingTerminalEventsRef"
		| "sessionHistoryRef"
		| "submittingRef"
		| "thinkParsersRef"
	>;
	t: AgentPanelT;
	setSessionHistory: (
		update:
			| AgentSessionRecord[]
			| ((prev: AgentSessionRecord[]) => AgentSessionRecord[]),
	) => void;
	applyModelsEvent: (ev: {
		agentId: string;
		configId: string;
		currentId: string;
		models: AgentModelChoice[];
	}) => void;
	applyEffortEvent: (ev: {
		agentId: string;
		currentId: string;
		efforts: AgentEffortChoice[];
	}) => void;
	applyFastModeEvent: (ev: { agentId: string; enabled: boolean }) => void;
	setUsage: Dispatch<SetStateAction<{ used: number; size: number } | null>>;
	setUsageBySession: Dispatch<
		SetStateAction<Record<string, { used: number; size: number }>>
	>;
	setAcpCommandsByAgent: Dispatch<SetStateAction<Record<string, AcpCommand[]>>>;
	setAgentListenersReady: Dispatch<SetStateAction<boolean>>;
};

export type AgentSessionRuntime = {
	toolAskUserRequest: ToolAskUserRequest | null;
	setToolAskUserRequest: Dispatch<SetStateAction<ToolAskUserRequest | null>>;
	applyStreamEvent: (ev: AgentStreamEvent) => void;
	applyToolEvent: (ev: AgentToolEvent) => void;
	applyPlanEvent: (ev: AgentPlanEvent) => void;
	completeSession: (ev: AgentResultPayload) => void;
	failSession: (sessionId: string, error: string) => void;
	flushStreamBuffer: (sessionId: string) => void;
	/** Whether this chat surface owns the session (stream / dialog routing). */
	isChatOwnedSession: (sessionId: string) => boolean;
	/** Live turn phase per session (drives the streaming activity label/orb). */
	phaseBySession: Record<string, AgentPhaseState>;
	/** Sessions whose active turn currently accepts `_session/steering`. */
	steeringReady: ReadonlySet<string>;
};

export function useAgentSessionRuntime({
	refs,
	t,
	setSessionHistory,
	applyModelsEvent,
	applyEffortEvent,
	applyFastModeEvent,
	setUsage,
	setUsageBySession,
	setAcpCommandsByAgent,
	setAgentListenersReady,
}: UseAgentSessionRuntimeOptions): AgentSessionRuntime {
	const { store: sessionStore, scopeId } = useAgentSessionScope();
	const listenerScopeKey = scopeId ?? "rail";

	// OpenCode / Claude / Codex tool-shaped ask → bottom form surface (not transcript).
	const [toolAskUserRequest, setToolAskUserRequest] =
		useState<ToolAskUserRequest | null>(null);
	/** Backend loading phase of the current turn, keyed by runtime session. */
	const [phaseBySession, setPhaseBySession] = useState<
		Record<string, AgentPhaseState>
	>({});
	const [steeringReady, setSteeringReady] = useState<Set<string>>(
		() => new Set(),
	);

	const controllerOptions: AgentSessionControllerOptions = {
		scopeId,
		sessionStore,
		refs,
		t,
		setSessionHistory,
		applyModelsEvent,
		applyEffortEvent,
		applyFastModeEvent,
		setUsage,
		setUsageBySession,
		setAcpCommandsByAgent,
		setAgentListenersReady,
		setToolAskUserRequest,
		setPhaseBySession,
		setSteeringReady,
	};
	const controllerOptionsRef =
		useRef<AgentSessionControllerOptions>(controllerOptions);
	controllerOptionsRef.current = controllerOptions;

	const controllerRef = useRef<AgentSessionController | null>(null);
	if (!controllerRef.current) {
		controllerRef.current = createAgentSessionController(
			() => controllerOptionsRef.current,
		);
	}
	const controller = controllerRef.current;

	// Refresh latest callbacks for window-level listeners. Left in place on
	// unmount so events during the gap still land in this scope's store.
	registerAgentRuntimeScope(listenerScopeKey, controller.toRuntimeListener());

	useEffect(() => {
		if (!isTauri()) return;
		bindAgentRuntimePagehide();
		onAgentScopeReleased(scopeId, () =>
			unregisterAgentRuntimeScope(listenerScopeKey),
		);
		if (scopeId?.startsWith("zen:")) {
			onZenSlotRemoved(scopeId.slice(4), () =>
				unregisterAgentRuntimeScope(listenerScopeKey),
			);
		}
		let active = true;
		void ensureAgentRuntimeListeners().then(
			() => {
				if (!active) return;
				getAgentRuntimeScope(listenerScopeKey)?.setAgentListenersReady(true);
			},
			() => undefined,
		);
		return () => {
			active = false;
			controller.disposeStreamFlush();
		};
	}, [controller, listenerScopeKey, scopeId]);

	return {
		toolAskUserRequest,
		setToolAskUserRequest,
		applyStreamEvent: controller.applyStreamEvent,
		applyToolEvent: controller.applyToolEvent,
		applyPlanEvent: controller.applyPlanEvent,
		completeSession: controller.completeSession,
		failSession: controller.failSession,
		flushStreamBuffer: controller.flushStreamBuffer,
		isChatOwnedSession: controller.isChatOwnedSession,
		phaseBySession,
		steeringReady,
	};
}
