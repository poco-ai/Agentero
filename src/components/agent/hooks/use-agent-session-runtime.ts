/**
 * Agent session runtime: applies stream/tool/plan events to owned sessions,
 * finalizes turns (complete/fail), defers events during submission races, and
 * owns the host event listeners plus the tool-shaped ask-user surface state.
 */
import {
	type Dispatch,
	type SetStateAction,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { toast } from "sonner";
import type {
	AgentPanelRefs,
	AgentPanelT,
} from "@/components/agent/hooks/use-agent-panel-context";
import { useAgentSessionScope } from "@/hooks/use-agent-scope";
import i18n from "@/i18n";
import {
	type AgentEffortChoice,
	type AgentModeChoice,
	type AgentModelChoice,
	type AgentPhaseState,
	type AgentPlanEvent,
	type AgentResultPayload,
	type AgentStreamEvent,
	type AgentToolEvent,
	CODEX_INSTRUCTION_BUDGET_PHASE,
	displayHistoryTitle,
	listenAgentCollaboration,
	listenAgentCommands,
	listenAgentCompleted,
	listenAgentEffort,
	listenAgentFailed,
	listenAgentFastMode,
	listenAgentModels,
	listenAgentPlan,
	listenAgentSessionInfo,
	listenAgentStatus,
	listenAgentStream,
	listenAgentTool,
	listenAgentUsage,
	STEERING_STATUS_PHASE,
} from "@/lib/agent";
import { onAgentScopeReleased } from "@/lib/agent/agent-scope-registry";
import type {
	AgentSessionRecord,
	AgentSessionStoreApi,
} from "@/lib/agent/agent-session-store";
import {
	type AgentPart,
	agentHasContent,
	agentReasoningFromParts,
	agentTextFromParts,
	appendStreamPart,
	applyToolToLines,
	type ChatLine,
	errorChatLine,
	failIncompleteTools,
	findToolOwnerIndex,
	isPendingAskUserToolStatus,
	type PendingSessionEvent,
	parseAskUserQuestions,
	shouldDeferSessionEvent,
	type ToolAskUserRequest,
	upsertPlanPart,
} from "@/lib/agent/chat-state";
import { forgetEmptyAcpSession } from "@/lib/agent/history-title-cache";
import { invalidateHarnessHistory } from "@/lib/agent/session-history-cache";
import {
	sessionMetaKey,
	sessionMetaStore,
} from "@/lib/agent/session-meta-store";
import { type AcpCommand, mapAcpCommands } from "@/lib/agent/slash-commands";
import { findLastStreamingAgentIndex } from "@/lib/agent/steering";
import {
	classifyStreamChunk,
	promoteOrphanThoughtToText,
	type StreamSlice,
	ThinkTagParser,
} from "@/lib/agent/stream-parse";
import { persistSessionTurnMarkups } from "@/lib/agent/turn-markup-persistence";
import { zenStore } from "@/lib/agent/zen-store";
import {
	completeTrace,
	failTrace,
	readPdfVisualTrace,
	takePendingVisualTraces,
	writePdfVisualTrace,
} from "@/lib/pdf/agent-trace";
import {
	appendAskAssistantMessage,
	readPdfAskThread,
	takePendingAskThreads,
	writePdfAskThread,
} from "@/lib/pdf/ask";
import { nextLineId, nextPartId } from "@/lib/pdf-visual/ids";
import { isTauri } from "@/lib/platform/tauri";
import { notifyError, notifyWarning } from "@/lib/shell/notify";
import { notifySystem } from "@/lib/system/notifications";
import { playCue } from "@/lib/ui/sound";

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
	applyCollaborationEvent: (ev: {
		agentId: string;
		currentId: string;
		modes: AgentModeChoice[];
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

function closeStaleTools(lines: ChatLine[]): ChatLine[] {
	return lines.map((line) => {
		if (line.kind !== "agent") return line;
		const parts = failIncompleteTools(line.parts);
		return parts === line.parts && !line.streaming
			? line
			: { ...line, parts, streaming: false };
	});
}

function appendTerminalAfterStreaming(
	lines: ChatLine[],
	terminalLine: ChatLine,
): ChatLine[] {
	const next = [...lines];
	const streamingIndex = findLastStreamingAgentIndex(next);
	if (streamingIndex >= 0) {
		const last = next[streamingIndex];
		if (last?.kind === "agent" && !agentHasContent(last.parts)) {
			next.splice(streamingIndex, 1);
		}
	}
	return [...closeStaleTools(next), terminalLine];
}

/**
 * One Tauri subscription per window. Panel unmount does not unsubscribe —
 * callbacks read this map, which the mounted runtime refreshes every render,
 * and the previous entry keeps applying events into the session store until
 * the same scope mounts again. `pagehide` is the only unsubscribe.
 */
type AgentRuntimeListener = {
	shouldDeferTerminalEvent: (sessionId: string) => boolean;
	deferSessionEvent: (sessionId: string, event: PendingSessionEvent) => void;
	applyStreamEvent: (ev: AgentStreamEvent) => void;
	applyToolEvent: (ev: AgentToolEvent) => void;
	applyPlanEvent: (ev: AgentPlanEvent) => void;
	setUsage: UseAgentSessionRuntimeOptions["setUsage"];
	setUsageBySession: UseAgentSessionRuntimeOptions["setUsageBySession"];
	setAcpCommandsByAgent: UseAgentSessionRuntimeOptions["setAcpCommandsByAgent"];
	applyModelsEvent: UseAgentSessionRuntimeOptions["applyModelsEvent"];
	applyCollaborationEvent: UseAgentSessionRuntimeOptions["applyCollaborationEvent"];
	applyEffortEvent: UseAgentSessionRuntimeOptions["applyEffortEvent"];
	applyFastModeEvent: UseAgentSessionRuntimeOptions["applyFastModeEvent"];
	completeSession: (ev: AgentResultPayload) => void;
	failSession: (sessionId: string, error: string) => void;
	flushStreamBuffer: (sessionId: string) => void;
	isChatOwnedSession: (sessionId: string) => boolean;
	showCodexInstructionWarning: () => void;
	setPhaseBySession: Dispatch<SetStateAction<Record<string, AgentPhaseState>>>;
	setSteeringReady: Dispatch<SetStateAction<Set<string>>>;
	setAgentListenersReady: UseAgentSessionRuntimeOptions["setAgentListenersReady"];
	pendingTerminalEventsRef: UseAgentSessionRuntimeOptions["refs"]["pendingTerminalEventsRef"];
	sessionStore: AgentSessionStoreApi;
};

const agentRuntimeListeners = new Map<string, AgentRuntimeListener>();

let agentRuntimeListenPromise: Promise<void> | null = null;
let agentRuntimeUnsubs: Array<() => void> | null = null;
let agentRuntimePageHidden = false;
let agentRuntimePagehideBound = false;

function bindAgentRuntimePagehide(): void {
	if (agentRuntimePagehideBound || typeof window === "undefined") return;
	agentRuntimePagehideBound = true;
	window.addEventListener("pagehide", () => {
		agentRuntimePageHidden = true;
		const unsubs = agentRuntimeUnsubs;
		agentRuntimeUnsubs = [];
		if (!unsubs) return;
		for (const unsub of unsubs) unsub();
	});
}

function keepOrDropUnsub(unsub: () => void, bucket: Array<() => void>): void {
	if (agentRuntimePageHidden) {
		unsub();
		return;
	}
	bucket.push(unsub);
}

async function subscribeAgentRuntimeListeners(): Promise<void> {
	const bucket: Array<() => void> = [];
	const collect = async (pending: Promise<() => void>) => {
		keepOrDropUnsub(await pending, bucket);
	};
	try {
		await collect(
			listenAgentStream((ev) => {
				for (const listener of agentRuntimeListeners.values()) {
					if (listener.shouldDeferTerminalEvent(ev.sessionId)) {
						listener.deferSessionEvent(ev.sessionId, {
							kind: "stream",
							event: ev,
						});
						continue;
					}
					listener.applyStreamEvent(ev);
				}
			}),
		);
		await collect(
			listenAgentTool((ev) => {
				for (const listener of agentRuntimeListeners.values()) {
					if (listener.shouldDeferTerminalEvent(ev.sessionId)) {
						listener.deferSessionEvent(ev.sessionId, {
							kind: "tool",
							event: ev,
						});
						continue;
					}
					listener.applyToolEvent(ev);
				}
			}),
		);
		await collect(
			listenAgentPlan((ev) => {
				for (const listener of agentRuntimeListeners.values()) {
					if (listener.shouldDeferTerminalEvent(ev.sessionId)) {
						listener.deferSessionEvent(ev.sessionId, {
							kind: "plan",
							event: ev,
						});
						continue;
					}
					listener.applyPlanEvent(ev);
				}
			}),
		);
		await collect(
			listenAgentUsage((ev) => {
				if (ev.size <= 0) return;
				for (const listener of agentRuntimeListeners.values()) {
					if (ev.sessionId === "warm") {
						listener.setUsage((prev) =>
							prev?.used === ev.used && prev.size === ev.size
								? prev
								: { used: ev.used, size: ev.size },
						);
						continue;
					}
					const session = listener.sessionStore
						.getState()
						.sessions.find((s) => s.id === ev.sessionId);
					if (!session) continue;
					listener.setUsageBySession((prev) => {
						const current = prev[ev.sessionId];
						if (current?.used === ev.used && current.size === ev.size)
							return prev;
						return {
							...prev,
							[ev.sessionId]: { used: ev.used, size: ev.size },
						};
					});
					const durableId = session.providerSessionId?.trim() || session.id;
					const metaKey = sessionMetaKey(session.agentId, durableId);
					sessionMetaStore
						.getState()
						.recordContextUsage(metaKey, ev.used, ev.size, ev.cost);
					if (durableId !== session.id) {
						sessionMetaStore
							.getState()
							.recordContextUsage(
								sessionMetaKey(session.agentId, session.id),
								ev.used,
								ev.size,
								ev.cost,
							);
					}
				}
			}),
		);
		await collect(
			listenAgentCommands((ev) => {
				for (const listener of agentRuntimeListeners.values()) {
					listener.setAcpCommandsByAgent((prev) => ({
						...prev,
						[ev.agentId]: mapAcpCommands(ev.commands),
					}));
				}
			}),
		);
		await collect(
			listenAgentSessionInfo((ev) => {
				const title = ev.title ? displayHistoryTitle(ev.title) : "";
				if (!title) return;
				const providerId = ev.providerSessionId?.trim() ?? "";
				for (const listener of agentRuntimeListeners.values()) {
					listener.sessionStore.getState().setSessions((prev) => {
						let changed = false;
						const next = prev.map((s) => {
							const matches =
								s.id === ev.sessionId ||
								(providerId !== "" && s.providerSessionId === providerId);
							// Visual-trace and user-renamed titles are meaningful; never override.
							if (
								!matches ||
								s.visualTraceId ||
								s.titleLocked ||
								s.title === title
							) {
								return s;
							}
							changed = true;
							return { ...s, title };
						});
						return changed ? next : prev;
					});
				}
			}),
		);
		await collect(
			listenAgentModels((ev) => {
				for (const listener of agentRuntimeListeners.values()) {
					listener.applyModelsEvent(ev);
				}
			}),
		);
		await collect(
			listenAgentCollaboration((ev) => {
				for (const listener of agentRuntimeListeners.values()) {
					listener.applyCollaborationEvent(ev);
				}
			}),
		);
		await collect(
			listenAgentEffort((ev) => {
				for (const listener of agentRuntimeListeners.values()) {
					listener.applyEffortEvent(ev);
				}
			}),
		);
		await collect(
			listenAgentFastMode((ev) => {
				for (const listener of agentRuntimeListeners.values()) {
					listener.applyFastModeEvent(ev);
				}
			}),
		);
		await collect(
			listenAgentCompleted((ev) => {
				for (const listener of agentRuntimeListeners.values()) {
					if (listener.shouldDeferTerminalEvent(ev.sessionId)) {
						listener.pendingTerminalEventsRef.current.set(ev.sessionId, {
							kind: "completed",
							event: ev,
						});
						continue;
					}
					listener.completeSession(ev);
				}
			}),
		);
		await collect(
			listenAgentFailed((ev) => {
				for (const listener of agentRuntimeListeners.values()) {
					if (listener.shouldDeferTerminalEvent(ev.sessionId)) {
						listener.pendingTerminalEventsRef.current.set(ev.sessionId, {
							kind: "failed",
							error: ev.error,
						});
						continue;
					}
					listener.failSession(ev.sessionId, ev.error);
				}
			}),
		);
		await collect(
			listenAgentStatus((ev) => {
				if (ev.phase === STEERING_STATUS_PHASE) {
					for (const listener of agentRuntimeListeners.values()) {
						listener.setSteeringReady((prev) => {
							if (ev.detail === "ready") {
								if (prev.has(ev.sessionId)) return prev;
								return new Set(prev).add(ev.sessionId);
							}
							if (!prev.has(ev.sessionId)) return prev;
							const next = new Set(prev);
							next.delete(ev.sessionId);
							return next;
						});
					}
					return;
				}
				for (const listener of agentRuntimeListeners.values()) {
					if (!listener.isChatOwnedSession(ev.sessionId)) continue;
					if (
						ev.phase === "notice-error" ||
						ev.phase === "notice-warning" ||
						ev.phase === "notice-info"
					) {
						if (ev.detail) {
							const show =
								ev.phase === "notice-error"
									? notifyError
									: ev.phase === "notice-warning"
										? notifyWarning
										: toast.info;
							show(ev.detail);
						}
						continue;
					}
					if (ev.phase === CODEX_INSTRUCTION_BUDGET_PHASE) {
						listener.showCodexInstructionWarning();
						continue;
					}
					const phase = ev.phase;
					if (
						phase !== "starting" &&
						phase !== "waiting-model" &&
						phase !== "reconnecting"
					) {
						continue;
					}
					const detail = ev.detail?.trim();
					listener.setPhaseBySession((prev) => {
						const current = prev[ev.sessionId];
						if (
							current?.phase === phase &&
							current.detail === (detail || undefined)
						) {
							return prev;
						}
						return {
							...prev,
							[ev.sessionId]: {
								phase,
								detail: detail || undefined,
							},
						};
					});
				}
			}),
		);
		agentRuntimeUnsubs = bucket;
		if (agentRuntimePageHidden) {
			const pending = agentRuntimeUnsubs ?? [];
			agentRuntimeUnsubs = [];
			for (const unsub of pending) unsub();
		}
	} catch (error) {
		for (const unsub of bucket) unsub();
		if (agentRuntimeUnsubs === bucket) agentRuntimeUnsubs = [];
		throw error;
	}
}

/** Start the window subscription, or wait if a mount is already in `listen`. */
function ensureAgentRuntimeListeners(): Promise<void> {
	if (!agentRuntimeListenPromise) {
		agentRuntimeListenPromise = subscribeAgentRuntimeListeners().catch(
			(error: unknown) => {
				agentRuntimeListenPromise = null;
				throw error;
			},
		);
	}
	return agentRuntimeListenPromise;
}

export function useAgentSessionRuntime({
	refs: {
		activeConversationRef,
		activeTabRef,
		knownSessionIdsRef,
		pendingPaperRefBySessionRef,
		pendingSessionEventsRef,
		pendingSubmissionSessionIdRef,
		pendingTerminalEventsRef,
		sessionHistoryRef,
		submittingRef,
		thinkParsersRef,
	},
	t,
	setSessionHistory,
	applyModelsEvent,
	applyCollaborationEvent,
	applyEffortEvent,
	applyFastModeEvent,
	setUsage,
	setUsageBySession,
	setAcpCommandsByAgent,
	setAgentListenersReady,
}: UseAgentSessionRuntimeOptions): AgentSessionRuntime {
	const { store: sessionStore, scopeId } = useAgentSessionScope();
	const listenerScopeKey = scopeId ?? "rail";

	/**
	 * Whether this panel's own active session is actually on screen. Every Zen
	 * slot stays mounted behind its Dockview tab, so a mounted panel is not
	 * enough: the reply counts as read only in the focused, active slot.
	 */
	const isSessionOnScreen = useCallback(
		(sessionId: string): boolean => {
			if (activeTabRef.current !== sessionId) return false;
			if (typeof document !== "undefined" && !document.hasFocus()) {
				return false;
			}
			const slotId = scopeId?.startsWith("zen:")
				? scopeId.slice("zen:".length)
				: null;
			if (!slotId) return true;
			return zenStore.getState().activeSlotId === slotId;
		},
		[activeTabRef, scopeId],
	);

	const updateSessionLines = useCallback(
		(sessionId: string, update: (lines: ChatLine[]) => ChatLine[]) => {
			// Shared store: modal pin + sidebar both observe the same lines.
			sessionStore.getState().updateSessionLines(sessionId, update);
		},
		[sessionStore],
	);

	/**
	 * Streamed chunks arrive ~25×/s and each one used to trigger a store update
	 * plus a full panel re-render. Buffer the classified slices per session and
	 * flush once per animation frame so streaming aligns with the render loop.
	 * Non-stream updates flush the buffer first, preserving event order.
	 */
	const streamBufferRef = useRef<Map<string, StreamSlice[]>>(new Map());
	const streamFlushFrameRef = useRef(0);

	const flushStreamBuffer = useCallback(
		(sessionId: string) => {
			const buffer = streamBufferRef.current.get(sessionId);
			if (!buffer?.length) return;
			streamBufferRef.current.delete(sessionId);
			updateSessionLines(sessionId, (prev) => {
				const next = [...prev];
				const streamingIndex = findLastStreamingAgentIndex(next);
				if (streamingIndex < 0) return prev;
				const last = next[streamingIndex];
				if (last?.kind !== "agent") return prev;
				let parts = last.parts;
				for (const slice of buffer) {
					parts = appendStreamPart(parts, slice.kind, slice.text);
				}
				next[streamingIndex] = {
					...last,
					parts,
				};
				return next;
			});
		},
		[updateSessionLines],
	);

	const flushAllStreamBuffers = useCallback(() => {
		for (const sessionId of [...streamBufferRef.current.keys()]) {
			flushStreamBuffer(sessionId);
		}
	}, [flushStreamBuffer]);

	/** Apply a non-stream update after any buffered chunks of the same session. */
	const updateSessionLinesOrdered = useCallback(
		(sessionId: string, update: (lines: ChatLine[]) => ChatLine[]) => {
			flushStreamBuffer(sessionId);
			updateSessionLines(sessionId, update);
		},
		[flushStreamBuffer, updateSessionLines],
	);

	/** Only composer-owned sessions (or pending submit) update the chat transcript. */
	const isChatOwnedSession = useCallback(
		(sessionId: string) => {
			if (knownSessionIdsRef.current.has(sessionId)) return true;
			if (pendingSubmissionSessionIdRef.current === sessionId) return true;
			if (activeTabRef.current === sessionId && sessionId !== "draft")
				return true;
			return sessionHistoryRef.current.some((item) => item.id === sessionId);
		},
		[
			activeTabRef,
			knownSessionIdsRef,
			pendingSubmissionSessionIdRef,
			sessionHistoryRef,
		],
	);

	// OpenCode / Claude / Codex tool-shaped ask → bottom form surface (not transcript).
	// Declared before applyToolEvent so the promote path can set it.
	const [toolAskUserRequest, setToolAskUserRequest] =
		useState<ToolAskUserRequest | null>(null);

	/** Backend loading phase of the current turn, keyed by runtime session. */
	const [phaseBySession, setPhaseBySession] = useState<
		Record<string, AgentPhaseState>
	>({});
	const [steeringReady, setSteeringReady] = useState<Set<string>>(
		() => new Set(),
	);

	/** Drop the phase once real output arrives / the turn finalizes. */
	const clearPhase = useCallback((sessionId: string) => {
		setPhaseBySession((prev) => {
			if (!prev[sessionId]) return prev;
			const next = { ...prev };
			delete next[sessionId];
			return next;
		});
	}, []);

	/** Terminal only: the finished turn can no longer receive steering. */
	const clearSteering = useCallback((sessionId: string) => {
		setSteeringReady((prev) => {
			if (!prev.has(sessionId)) return prev;
			const next = new Set(prev);
			next.delete(sessionId);
			return next;
		});
	}, []);

	const applyStreamEvent = useCallback(
		(ev: AgentStreamEvent) => {
			if (!isChatOwnedSession(ev.sessionId)) return;
			const streamKind = ev.kind ?? "message";
			let parser = thinkParsersRef.current.get(ev.sessionId);
			if (!parser) {
				parser = new ThinkTagParser();
				thinkParsersRef.current.set(ev.sessionId, parser);
			}
			const slices = classifyStreamChunk(streamKind, ev.chunk, parser);
			if (slices.length === 0) return;
			// Real model output arrived — the loading phase is over.
			clearPhase(ev.sessionId);
			const buffer = streamBufferRef.current.get(ev.sessionId) ?? [];
			for (const slice of slices) {
				if (slice.text) buffer.push(slice);
			}
			if (!buffer.length) return;
			streamBufferRef.current.set(ev.sessionId, buffer);
			if (streamFlushFrameRef.current) return;
			streamFlushFrameRef.current = requestAnimationFrame(() => {
				streamFlushFrameRef.current = 0;
				flushAllStreamBuffers();
			});
		},
		[clearPhase, flushAllStreamBuffers, isChatOwnedSession, thinkParsersRef],
	);

	const applyToolEvent = useCallback(
		(ev: AgentToolEvent) => {
			if (!isChatOwnedSession(ev.sessionId)) return;
			clearPhase(ev.sessionId);
			updateSessionLinesOrdered(ev.sessionId, (prev) =>
				applyToolToLines(prev, {
					id: ev.toolCallId,
					title: ev.title,
					kind: ev.kind,
					status: ev.status,
					input: ev.input,
					output: ev.output,
					full: ev.full,
					subagent: ev.subagent,
				}),
			);

			// Promote pending ask-user tools to the bottom surface (hides free-text composer).
			// Surface priority: elicitation > Grok ext > tool; listeners clear tool on host asks.
			const questions = parseAskUserQuestions(ev.input);
			const pending = isPendingAskUserToolStatus(ev.status);
			if (questions && pending) {
				setToolAskUserRequest({
					toolCallId: ev.toolCallId,
					sessionId: ev.sessionId,
					questions,
				});
				return;
			}
			if (questions && !pending) {
				setToolAskUserRequest((prev) =>
					prev?.toolCallId === ev.toolCallId ? null : prev,
				);
			}
		},
		[clearPhase, isChatOwnedSession, updateSessionLinesOrdered],
	);

	const applyPlanEvent = useCallback(
		(ev: AgentPlanEvent) => {
			if (!isChatOwnedSession(ev.sessionId)) return;
			const toolCallId = ev.toolCallId ?? null;
			const retracts = toolCallId !== null && ev.entries.length === 0;
			const session = sessionStore
				.getState()
				.sessions.find((item) => item.id === ev.sessionId);
			if (!retracts && session?.status !== "running") return;
			if (!retracts) clearPhase(ev.sessionId);
			updateSessionLinesOrdered(ev.sessionId, (prev) => {
				// Withdrawal may reach the UI after settle; it only touches the row
				// that actually received this source's snapshot, never the active row.
				const owner = retracts
					? prev.findIndex(
							(line) =>
								line.kind === "agent" &&
								line.parts.some(
									(part) =>
										part.type === "plan" &&
										part.snapshots?.some((s) => s.toolCallId === toolCallId),
								),
						)
					: toolCallId === null
						? -1
						: findToolOwnerIndex(prev, toolCallId);
				if (retracts && owner < 0) return prev;
				// A planner's patch can arrive after steering has opened a new row.
				const index = owner >= 0 ? owner : findLastStreamingAgentIndex(prev);
				const line = prev[index];
				if (line?.kind !== "agent") {
					// A plan can be the first output. Seed the current user turn's
					// assistant row so later text/tools and completion use it too.
					if (!ev.entries.length || prev.at(-1)?.kind !== "user") return prev;
					return [
						...prev,
						{
							id: nextLineId("agent"),
							kind: "agent",
							parts: upsertPlanPart([], ev.entries, toolCallId),
							streaming: true,
						},
					];
				}
				const next = [...prev];
				next[index] = {
					...line,
					parts: upsertPlanPart(line.parts, ev.entries, toolCallId),
				};
				return next;
			});
		},
		[clearPhase, isChatOwnedSession, sessionStore, updateSessionLinesOrdered],
	);

	const deferSessionEvent = useCallback(
		(sessionId: string, event: PendingSessionEvent) => {
			const pending = pendingSessionEventsRef.current.get(sessionId) ?? [];
			pending.push(event);
			pendingSessionEventsRef.current.set(sessionId, pending);
		},
		[pendingSessionEventsRef],
	);

	const finalizeVisualTraces = useCallback(
		async (
			runtimeSessionId: string,
			outcome:
				| {
						kind: "completed";
						providerSessionId?: string | null;
						answerSnapshot?: string;
						sources?: string[];
				  }
				| {
						kind: "failed";
						error: string;
						providerSessionId?: string | null;
						answerSnapshot?: string;
				  },
		) => {
			const pending = takePendingVisualTraces(runtimeSessionId);
			if (!pending.length) return;
			await Promise.all(
				pending.map(async ({ paperAbsPath, traceId }) => {
					try {
						const current = await readPdfVisualTrace(paperAbsPath, traceId);
						if (!current) return;
						const next =
							outcome.kind === "completed"
								? completeTrace(current, {
										providerSessionId: outcome.providerSessionId ?? undefined,
										answerSnapshot: outcome.answerSnapshot,
										sources: outcome.sources,
									})
								: failTrace(current, {
										error: outcome.error,
										providerSessionId: outcome.providerSessionId ?? undefined,
										answerSnapshot: outcome.answerSnapshot,
									});
						await writePdfVisualTrace(paperAbsPath, next);
					} catch {
						// Trace persistence is best-effort; chat already completed.
					}
				}),
			);
		},
		[],
	);

	/** Finalize PDF selection → ask conversation cards created on this Agent turn. */
	const finalizeAskThreads = useCallback(
		async (
			runtimeSessionId: string,
			outcome:
				| {
						kind: "completed";
						answerSnapshot?: string;
						sources?: string[];
				  }
				| {
						kind: "failed";
						error: string;
						answerSnapshot?: string;
				  },
		) => {
			const pending = takePendingAskThreads(runtimeSessionId);
			if (!pending.length) return;
			const content =
				outcome.kind === "completed"
					? (outcome.answerSnapshot ?? "").trim()
					: (outcome.answerSnapshot ?? outcome.error).trim() || outcome.error;
			if (!content) return;
			const sources =
				outcome.kind === "completed" && outcome.sources?.length
					? outcome.sources.map((uri) => ({ uri }))
					: undefined;
			await Promise.all(
				pending.map(async ({ paperAbsPath, threadId }) => {
					try {
						const current = await readPdfAskThread(paperAbsPath, threadId);
						if (!current) return;
						const next = appendAskAssistantMessage(current, {
							content,
							agentSessionId: runtimeSessionId,
							sources,
						});
						await writePdfAskThread(paperAbsPath, next);
					} catch {
						// Ask card persistence is best-effort; chat already completed.
					}
				}),
			);
		},
		[],
	);

	const completeSession = useCallback(
		(ev: AgentResultPayload) => {
			if (!isChatOwnedSession(ev.sessionId)) return;
			clearPhase(ev.sessionId);
			clearSteering(ev.sessionId);
			const turnPaperRef = pendingPaperRefBySessionRef.current.get(
				ev.sessionId,
			);
			pendingPaperRefBySessionRef.current.delete(ev.sessionId);
			if (ev.providerSessionId) {
				const session = sessionStore
					.getState()
					.sessions.find((item) => item.id === ev.sessionId);
				if (session && session.providerSessionId !== ev.providerSessionId) {
					invalidateHarnessHistory(session.agentId);
				}
				// Durable source session for next turn (Host: resume or load).
				if (activeTabRef.current === ev.sessionId) {
					activeConversationRef.current = ev.providerSessionId;
				}
				setSessionHistory((prev) =>
					prev.map((item) =>
						item.id === ev.sessionId
							? { ...item, providerSessionId: ev.providerSessionId }
							: item,
					),
				);
			}
			const completed = sessionStore
				.getState()
				.sessions.find((item) => item.id === ev.sessionId);
			if (completed) {
				const durableId =
					ev.providerSessionId?.trim() ||
					completed.providerSessionId?.trim() ||
					completed.id;
				// It just answered, so an earlier "empty" mark must not keep it out
				// of history.
				forgetEmptyAcpSession(completed.agentId, durableId);
				persistSessionTurnMarkups(
					completed.agentId,
					durableId,
					completed.lines,
				);
				if (turnPaperRef && !completed.visualTraceId) {
					// The durable id is only knowable here, so the edge is written
					// under the same key telemetry uses. Visual mark sessions stay on
					// their sidecar binding.
					const metaKey = sessionMetaKey(completed.agentId, durableId);
					sessionMetaStore.getState().addSessionPaper(metaKey, turnPaperRef);
					sessionMetaStore
						.getState()
						.noteSessionTitle(metaKey, completed.title);
				}
			}
			if (ev.stopReason === "cancelled") {
				const cancelledLine: ChatLine = {
					id: nextLineId("sys"),
					kind: "system",
					text: t("messages.cancelled"),
				};
				updateSessionLinesOrdered(ev.sessionId, (prev) =>
					appendTerminalAfterStreaming(prev, cancelledLine),
				);
				setSessionHistory((prev) =>
					prev.map((item) =>
						item.id === ev.sessionId ? { ...item, status: "cancelled" } : item,
					),
				);
				void finalizeVisualTraces(ev.sessionId, {
					kind: "failed",
					error: t("messages.cancelled"),
					providerSessionId: ev.providerSessionId,
					answerSnapshot: ev.content,
				});
				void finalizeAskThreads(ev.sessionId, {
					kind: "failed",
					error: t("messages.cancelled"),
					answerSnapshot: ev.content,
				});
				return;
			}
			playCue("done");
			void notifySystem({
				title: i18n.t("app:notifications.agentDoneTitle"),
				body: completed?.title,
				key: `agent:${ev.sessionId}:done`,
			});
			thinkParsersRef.current.delete(ev.sessionId);
			updateSessionLinesOrdered(ev.sessionId, (prev) => {
				const next = [...prev];
				const streamingIndex = findLastStreamingAgentIndex(next);
				if (streamingIndex >= 0) {
					const last = next[streamingIndex];
					if (last?.kind === "agent") {
						let parts = failIncompleteTools(last.parts);
						if (last.steeredContinuation && !agentHasContent(parts)) {
							next.splice(streamingIndex, 1);
							const finalized = closeStaleTools(next);
							for (let i = streamingIndex - 1; i >= 0; i -= 1) {
								const earlier = finalized[i];
								if (earlier?.kind === "agent") {
									finalized[i] = {
										...earlier,
										sources: ev.sources ?? earlier.sources,
										promptOnly: ev.promptOnly ?? earlier.promptOnly,
										artifacts: ev.artifacts ?? earlier.artifacts,
										changedFiles: ev.changedFiles?.length
											? ev.changedFiles
											: earlier.changedFiles,
										telemetry: ev.telemetry ?? earlier.telemetry,
									};
									break;
								}
							}
							return finalized;
						}
						if (!last.steeredContinuation) {
							if (
								agentReasoningFromParts(parts).trim().length === 0 &&
								ev.reasoning &&
								ev.reasoning.trim().length > 0
							) {
								parts = [
									{
										type: "reasoning",
										id: nextPartId("reasoning"),
										text: ev.reasoning,
									},
									...parts,
								];
							}
							if (agentTextFromParts(parts).trim().length === 0) {
								const content = (ev.content ?? "").trim();
								if (content) {
									parts = [
										...parts,
										{
											type: "text",
											id: nextPartId("text"),
											text: ev.content || content,
										},
									];
								} else {
									// DeepSeek / ACP mis-tag: answer only arrived as thought chunks.
									parts = promoteOrphanThoughtToText(parts) as AgentPart[];
									if (
										agentTextFromParts(parts).trim().length === 0 &&
										!parts.some(
											(p) => p.type === "plan" && p.entries.length > 0,
										)
									) {
										parts = [
											...parts,
											{
												type: "text",
												id: nextPartId("text"),
												text: "(empty response)",
											},
										];
									}
								}
							}
						} else if (agentTextFromParts(parts).trim().length === 0) {
							// Keep continuation free of full-turn `ev.content` / `ev.reasoning`
							// (which include pre-steer output), only promoting orphan thoughts.
							parts = promoteOrphanThoughtToText(parts) as AgentPart[];
						}
						const { steeredContinuation: _ignored, ...rest } = last;
						next[streamingIndex] = {
							...rest,
							parts,
							sources: ev.sources,
							promptOnly: ev.promptOnly,
							artifacts: ev.artifacts,
							changedFiles: ev.changedFiles,
							telemetry: ev.telemetry ?? last.telemetry,
							streaming: false,
						};
						return closeStaleTools(next);
					}
				}
				return prev;
			});
			if (ev.telemetry) {
				const session = sessionStore
					.getState()
					.sessions.find((item) => item.id === ev.sessionId);
				if (session) {
					const durableId =
						ev.providerSessionId?.trim() ||
						session.providerSessionId?.trim() ||
						session.id;
					const metaKey = sessionMetaKey(session.agentId, durableId);
					sessionMetaStore
						.getState()
						.recordTurnTelemetry(metaKey, ev.telemetry);
				}
			}
			setSessionHistory((prev) =>
				prev.map((item) =>
					item.id === ev.sessionId ? { ...item, status: "completed" } : item,
				),
			);
			// A reply finished off screen stays unread: the session rail swaps the
			// harness mark for a completion dot until the user opens the session.
			const finished = sessionStore
				.getState()
				.sessions.find((item) => item.id === ev.sessionId);
			if (finished) {
				const metaKey = sessionMetaKey(
					finished.agentId,
					finished.providerSessionId?.trim() || finished.id,
				);
				if (isSessionOnScreen(ev.sessionId)) {
					sessionMetaStore.getState().markSessionSeen(metaKey);
				} else {
					sessionMetaStore.getState().noteTurnFinished(metaKey);
				}
			}
			void finalizeVisualTraces(ev.sessionId, {
				kind: "completed",
				providerSessionId: ev.providerSessionId,
				answerSnapshot: ev.content,
				sources: ev.sources,
			});
			void finalizeAskThreads(ev.sessionId, {
				kind: "completed",
				answerSnapshot: ev.content,
				sources: ev.sources,
			});
		},
		[
			activeConversationRef,
			activeTabRef,
			clearPhase,
			clearSteering,
			finalizeAskThreads,
			finalizeVisualTraces,
			isChatOwnedSession,
			isSessionOnScreen,
			pendingPaperRefBySessionRef,
			sessionStore,
			t,
			thinkParsersRef,
			updateSessionLinesOrdered,
			setSessionHistory,
		],
	);

	const failSession = useCallback(
		(sessionId: string, error: string) => {
			if (!isChatOwnedSession(sessionId)) return;
			playCue("error");
			void notifySystem({
				title: i18n.t("app:notifications.agentFailedTitle"),
				body: error,
				key: `agent:${sessionId}:failed`,
			});
			clearPhase(sessionId);
			clearSteering(sessionId);
			pendingPaperRefBySessionRef.current.delete(sessionId);
			const failed = sessionStore
				.getState()
				.sessions.find((item) => item.id === sessionId);
			if (failed) {
				persistSessionTurnMarkups(
					failed.agentId,
					failed.providerSessionId,
					failed.lines,
				);
			}
			const failedLine: ChatLine = errorChatLine(error);
			updateSessionLinesOrdered(sessionId, (prev) =>
				appendTerminalAfterStreaming(prev, failedLine),
			);
			setSessionHistory((prev) =>
				prev.map((item) =>
					item.id === sessionId ? { ...item, status: "failed" } : item,
				),
			);
			void finalizeVisualTraces(sessionId, {
				kind: "failed",
				error,
			});
			void finalizeAskThreads(sessionId, {
				kind: "failed",
				error,
			});
		},
		[
			clearPhase,
			clearSteering,
			finalizeAskThreads,
			finalizeVisualTraces,
			isChatOwnedSession,
			pendingPaperRefBySessionRef,
			sessionStore,
			updateSessionLinesOrdered,
			setSessionHistory,
		],
	);

	const shouldDeferTerminalEvent = useCallback(
		(sessionId: string) => {
			return shouldDeferSessionEvent({
				sessionId,
				submitting: submittingRef.current,
				pendingRuntimeSessionId: pendingSubmissionSessionIdRef.current,
				knownSessionIds: knownSessionIdsRef.current,
			});
		},
		[knownSessionIdsRef, pendingSubmissionSessionIdRef, submittingRef],
	);

	const flushAllStreamBuffersRef = useRef(flushAllStreamBuffers);
	flushAllStreamBuffersRef.current = flushAllStreamBuffers;
	// Latest callbacks for the window-level listeners. Left in place on unmount
	// so events during the gap still land in this scope's store.
	agentRuntimeListeners.set(listenerScopeKey, {
		shouldDeferTerminalEvent,
		deferSessionEvent,
		applyStreamEvent,
		applyToolEvent,
		applyPlanEvent,
		setUsage,
		setUsageBySession,
		setAcpCommandsByAgent,
		applyModelsEvent,
		applyCollaborationEvent,
		applyEffortEvent,
		applyFastModeEvent,
		completeSession,
		failSession,
		flushStreamBuffer,
		isChatOwnedSession,
		showCodexInstructionWarning: () =>
			notifyWarning(t("codexInstructionBudget.title"), {
				description: t("codexInstructionBudget.description"),
				id: CODEX_INSTRUCTION_BUDGET_PHASE,
				duration: Number.POSITIVE_INFINITY,
			}),
		setPhaseBySession,
		setSteeringReady,
		setAgentListenersReady,
		pendingTerminalEventsRef,
		sessionStore,
	});

	useEffect(() => {
		if (!isTauri()) return;
		bindAgentRuntimePagehide();
		onAgentScopeReleased(scopeId, () =>
			agentRuntimeListeners.delete(listenerScopeKey),
		);
		let active = true;
		void ensureAgentRuntimeListeners().then(
			() => {
				if (!active) return;
				agentRuntimeListeners
					.get(listenerScopeKey)
					?.setAgentListenersReady(true);
			},
			() => undefined,
		);
		return () => {
			active = false;
			if (streamFlushFrameRef.current) {
				cancelAnimationFrame(streamFlushFrameRef.current);
				streamFlushFrameRef.current = 0;
			}
			flushAllStreamBuffersRef.current();
		};
	}, [listenerScopeKey, scopeId]);

	return {
		toolAskUserRequest,
		setToolAskUserRequest,
		applyStreamEvent,
		applyToolEvent,
		applyPlanEvent,
		completeSession,
		failSession,
		flushStreamBuffer,
		isChatOwnedSession,
		phaseBySession,
		steeringReady,
	};
}
