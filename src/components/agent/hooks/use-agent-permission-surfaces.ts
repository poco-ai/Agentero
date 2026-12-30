/**
 * Interactive ACP surfaces: permission requests (ask mode), Codex
 * request_user_input elicitation, Grok ask_user_question, and the
 * tool-shaped ask promoted by the runtime.
 *
 * Overlay registration lives with the visible prompt so keyboard dismissal
 * and button actions share one guarded response path.
 */
import { type Dispatch, type SetStateAction, useState } from "react";
import { events } from "@/generated/bindings";
import { useAgentSessionStore } from "@/hooks/use-agent-scope";
import { useTauriEvent } from "@/hooks/use-tauri-event";
import i18n from "@/i18n";
import type {
	AskUserRequest,
	ElicitationRequest,
	PermissionRequest,
} from "@/lib/agent";
import type { ToolAskUserRequest } from "@/lib/agent/chat-state";
import { claimInteractiveRequest } from "@/lib/agent/interactive-claims";
import { notifySystem } from "@/lib/system/notifications";
import { playCue } from "@/lib/ui/sound";

export type UseAgentPermissionSurfacesOptions = {
	setToolAskUserRequest: Dispatch<SetStateAction<ToolAskUserRequest | null>>;
	/** Whether this surface owns the session that raised a request. */
	ownsSession: (sessionId: string) => boolean;
};

export type AgentPermissionSurfaces = {
	interactionsReady: boolean;
	permissionRequest: PermissionRequest | null;
	setPermissionRequest: Dispatch<SetStateAction<PermissionRequest | null>>;
	elicitationRequest: ElicitationRequest | null;
	setElicitationRequest: Dispatch<SetStateAction<ElicitationRequest | null>>;
	askUserRequest: AskUserRequest | null;
	setAskUserRequest: Dispatch<SetStateAction<AskUserRequest | null>>;
};

export function useAgentPermissionSurfaces({
	setToolAskUserRequest,
	ownsSession,
}: UseAgentPermissionSurfacesOptions): AgentPermissionSurfaces {
	// Lives on the session store so hiding the panel does not drop an unanswered ask.
	const permissionRequest = useAgentSessionStore((s) => s.permissionRequest);
	const setPermissionRequest = useAgentSessionStore(
		(s) => s.setPermissionRequest,
	);
	// Codex Plan-mode request_user_input → form elicitation.
	const [elicitationRequest, setElicitationRequest] =
		useState<ElicitationRequest | null>(null);
	// Grok `_x.ai/ask_user_question` extension method.
	const [askUserRequest, setAskUserRequest] = useState<AskUserRequest | null>(
		null,
	);

	const [permissionReady, setPermissionReady] = useState(false);
	useTauriEvent(
		events.agentPermissionRequest,
		(payload) => {
			if (!ownsSession(payload.sessionId)) return;
			if (!claimInteractiveRequest(payload.requestId)) return;
			playCue("attention");
			void notifySystem({
				title: i18n.t("app:notifications.agentAttentionTitle"),
				body: payload.title,
				key: `agent:${payload.sessionId}:permission:${payload.requestId}`,
			});
			setPermissionRequest(payload);
		},
		{ scope: "window", onReady: setPermissionReady },
	);

	const [elicitationReady, setElicitationReady] = useState(false);
	useTauriEvent(
		events.agentElicitationRequest,
		(payload) => {
			if (!ownsSession(payload.sessionId)) return;
			if (!claimInteractiveRequest(payload.requestId)) return;
			// Prefer host elicitation over tool-card promote.
			playCue("attention");
			void notifySystem({
				title: i18n.t("app:notifications.agentAttentionTitle"),
				body: payload.message,
				key: `agent:${payload.sessionId}:elicitation:${payload.requestId}`,
			});
			setToolAskUserRequest(null);
			setElicitationRequest(payload);
		},
		{ scope: "window", onReady: setElicitationReady },
	);

	const [askuserReady, setAskUserReady] = useState(false);
	useTauriEvent(
		events.agentAskUserRequest,
		(payload) => {
			if (!ownsSession(payload.sessionId)) return;
			if (!claimInteractiveRequest(payload.requestId)) return;
			// Grok ext is the authoritative respond path; drop tool-promote duplicate.
			playCue("attention");
			void notifySystem({
				title: i18n.t("app:notifications.agentAttentionTitle"),
				body: payload.questions[0]?.question,
				key: `agent:${payload.sessionId}:ask:${payload.requestId}`,
			});
			setToolAskUserRequest(null);
			setAskUserRequest(payload);
		},
		{ scope: "window", onReady: setAskUserReady },
	);

	return {
		interactionsReady: permissionReady && elicitationReady && askuserReady,
		permissionRequest,
		setPermissionRequest,
		elicitationRequest,
		setElicitationRequest,
		askUserRequest,
		setAskUserRequest,
	};
}
