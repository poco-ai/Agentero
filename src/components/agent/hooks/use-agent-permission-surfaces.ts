/**
 * Interactive ACP surfaces: permission requests (ask mode), Codex
 * request_user_input elicitation, Grok ask_user_question, and the
 * tool-shaped ask promoted by the runtime.
 *
 * The permission dialog is modal and blocks global shortcuts. The docked
 * ask-user forms register on the overlay stack as non-modal so Esc can still
 * dismiss them via {@link closeTopOverlay}, but they do not steal shortcut
 * focus from the rest of the app.
 */
import { type Dispatch, type SetStateAction, useRef, useState } from "react";
import { events } from "@/generated/bindings";
import {
	useAgentSessionScope,
	useAgentSessionStore,
} from "@/hooks/use-agent-scope";
import { useOverlayRegistration } from "@/hooks/use-overlay-registration";
import { useTauriEvent } from "@/hooks/use-tauri-event";
import i18n from "@/i18n";
import {
	type AskUserRequest,
	type ElicitationRequest,
	type PermissionRequest,
	respondAskUser,
	respondElicitation,
	respondPermission,
} from "@/lib/agent";
import type { ToolAskUserRequest } from "@/lib/agent/chat-state";
import { claimInteractiveRequest } from "@/lib/agent/interactive-claims";
import { notifySystem } from "@/lib/system/notifications";
import { playCue } from "@/lib/ui/sound";

export type UseAgentPermissionSurfacesOptions = {
	toolAskUserRequest: ToolAskUserRequest | null;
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
	toolAskUserRequest,
	setToolAskUserRequest,
	ownsSession,
}: UseAgentPermissionSurfacesOptions): AgentPermissionSurfaces {
	const { scopeId } = useAgentSessionScope();
	// Overlay ids are keyed per chat surface: two mounted panels (rail + Zen
	// slot) must not replace each other's stack entry.
	const overlayId = (name: string) => (scopeId ? `${name}:${scopeId}` : name);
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

	const permissionRequestRef = useRef(permissionRequest);
	permissionRequestRef.current = permissionRequest;
	useOverlayRegistration(
		overlayId("agent-permission"),
		permissionRequest !== null,
		() => {
			const req = permissionRequestRef.current;
			if (!req) return;
			void respondPermission(req.requestId, null);
			setPermissionRequest(null);
		},
		{ modal: false },
	);

	const elicitationRequestRef = useRef(elicitationRequest);
	elicitationRequestRef.current = elicitationRequest;
	useOverlayRegistration(
		overlayId("agent-elicitation"),
		elicitationRequest !== null,
		() => {
			const req = elicitationRequestRef.current;
			if (!req) return;
			void respondElicitation({
				requestId: req.requestId,
				action: "cancel",
			});
			setElicitationRequest(null);
		},
		{ modal: false },
	);

	const askUserRequestRef = useRef(askUserRequest);
	askUserRequestRef.current = askUserRequest;
	useOverlayRegistration(
		overlayId("agent-ask-user"),
		askUserRequest !== null,
		() => {
			const req = askUserRequestRef.current;
			if (!req) return;
			void respondAskUser({
				requestId: req.requestId,
				action: "cancel",
			});
			setAskUserRequest(null);
		},
		{ modal: false },
	);

	const toolAskUserRequestRef = useRef(toolAskUserRequest);
	toolAskUserRequestRef.current = toolAskUserRequest;
	useOverlayRegistration(
		overlayId("agent-tool-ask-user"),
		toolAskUserRequest !== null,
		() => {
			setToolAskUserRequest(null);
		},
		{ modal: false },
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
