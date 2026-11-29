import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	appendAssistantLine,
	appendStreamChunk,
	appendUserLine,
	completeStream,
	upsertToolCall,
} from "@/components/mobile/chat-lines";
import type {
	AcpLoadSessionResult,
	AgentAskUserRequest,
	AgentFailedEvent,
	AgentLine,
	AgentPermissionRequest,
	AgentPlanEntry,
	AgentPlanEvent,
	AgentResultEvent,
	AgentStatusEvent,
	AgentStreamEvent,
	AgentToolEvent,
	AgentTurnPhase,
} from "@/components/mobile/types";
import { bridgeRpc, listenBridgeEvent } from "@/lib/bridge/client";
import { toSafeDisposer } from "@/lib/core/tauri-events";

/**
 * Chat state machine for the mobile agent page: subscribes to the bridged
 * agent events of the current session (stream, tools, plan, status, permission,
 * ask-user), restores the timeline on launch and foreground, supports stopping
 * in-flight turns, and continues multi-turn sessions via `sessionId`.
 */
export function useMobileAgentChat({
	agentId,
	sessionId,
	onSessionId,
}: {
	agentId: string | null;
	sessionId: string | null;
	onSessionId: (sessionId: string | null) => void;
}) {
	const { t } = useTranslation("mobile");
	const [lines, setLines] = useState<AgentLine[]>([]);
	const [sending, setSending] = useState(false);
	const [restoring, setRestoring] = useState(false);
	const [permission, setPermission] = useState<AgentPermissionRequest | null>(
		null,
	);
	const [askUser, setAskUser] = useState<AgentAskUserRequest | null>(null);
	const [plan, setPlan] = useState<AgentPlanEntry[]>([]);
	/** Loading phase of the in-flight turn (label under the sending state). */
	const [phase, setPhase] = useState<AgentStatusEvent | null>(null);
	const sessionRef = useRef<string | null>(sessionId);
	const pendingPermissionRef = useRef<AgentPermissionRequest | null>(null);
	pendingPermissionRef.current = permission;
	const pendingAskUserRef = useRef<AgentAskUserRequest | null>(null);
	pendingAskUserRef.current = askUser;

	const restore = useCallback(
		async (target: string) => {
			setRestoring(true);
			try {
				const history = await bridgeRpc<AcpLoadSessionResult>(
					"agent_load_session",
					{
						agentId: agentId ?? undefined,
						sessionId: target,
					},
				);
				sessionRef.current = history.sessionId;
				onSessionId(history.sessionId);
				setLines(
					history.lines.map((line) => ({
						id: line.id,
						role: line.kind === "user" ? "user" : "assistant",
						text: line.text,
					})),
				);
			} catch {
				// Session history is best-effort; keep the current timeline.
			} finally {
				setRestoring(false);
			}
		},
		[agentId, onSessionId],
	);

	// Sync external session switches (e.g. handoff from PDF Ask sheet)
	useEffect(() => {
		if (sessionId && sessionId !== sessionRef.current) {
			sessionRef.current = sessionId;
			void restore(sessionId);
		} else if (!sessionId && sessionRef.current) {
			sessionRef.current = null;
			setLines([]);
			setPlan([]);
			setSending(false);
			setPhase(null);
		}
	}, [restore, sessionId]);

	useEffect(() => {
		if (sessionRef.current) void restore(sessionRef.current);
	}, [restore]);

	useEffect(() => {
		const onVisible = () => {
			if (document.visibilityState !== "visible") return;
			if (sessionRef.current && !sending) void restore(sessionRef.current);
		};
		document.addEventListener("visibilitychange", onVisible);
		return () => document.removeEventListener("visibilitychange", onVisible);
	}, [restore, sending]);

	useEffect(() => {
		let active = true;
		const unlisten = [
			toSafeDisposer(
				listenBridgeEvent<AgentStreamEvent>("agent:stream", (event) => {
					if (!active || event.sessionId !== sessionRef.current) return;
					setPhase(null);
					setLines((current) => appendStreamChunk(current, event.chunk));
				}),
			),
			toSafeDisposer(
				listenBridgeEvent<AgentToolEvent>("agent:tool", (event) => {
					if (!active || event.sessionId !== sessionRef.current) return;
					setPhase(null);
					setLines((current) =>
						upsertToolCall(current, {
							toolCallId: event.toolCallId,
							title: event.title,
							kind: event.kind,
							status: event.status,
							content: event.content,
						}),
					);
				}),
			),
			toSafeDisposer(
				listenBridgeEvent<AgentPlanEvent>("agent:plan", (event) => {
					if (!active || event.sessionId !== sessionRef.current) return;
					setPlan(event.entries ?? []);
				}),
			),
			toSafeDisposer(
				listenBridgeEvent<AgentStatusEvent>("agent:status", (event) => {
					if (!active || event.sessionId !== sessionRef.current) return;
					if (
						event.phase !== "starting" &&
						event.phase !== "waiting-model" &&
						event.phase !== "reconnecting"
					) {
						return;
					}
					setPhase({ ...event, phase: event.phase as AgentTurnPhase });
				}),
			),
			toSafeDisposer(
				listenBridgeEvent<AgentResultEvent>("agent:completed", (event) => {
					if (!active || event.sessionId !== sessionRef.current) return;
					setSending(false);
					setPhase(null);
					setLines((current) => completeStream(current, event.content));
				}),
			),
			toSafeDisposer(
				listenBridgeEvent<AgentFailedEvent>("agent:failed", (event) => {
					if (!active || event.sessionId !== sessionRef.current) return;
					setSending(false);
					setPhase(null);
					setLines((current) =>
						appendAssistantLine(current, event.error || t("agent.failed")),
					);
				}),
			),
			toSafeDisposer(
				listenBridgeEvent<AgentPermissionRequest>(
					"agent:permission-request",
					(event) => {
						if (!active || event.sessionId !== sessionRef.current) return;
						setPermission(event);
					},
				),
			),
			toSafeDisposer(
				listenBridgeEvent<AgentAskUserRequest>(
					"agent:ask-user-request",
					(event) => {
						if (!active || event.sessionId !== sessionRef.current) return;
						setAskUser(event);
					},
				),
			),
		];
		return () => {
			active = false;
			for (const off of unlisten) off();
			const pending = pendingPermissionRef.current;
			if (pending) {
				void bridgeRpc("agent_respond_permission", {
					requestId: pending.requestId,
					optionId: null,
				});
			}
			const pendingAsk = pendingAskUserRef.current;
			if (pendingAsk) {
				void bridgeRpc("agent_respond_ask_user", {
					requestId: pendingAsk.requestId,
					cancelled: true,
					answers: {},
				});
			}
		};
	}, [t]);

	const stop = useCallback(() => {
		const current = sessionRef.current;
		setSending(false);
		setPhase(null);
		setLines((prev) => completeStream(prev, ""));
		if (current) {
			void bridgeRpc("agent_cancel_run", { sessionId: current }).catch(
				() => undefined,
			);
		}
	}, []);

	const clearSession = useCallback(() => {
		const current = sessionRef.current;
		sessionRef.current = null;
		setLines([]);
		setPlan([]);
		setSending(false);
		setPhase(null);
		setPermission(null);
		setAskUser(null);
		onSessionId(null);
		if (current) {
			void bridgeRpc("agent_cancel_run", { sessionId: current }).catch(
				() => undefined,
			);
		}
	}, [onSessionId]);

	const respondToPermission = useCallback((optionId: string | null) => {
		const pending = pendingPermissionRef.current;
		if (!pending) return;
		setPermission(null);
		void bridgeRpc("agent_respond_permission", {
			requestId: pending.requestId,
			optionId,
		});
	}, []);

	const respondToAskUser = useCallback(
		(answers: Record<string, string> | null) => {
			const pending = pendingAskUserRef.current;
			if (!pending) return;
			setAskUser(null);
			void bridgeRpc("agent_respond_ask_user", {
				requestId: pending.requestId,
				cancelled: answers === null,
				answers: answers ?? {},
			});
		},
		[],
	);

	const send = useCallback(
		async (value: string) => {
			const next = value.trim();
			if (!next || sending) return;
			setLines((previous) => appendUserLine(previous, next));
			setSending(true);
			setPhase(null);
			try {
				const accepted = await bridgeRpc<{ sessionId: string }>(
					"agent_run_once",
					{
						agentId: agentId ?? undefined,
						sessionId: sessionRef.current ?? undefined,
						prompt: next,
						permissionMode: "ask",
					},
				);
				sessionRef.current = accepted.sessionId;
				onSessionId(accepted.sessionId);
			} catch (error) {
				setSending(false);
				setPhase(null);
				setLines((current) =>
					appendAssistantLine(
						current,
						error instanceof Error ? error.message : t("agent.failed"),
					),
				);
			}
		},
		[agentId, onSessionId, sending, t],
	);

	return {
		lines,
		plan,
		sending,
		restoring,
		permission,
		askUser,
		phase,
		restore,
		send,
		stop,
		clearSession,
		respondToPermission,
		respondToAskUser,
	};
}
