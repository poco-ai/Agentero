import { createDisposableScope } from "@/lib/lifecycle/scope";
import { toSafeDisposer } from "@/lib/platform/tauri-events";
/**
 * Headless Agent session runtime controller (pure TS, zero React imports).
 *
 * Owns rAF stream delta batching, `<think>` tag parsing, ACP/native event
 * reduction, terminal turn settlement, audio/OS notification dispatch, and
 * window-level Tauri agent event listener multiplexing across mounted scopes.
 */

import type { TFunction } from "i18next";
import i18n from "@/i18n";
import {
	type AgentEffortChoice,
	type AgentModelChoice,
	type AgentPhaseState,
	type AgentPlanEvent,
	type AgentResultPayload,
	type AgentStreamEvent,
	type AgentToolEvent,
	CODEX_INSTRUCTION_BUDGET_PHASE,
	displayHistoryTitle,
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
	PERMISSION_DECLINED_RESTRICTED_PHASE,
	STEERING_STATUS_PHASE,
	saveCachedAcpCommands,
} from "@/lib/agent";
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
	type ChatSessionHistoryItem,
	errorChatLine,
	failIncompleteTools,
	findToolOwnerIndex,
	isPendingAskUserToolStatus,
	type PendingSessionEvent,
	type PendingTerminalEvent,
	parseAskUserQuestions,
	shouldDeferSessionEvent,
	type ToolAskUserRequest,
	upsertPlanPart,
} from "@/lib/agent/chat-state";
import { forgetEmptyAcpSession } from "@/lib/agent/history-title-cache";
import { nextLineId, nextPartId } from "@/lib/agent/ids";
import { notifyAgentTurnFinalized } from "@/lib/agent/runtime/turn-finalizers";
import { invalidateHarnessHistory } from "@/lib/agent/session-history-cache";
import {
	type SessionPaperRef,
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
import { notifyError, notifyInfo, notifyWarning } from "@/lib/platform/notify";
import { notifySystem } from "@/lib/system/notifications";
import { playCue } from "@/lib/ui/sound";

export type StateUpdater<T> = T | ((prev: T) => T);
export type StateSetter<T> = (update: StateUpdater<T>) => void;
export type MutableBox<T> = { current: T };

export type AgentRuntimeRefs = {
	activeConversationRef: MutableBox<string | null>;
	activeTabRef: MutableBox<string>;
	knownSessionIdsRef: MutableBox<Set<string>>;
	pendingPaperRefBySessionRef: MutableBox<Map<string, SessionPaperRef>>;
	pendingSessionEventsRef: MutableBox<Map<string, PendingSessionEvent[]>>;
	pendingSubmissionSessionIdRef: MutableBox<string | null>;
	pendingTerminalEventsRef: MutableBox<Map<string, PendingTerminalEvent>>;
	sessionHistoryRef: MutableBox<ChatSessionHistoryItem[]>;
	submittingRef: MutableBox<boolean>;
	thinkParsersRef: MutableBox<Map<string, ThinkTagParser>>;
};

export type AgentSessionControllerOptions = {
	scopeId: string | null;
	sessionStore: AgentSessionStoreApi;
	refs: AgentRuntimeRefs;
	t: TFunction<"agent", undefined>;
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
	setUsage: StateSetter<{ used: number; size: number } | null>;
	setUsageBySession: StateSetter<
		Record<string, { used: number; size: number }>
	>;
	setAcpCommandsByAgent: StateSetter<Record<string, AcpCommand[]>>;
	setAgentListenersReady: StateSetter<boolean>;
	setToolAskUserRequest: StateSetter<ToolAskUserRequest | null>;
	setPhaseBySession: StateSetter<Record<string, AgentPhaseState>>;
	setSteeringReady: StateSetter<Set<string>>;
};

export type AgentSessionController = {
	applyStreamEvent: (ev: AgentStreamEvent) => void;
	applyToolEvent: (ev: AgentToolEvent) => void;
	applyPlanEvent: (ev: AgentPlanEvent) => void;
	completeSession: (ev: AgentResultPayload) => void;
	failSession: (sessionId: string, error: string) => void;
	flushStreamBuffer: (sessionId: string) => void;
	flushAllStreamBuffers: () => void;
	isChatOwnedSession: (sessionId: string) => boolean;
	shouldDeferTerminalEvent: (sessionId: string) => boolean;
	deferSessionEvent: (sessionId: string, event: PendingSessionEvent) => void;
	disposeStreamFlush: () => void;
	toRuntimeListener: () => AgentRuntimeListener;
};

/** Mark any running/pending tools on streaming agent lines as failed/settled. */
export function closeStaleTools(lines: ChatLine[]): ChatLine[] {
	return lines.map((line) => {
		if (line.kind !== "agent") return line;
		const parts = failIncompleteTools(line.parts);
		return parts === line.parts && !line.streaming
			? line
			: { ...line, parts, streaming: false };
	});
}

/** Drop an empty streaming placeholder and append a terminal system/error line. */
export function appendTerminalAfterStreaming(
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
export type AgentRuntimeListener = {
	shouldDeferTerminalEvent: (sessionId: string) => boolean;
	deferSessionEvent: (sessionId: string, event: PendingSessionEvent) => void;
	applyStreamEvent: (ev: AgentStreamEvent) => void;
	applyToolEvent: (ev: AgentToolEvent) => void;
	applyPlanEvent: (ev: AgentPlanEvent) => void;
	setUsage: StateSetter<{ used: number; size: number } | null>;
	setUsageBySession: StateSetter<
		Record<string, { used: number; size: number }>
	>;
	setAcpCommandsByAgent: StateSetter<Record<string, AcpCommand[]>>;
	applyModelsEvent: AgentSessionControllerOptions["applyModelsEvent"];
	applyEffortEvent: AgentSessionControllerOptions["applyEffortEvent"];
	applyFastModeEvent: AgentSessionControllerOptions["applyFastModeEvent"];
	completeSession: (ev: AgentResultPayload) => void;
	failSession: (sessionId: string, error: string) => void;
	flushStreamBuffer: (sessionId: string) => void;
	isChatOwnedSession: (sessionId: string) => boolean;
	showCodexInstructionWarning: () => void;
	showRestrictedPermissionDeclined: (action?: string | null) => void;
	setPhaseBySession: StateSetter<Record<string, AgentPhaseState>>;
	setSteeringReady: StateSetter<Set<string>>;
	setAgentListenersReady: StateSetter<boolean>;
	pendingTerminalEventsRef: MutableBox<Map<string, PendingTerminalEvent>>;
	sessionStore: AgentSessionStoreApi;
};

const agentRuntimeListeners = new Map<string, AgentRuntimeListener>();

let agentRuntimeListenPromise: Promise<void> | null = null;
let runtimeScope: ReturnType<typeof createDisposableScope> | null = null;
let agentRuntimePageHidden = false;
let agentRuntimePagehideBound = false;

export function registerAgentRuntimeScope(
	scopeKey: string,
	listener: AgentRuntimeListener,
): void {
	agentRuntimeListeners.set(scopeKey, listener);
}

export function unregisterAgentRuntimeScope(scopeKey: string): void {
	agentRuntimeListeners.delete(scopeKey);
}

export function getAgentRuntimeScope(
	scopeKey: string,
): AgentRuntimeListener | undefined {
	return agentRuntimeListeners.get(scopeKey);
}

export function bindAgentRuntimePagehide(): void {
	if (agentRuntimePagehideBound || typeof window === "undefined") return;
	agentRuntimePagehideBound = true;
	window.addEventListener("pagehide", () => {
		agentRuntimePageHidden = true;
		runtimeScope?.dispose();
	});
}

async function subscribeAgentRuntimeListeners(): Promise<void> {
	if (agentRuntimePageHidden) return;
	const scope = createDisposableScope();
	runtimeScope = scope;
	const pendingSubs: Promise<void>[] = [];
	const collect = (pending: Promise<() => void>) => {
		const dispose = toSafeDisposer(pending);
		scope.onDispose(dispose);
		pendingSubs.push(dispose.ready);
	};
	try {
		collect(
			listenAgentStream((ev) => {
				if (!scope.isActive()) return;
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
		collect(
			listenAgentTool((ev) => {
				if (!scope.isActive()) return;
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
		collect(
			listenAgentPlan((ev) => {
				if (!scope.isActive()) return;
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
		collect(
			listenAgentUsage((ev) => {
				if (!scope.isActive()) return;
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
		collect(
			listenAgentCommands((ev) => {
				if (!scope.isActive()) return;
				const mapped = mapAcpCommands(ev.commands);
				saveCachedAcpCommands(ev.agentId, mapped);
				for (const listener of agentRuntimeListeners.values()) {
					listener.setAcpCommandsByAgent((prev) => ({
						...prev,
						[ev.agentId]: mapped,
					}));
				}
			}),
		);
		collect(
			listenAgentSessionInfo((ev) => {
				if (!scope.isActive()) return;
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
		collect(
			listenAgentModels((ev) => {
				if (!scope.isActive()) return;
				for (const listener of agentRuntimeListeners.values()) {
					listener.applyModelsEvent(ev);
				}
			}),
		);
		collect(
			listenAgentEffort((ev) => {
				if (!scope.isActive()) return;
				for (const listener of agentRuntimeListeners.values()) {
					listener.applyEffortEvent(ev);
				}
			}),
		);
		collect(
			listenAgentFastMode((ev) => {
				if (!scope.isActive()) return;
				for (const listener of agentRuntimeListeners.values()) {
					listener.applyFastModeEvent(ev);
				}
			}),
		);
		collect(
			listenAgentCompleted((ev) => {
				if (!scope.isActive()) return;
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
		collect(
			listenAgentFailed((ev) => {
				if (!scope.isActive()) return;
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
		collect(
			listenAgentStatus((ev) => {
				if (!scope.isActive()) return;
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
										: notifyInfo;
							show(
								ev.detail === "agentero:session-replaced"
									? i18n.t("agent:sessionReplaced")
									: ev.detail,
							);
						}
						continue;
					}
					if (ev.phase === CODEX_INSTRUCTION_BUDGET_PHASE) {
						listener.showCodexInstructionWarning();
						continue;
					}
					if (ev.phase === PERMISSION_DECLINED_RESTRICTED_PHASE) {
						listener.showRestrictedPermissionDeclined(ev.detail);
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
		await Promise.all(pendingSubs);
	} catch (error) {
		scope.dispose();
		if (runtimeScope === scope) runtimeScope = null;
		throw error;
	}
}

/** Start the window subscription, or wait if a mount is already in `listen`. */
export function ensureAgentRuntimeListeners(): Promise<void> {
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

/**
 * Create a headless session runtime controller for one panel scope.
 * Reads live callbacks/refs through `getOptions` so method identities stay
 * stable across React renders.
 */
export function createAgentSessionController(
	getOptions: () => AgentSessionControllerOptions,
): AgentSessionController {
	/**
	 * Streamed chunks arrive ~25×/s and each one used to trigger a store update
	 * plus a full panel re-render. Buffer the classified slices per session and
	 * flush once per animation frame so streaming aligns with the render loop.
	 * Non-stream updates flush the buffer first, preserving event order.
	 */
	const streamBuffer = new Map<string, StreamSlice[]>();
	let streamFlushFrame = 0;

	/**
	 * Whether this panel's own active session is actually on screen. Every Zen
	 * slot stays mounted behind its Dockview tab, so a mounted panel is not
	 * enough: the reply counts as read only in the focused, active slot.
	 */
	const isSessionOnScreen = (sessionId: string): boolean => {
		const { refs, scopeId } = getOptions();
		if (refs.activeTabRef.current !== sessionId) return false;
		if (typeof document !== "undefined" && !document.hasFocus()) {
			return false;
		}
		const slotId = scopeId?.startsWith("zen:")
			? scopeId.slice("zen:".length)
			: null;
		if (!slotId) return true;
		return zenStore.getState().activeSlotId === slotId;
	};

	const updateSessionLines = (
		sessionId: string,
		update: (lines: ChatLine[]) => ChatLine[],
	): void => {
		getOptions().sessionStore.getState().updateSessionLines(sessionId, update);
	};

	const flushStreamBuffer = (sessionId: string): void => {
		const buffer = streamBuffer.get(sessionId);
		if (!buffer?.length) return;
		streamBuffer.delete(sessionId);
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
	};

	const flushAllStreamBuffers = (): void => {
		for (const sessionId of [...streamBuffer.keys()]) {
			flushStreamBuffer(sessionId);
		}
	};

	const updateSessionLinesOrdered = (
		sessionId: string,
		update: (lines: ChatLine[]) => ChatLine[],
	): void => {
		flushStreamBuffer(sessionId);
		updateSessionLines(sessionId, update);
	};

	/** Only composer-owned sessions (or pending submit) update the chat transcript. */
	const isChatOwnedSession = (sessionId: string): boolean => {
		const { refs } = getOptions();
		if (refs.knownSessionIdsRef.current.has(sessionId)) return true;
		if (refs.pendingSubmissionSessionIdRef.current === sessionId) return true;
		if (refs.activeTabRef.current === sessionId && sessionId !== "draft")
			return true;
		return refs.sessionHistoryRef.current.some((item) => item.id === sessionId);
	};

	const clearPhase = (sessionId: string): void => {
		getOptions().setPhaseBySession((prev) => {
			if (!prev[sessionId]) return prev;
			const next = { ...prev };
			delete next[sessionId];
			return next;
		});
	};

	const clearSteering = (sessionId: string): void => {
		getOptions().setSteeringReady((prev) => {
			if (!prev.has(sessionId)) return prev;
			const next = new Set(prev);
			next.delete(sessionId);
			return next;
		});
	};

	const applyStreamEvent = (ev: AgentStreamEvent): void => {
		if (!isChatOwnedSession(ev.sessionId)) return;
		const { refs } = getOptions();
		const streamKind = ev.kind ?? "message";
		let parser = refs.thinkParsersRef.current.get(ev.sessionId);
		if (!parser) {
			parser = new ThinkTagParser();
			refs.thinkParsersRef.current.set(ev.sessionId, parser);
		}
		const slices = classifyStreamChunk(streamKind, ev.chunk, parser);
		if (slices.length === 0) return;
		// Real model output arrived — the loading phase is over.
		clearPhase(ev.sessionId);
		const buffer = streamBuffer.get(ev.sessionId) ?? [];
		for (const slice of slices) {
			if (slice.text) buffer.push(slice);
		}
		if (!buffer.length) return;
		streamBuffer.set(ev.sessionId, buffer);
		if (streamFlushFrame) return;
		streamFlushFrame = requestAnimationFrame(() => {
			streamFlushFrame = 0;
			flushAllStreamBuffers();
		});
	};

	const applyToolEvent = (ev: AgentToolEvent): void => {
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
		const { setToolAskUserRequest } = getOptions();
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
	};

	const applyPlanEvent = (ev: AgentPlanEvent): void => {
		if (!isChatOwnedSession(ev.sessionId)) return;
		const toolCallId = ev.toolCallId ?? null;
		const retracts = toolCallId !== null && ev.entries.length === 0;
		const session = getOptions()
			.sessionStore.getState()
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
	};

	const deferSessionEvent = (
		sessionId: string,
		event: PendingSessionEvent,
	): void => {
		const { refs } = getOptions();
		const pending = refs.pendingSessionEventsRef.current.get(sessionId) ?? [];
		pending.push(event);
		refs.pendingSessionEventsRef.current.set(sessionId, pending);
	};

	const completeSession = (ev: AgentResultPayload): void => {
		if (!isChatOwnedSession(ev.sessionId)) return;
		const { refs, sessionStore, setSessionHistory, t } = getOptions();
		clearPhase(ev.sessionId);
		clearSteering(ev.sessionId);
		const turnPaperRef = refs.pendingPaperRefBySessionRef.current.get(
			ev.sessionId,
		);
		refs.pendingPaperRefBySessionRef.current.delete(ev.sessionId);
		if (ev.providerSessionId) {
			const session = sessionStore
				.getState()
				.sessions.find((item) => item.id === ev.sessionId);
			if (session && session.providerSessionId !== ev.providerSessionId) {
				invalidateHarnessHistory(session.agentId);
			}
			// Durable source session for next turn (Host: resume or load).
			if (refs.activeTabRef.current === ev.sessionId) {
				refs.activeConversationRef.current = ev.providerSessionId;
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
			persistSessionTurnMarkups(completed.agentId, durableId, completed.lines);
			if (turnPaperRef && !completed.visualTraceId) {
				// The durable id is only knowable here, so the edge is written
				// under the same key telemetry uses. Visual mark sessions stay on
				// their sidecar binding.
				const metaKey = sessionMetaKey(completed.agentId, durableId);
				sessionMetaStore.getState().addSessionPaper(metaKey, turnPaperRef);
				sessionMetaStore.getState().noteSessionTitle(metaKey, completed.title);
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
			void notifyAgentTurnFinalized(ev.sessionId, {
				kind: "failed",
				error: t("messages.cancelled"),
				providerSessionId: ev.providerSessionId,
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
		refs.thinkParsersRef.current.delete(ev.sessionId);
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
									!parts.some((p) => p.type === "plan" && p.entries.length > 0)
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
				sessionMetaStore.getState().recordTurnTelemetry(metaKey, ev.telemetry);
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
		void notifyAgentTurnFinalized(ev.sessionId, {
			kind: "completed",
			providerSessionId: ev.providerSessionId,
			answerSnapshot: ev.content,
			sources: ev.sources,
		});
	};

	const failSession = (sessionId: string, error: string): void => {
		if (!isChatOwnedSession(sessionId)) return;
		const { refs, sessionStore, setSessionHistory } = getOptions();
		playCue("error");
		void notifySystem({
			title: i18n.t("app:notifications.agentFailedTitle"),
			body: error,
			key: `agent:${sessionId}:failed`,
		});
		clearPhase(sessionId);
		clearSteering(sessionId);
		refs.pendingPaperRefBySessionRef.current.delete(sessionId);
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
		void notifyAgentTurnFinalized(sessionId, {
			kind: "failed",
			error,
		});
	};

	const shouldDeferTerminalEvent = (sessionId: string): boolean => {
		const { refs } = getOptions();
		return shouldDeferSessionEvent({
			sessionId,
			submitting: refs.submittingRef.current,
			pendingRuntimeSessionId: refs.pendingSubmissionSessionIdRef.current,
			knownSessionIds: refs.knownSessionIdsRef.current,
		});
	};

	const disposeStreamFlush = (): void => {
		if (streamFlushFrame) {
			cancelAnimationFrame(streamFlushFrame);
			streamFlushFrame = 0;
		}
		flushAllStreamBuffers();
	};

	const toRuntimeListener = (): AgentRuntimeListener => {
		const opts = getOptions();
		return {
			shouldDeferTerminalEvent,
			deferSessionEvent,
			applyStreamEvent,
			applyToolEvent,
			applyPlanEvent,
			setUsage: opts.setUsage,
			setUsageBySession: opts.setUsageBySession,
			setAcpCommandsByAgent: opts.setAcpCommandsByAgent,
			applyModelsEvent: opts.applyModelsEvent,
			applyEffortEvent: opts.applyEffortEvent,
			applyFastModeEvent: opts.applyFastModeEvent,
			completeSession,
			failSession,
			flushStreamBuffer,
			isChatOwnedSession,
			showCodexInstructionWarning: () =>
				notifyWarning(opts.t("codexInstructionBudget.title"), {
					description: opts.t("codexInstructionBudget.description"),
					id: CODEX_INSTRUCTION_BUDGET_PHASE,
					duration: Number.POSITIVE_INFINITY,
				}),
			showRestrictedPermissionDeclined: (action) =>
				notifyWarning(
					opts.t("permission.restrictedDeclinedTitle", {
						action: action?.trim() || opts.t("permission.defaultAction"),
					}),
					{
						description: opts.t("permission.restrictedDeclinedHint"),
						id: PERMISSION_DECLINED_RESTRICTED_PHASE,
						duration: 8000,
					},
				),
			setPhaseBySession: opts.setPhaseBySession,
			setSteeringReady: opts.setSteeringReady,
			setAgentListenersReady: opts.setAgentListenersReady,
			pendingTerminalEventsRef: opts.refs.pendingTerminalEventsRef,
			sessionStore: opts.sessionStore,
		};
	};

	return {
		applyStreamEvent,
		applyToolEvent,
		applyPlanEvent,
		completeSession,
		failSession,
		flushStreamBuffer,
		flushAllStreamBuffers,
		isChatOwnedSession,
		shouldDeferTerminalEvent,
		deferSessionEvent,
		disposeStreamFlush,
		toRuntimeListener,
	};
}
