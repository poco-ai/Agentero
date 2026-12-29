/**
 * Single source of truth for Agent chat sessions.
 *
 * PDF visual-annotation modal and the right-rail Agent panel both read/write
 * here — they are two views of the same conversation, not two stores to sync.
 *
 * Invariant: transcript text lives ONLY on `sessions[i].lines`.
 * `getLines(state)` derives the active transcript — never a second copy.
 */

import { createStore, type StoreApi } from "zustand/vanilla";

import type {
	AskUserRequest,
	ElicitationRequest,
	PermissionRequest,
	PromptImage,
} from "@/lib/agent/api";
import type {
	ChatLine,
	ChatSessionHistoryItem,
	SuggestionKey,
} from "@/lib/agent/chat-state";
import { clearSelectionChatVaultState } from "@/lib/agent/selection-chat-store";
import type { SelectionContext } from "@/lib/agent/selection-store";
import type { VisualDraft } from "@/lib/agent/visual-context-store";

export type AgentSessionRecord = ChatSessionHistoryItem & {
	/** When set, this session is the pin-modal transcript for that mark. */
	visualTraceId?: string;
	/** In-memory follow-ups leave with this conversation on delete or handoff. */
	queuedPrompts?: QueuedPrompt[];
	/** Absolute paper path for mark projection (optional). */
	paperAbsPath?: string;
};

/** One turn requested from outside the Agent panel (e.g. PDF pin modal). */
export type AgentTurnRequest = {
	nonce: number;
	/** User-visible text (and/or visual drafts via images + prompt). */
	text: string;
	/**
	 * When set, continue/create the session bound to this visual mark id.
	 * Modal and sidebar share that session.
	 */
	visualTraceId?: string;
	paperAbsPath?: string;
	/** Prefer this agent (pdfAsk / panel selection). */
	agentId?: string;
	modelId?: string;
	/** Title for a newly created session. */
	title?: string;
	/** Existing provider session to continue (session/load|resume). */
	providerSessionId?: string;
	/** Seed lines when opening an existing mark into the shared store. */
	seedLines?: ChatLine[];
	/**
	 * Same drafts as composer visual chips — send path already knows how to
	 * attach images + build the annotation prompt.
	 */
	visualDrafts?: VisualDraft[];
	/** Optional images if not using visualDrafts. */
	images?: PromptImage[];
	/** Enqueue into the active session waitlist if a turn is currently running. */
	queueIfBusy?: boolean;
};

/** Context and attachments are frozen at enqueue, before the live draft changes. */
export type QueuedPrompt = {
	/** Reserve the head during dispatch. Unaccepted attempts need an explicit retry. */
	delivery?: "sending" | "failed";
	/** Presence, including an empty string, holds this item until Save or Cancel. */
	editText?: string;
	id: string;
	text: string;
	workflow?: string;
	contextPaths: string[];
	passiveFilePath?: string | null;
	skillIds: string[];
	selections: SelectionContext[];
	visualDrafts: VisualDraft[];
	images?: PromptImage[];
};

/**
 * Composer, queue, and unanswered interactive requests carried with a
 * main → feature-window snapshot. Chat lines stay on `sessions`; `running`
 * is derived from the active session's `status`, not a separate id set.
 */
export type AgentSessionHandoffSlice = {
	targetInstance: string;
	vaultPath: string | null;
	deliveryId: string;
	sourceLabel: string;
	targetLabel: string;
	providerSessionId: string | null;
	localSessionId: string;
	agentId: string | null;
	running: boolean;
	composerText: string;
	composerStarter?: SuggestionKey;
	mentions: string[];
	composerSkillIds: string[];
	includeSelectedFile: boolean;
	excludedFilePath?: string;
	images: PromptImage[];
	visualRefs: VisualDraft[];
	queue: QueuedPrompt[];
	permissionRequestId: string | null;
	elicitationRequestId: string | null;
	askUserRequestId: string | null;
	elicitationRequest: ElicitationRequest | null;
	askUserRequest: AskUserRequest | null;
};

export type AgentSessionHandoffApplyInput = {
	sessions: AgentSessionRecord[];
	activeTabId: string;
	holdQueues?: boolean;
	draftLines?: ChatLine[];
	permissionRequest?: PermissionRequest | null;
} & Partial<AgentSessionHandoffSlice>;

const EMPTY_QUEUE: QueuedPrompt[] = [];

/** Normal sends claim the head. Steering can claim any plain-text item. */
export function isQueueSending(queue: QueuedPrompt[] | undefined): boolean {
	return queue?.some((item) => item.delivery === "sending") ?? false;
}

/** Select only the active queue so a streamed chunk cannot re-render the composer. */
export function getMessageQueue(s: AgentSessionStore): QueuedPrompt[] {
	if (s.activeTabId === "draft") return s.draftQueue;
	return (
		s.sessions.find((row) => row.id === s.activeTabId)?.queuedPrompts ??
		EMPTY_QUEUE
	);
}

/** Stable empty transcript (selector equality). */
export const EMPTY_CHAT_LINES: ChatLine[] = [];

export function getActiveLines(
	sessions: AgentSessionRecord[],
	activeTabId: string,
	draftLines: ChatLine[] = EMPTY_CHAT_LINES,
): ChatLine[] {
	if (activeTabId === "draft") {
		return draftLines.length ? draftLines : EMPTY_CHAT_LINES;
	}
	const session = sessions.find((item) => item.id === activeTabId);
	return session?.lines ?? EMPTY_CHAT_LINES;
}

export type AgentSessionStore = {
	sessions: AgentSessionRecord[];
	activeTabId: string;
	/** Pause follow-ups while the user confirms or retries a deletion. */
	pendingDeleteId: string | null;
	/** Freeze new queue dispatches between the target's ready and the host rebind. */
	handingOff: boolean;
	/** Active session id whose transcript is being restored via session/load. */
	hydratingSessionId: string | null;
	/**
	 * Optimistic transcript while activeTabId is still "draft" (before runOnce
	 * returns a runtime session id). Cleared when leaving draft.
	 */
	draftLines: ChatLine[];
	/** External turns may enqueue against a not-yet-accepted draft. */
	draftQueue: QueuedPrompt[];
	updateQueue: (
		id: string,
		update: (queue: QueuedPrompt[]) => QueuedPrompt[],
	) => void;
	/** Unanswered ask-mode permission. Survives Agent panel unmount in this window. */
	permissionRequest: PermissionRequest | null;
	/**
	 * Last main → feature-window snapshot applied in this webview.
	 * Null until a handoff is accepted. The panel hydrates composer UI from it.
	 */
	handoff: AgentSessionHandoffSlice | null;

	setSessions: (
		update:
			| AgentSessionRecord[]
			| ((prev: AgentSessionRecord[]) => AgentSessionRecord[]),
	) => void;
	setActiveTabId: (id: string) => void;
	setHydratingSessionId: (id: string | null) => void;
	/** Start an empty draft without mutating the transcript of the active session. */
	startDraft: () => void;
	/** Replace/update lines for the active tab (draft or session row). */
	setLines: (update: ChatLine[] | ((prev: ChatLine[]) => ChatLine[])) => void;
	setPermissionRequest: (
		update:
			| PermissionRequest
			| null
			| ((prev: PermissionRequest | null) => PermissionRequest | null),
	) => void;

	/** Upsert one session and optionally make it active. */
	upsertSession: (
		session: AgentSessionRecord,
		opts?: { activate?: boolean },
	) => void;
	/** Atomically publish a loaded transcript and make that history item active. */
	hydrateAndActivateSession: (
		session: AgentSessionRecord,
		lines: ChatLine[],
		title?: string,
	) => void;
	/** Patch lines on a session by id (stream correlation or product id). */
	updateSessionLines: (
		sessionId: string,
		update: (lines: ChatLine[]) => ChatLine[],
	) => void;
	findByVisualTraceId: (traceId: string) => AgentSessionRecord | undefined;
	findByProviderSessionId: (
		providerSessionId: string,
	) => AgentSessionRecord | undefined;

	// --- Turn bridge: panel registers handler; modal (etc.) requests turns ---
	turnRequest: AgentTurnRequest | null;
	/** Handler lives outside React state so register/unregister does not re-render. */
	_sendHandler: ((req: AgentTurnRequest) => Promise<boolean>) | null;
	registerSendHandler: (
		handler: ((req: AgentTurnRequest) => Promise<boolean>) | null,
	) => void;
	/** Clear the handler only when it still belongs to the closing panel. */
	releaseSendHandler: (
		handler: (req: AgentTurnRequest) => Promise<boolean>,
	) => void;
	/** Queue a turn; panel handler runs it through the real send pipeline. */
	requestTurn: (input: Omit<AgentTurnRequest, "nonce">) => number;
	clearTurnRequest: () => void;
};

let turnNonce = 0;

export type AgentSessionStoreApi = StoreApi<AgentSessionStore>;

/**
 * One chat surface's session store. The right rail uses the shared
 * {@link agentSessionStore}; each Zen conversation slot owns its own, so
 * surfaces never fight over `activeTabId` or the turn bridge.
 */
export function createAgentSessionStore(): AgentSessionStoreApi {
	/** Non-reactive handler slot — mutating this must not call set(). */
	let sendHandlerSlot: ((req: AgentTurnRequest) => Promise<boolean>) | null =
		null;
	return createStore<AgentSessionStore>((set, get) => ({
		sessions: [],
		activeTabId: "draft",
		pendingDeleteId: null,
		handingOff: false,
		hydratingSessionId: null,
		draftLines: EMPTY_CHAT_LINES,
		draftQueue: EMPTY_QUEUE,
		permissionRequest: null,
		handoff: null,
		turnRequest: null,
		_sendHandler: null,

		setSessions: (update) =>
			set((s) => {
				const sessions =
					typeof update === "function" ? update(s.sessions) : update;
				if (sessions === s.sessions) return s;
				return { sessions };
			}),

		updateQueue: (id, update) =>
			set((s) => {
				if (id === "draft") {
					if (s.activeTabId !== id) return s;
					return { draftQueue: update(s.draftQueue) };
				}
				const index = s.sessions.findIndex((row) => row.id === id);
				if (index < 0) return s;
				const row = s.sessions[index];
				const queue = update(row.queuedPrompts ?? EMPTY_QUEUE);
				if (queue === row.queuedPrompts) return s;
				const sessions = s.sessions.slice();
				sessions[index] = {
					...row,
					queuedPrompts: queue.length ? queue : undefined,
				};
				return { sessions };
			}),

		setActiveTabId: (id) =>
			set((s) => {
				if (s.activeTabId === id) return s;
				// Leaving draft discards optimistic draft transcript.
				if (
					id !== "draft" &&
					(s.draftLines !== EMPTY_CHAT_LINES || s.draftQueue.length)
				) {
					return {
						activeTabId: id,
						draftLines: EMPTY_CHAT_LINES,
						draftQueue: EMPTY_QUEUE,
					};
				}
				return { activeTabId: id };
			}),

		setHydratingSessionId: (id) =>
			set((s) =>
				s.hydratingSessionId === id ? s : { hydratingSessionId: id },
			),

		startDraft: () =>
			set({
				activeTabId: "draft",
				hydratingSessionId: null,
				draftLines: EMPTY_CHAT_LINES,
				draftQueue: EMPTY_QUEUE,
			}),

		setLines: (update) =>
			set((s) => {
				if (s.activeTabId === "draft") {
					const prevLines = s.draftLines;
					const nextLines =
						typeof update === "function" ? update(prevLines) : update;
					if (nextLines === prevLines) return s;
					return {
						draftLines: nextLines.length === 0 ? EMPTY_CHAT_LINES : nextLines,
					};
				}
				const idx = s.sessions.findIndex((item) => item.id === s.activeTabId);
				if (idx < 0) return s;
				const prevLines = s.sessions[idx].lines;
				const nextLines =
					typeof update === "function" ? update(prevLines) : update;
				if (nextLines === prevLines) return s;
				const sessions = s.sessions.slice();
				sessions[idx] = { ...sessions[idx], lines: nextLines };
				return { sessions };
			}),

		setPermissionRequest: (update) =>
			set((s) => {
				const permissionRequest =
					typeof update === "function" ? update(s.permissionRequest) : update;
				if (permissionRequest === s.permissionRequest) return s;
				return { permissionRequest };
			}),

		upsertSession: (session, opts) => {
			set((s) => {
				const idx = s.sessions.findIndex((item) => item.id === session.id);
				const sessions =
					idx >= 0
						? s.sessions.map((item, i) => (i === idx ? session : item))
						: [session, ...s.sessions.filter((item) => item.id !== session.id)];
				const activate = opts?.activate !== false;
				if (activate) {
					return {
						sessions,
						activeTabId: session.id,
					};
				}
				if (sessions === s.sessions) return s;
				return { sessions };
			});
		},

		hydrateAndActivateSession: (session, lines, title) => {
			set((s) => {
				const idx = s.sessions.findIndex(
					(item) => item.id === session.id && item.agentId === session.agentId,
				);
				const current = idx >= 0 ? s.sessions[idx] : undefined;
				const hydrated = {
					...session,
					...current,
					...(title !== undefined ? { title } : {}),
					lines,
				};
				const sessions =
					idx >= 0
						? s.sessions.map((item, i) => (i === idx ? hydrated : item))
						: [hydrated, ...s.sessions];
				return {
					sessions,
					activeTabId: hydrated.id,
					hydratingSessionId: null,
					draftLines: EMPTY_CHAT_LINES,
					draftQueue: EMPTY_QUEUE,
				};
			});
		},

		updateSessionLines: (sessionId, update) => {
			set((s) => {
				const idx = s.sessions.findIndex((item) => item.id === sessionId);
				if (idx < 0) return s;
				const prevLines = s.sessions[idx].lines;
				const nextLines = update(prevLines);
				if (nextLines === prevLines) return s;
				const sessions = s.sessions.slice();
				sessions[idx] = { ...sessions[idx], lines: nextLines };
				return { sessions };
			});
		},

		findByVisualTraceId: (traceId) =>
			get().sessions.find((s) => s.visualTraceId === traceId),

		findByProviderSessionId: (providerSessionId) =>
			get().sessions.find((s) => s.providerSessionId === providerSessionId),

		registerSendHandler: (handler) => {
			// Non-reactive: do not call set() — avoids re-render storms on mount.
			sendHandlerSlot = handler;
			get()._sendHandler = handler;
			const pending = get().turnRequest;
			if (handler && pending) {
				void handler(pending).finally(() => {
					if (get().turnRequest?.nonce === pending.nonce) {
						set({ turnRequest: null });
					}
				});
			}
		},

		releaseSendHandler: (handler) => {
			// A cross-dock move briefly mounts the destination before the source
			// unmounts; the source must not clear the destination's handler.
			if (sendHandlerSlot !== handler && get()._sendHandler !== handler) return;
			sendHandlerSlot = null;
			get()._sendHandler = null;
		},

		requestTurn: (input) => {
			turnNonce += 1;
			const req: AgentTurnRequest = { ...input, nonce: turnNonce };
			const handler = sendHandlerSlot ?? get()._sendHandler;
			set({ turnRequest: req });
			if (handler) {
				void handler(req).finally(() => {
					if (get().turnRequest?.nonce === req.nonce) {
						set({ turnRequest: null });
					}
				});
			}
			return req.nonce;
		},

		clearTurnRequest: () => set({ turnRequest: null }),
	}));
}

/** The right-rail (and Agent feature window) store; PDF pins talk to this one. */
export const agentSessionStore = createAgentSessionStore();

export type AgentSessionScope = {
	store: AgentSessionStoreApi;
	/**
	 * Null for the shared rail store. Other surfaces namespace composer drafts
	 * with it and skip app-wide inputs (pinned selections, chrome, handoff).
	 */
	scopeId: string | null;
};

/** Whether the active tab's session has a turn in flight. */
export function isActiveTabRunning(s: AgentSessionStore): boolean {
	return s.sessions.some(
		(session) => session.id === s.activeTabId && session.status === "running",
	);
}

export function getAgentSessionState(): AgentSessionStore {
	return agentSessionStore.getState();
}

/**
 * Whether this feature-window process has already consumed a main→popout
 * session handoff. New Agent windows accept the first snapshot only so later
 * retry emits cannot clobber in-window progress.
 */
let agentSessionHandoffApplied = false;

function stringList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is string => typeof item === "string");
}

function handoffSliceFrom(
	payload: AgentSessionHandoffApplyInput,
	sessions: AgentSessionRecord[],
	activeTabId: string,
): AgentSessionHandoffSlice {
	const session = sessions.find((item) => item.id === activeTabId) ?? null;
	const permissionRequestId =
		payload.permissionRequest?.requestId ?? payload.permissionRequestId ?? null;
	return {
		deliveryId: payload.deliveryId ?? "",
		targetInstance: payload.targetInstance ?? "",
		vaultPath: payload.vaultPath ?? null,
		sourceLabel: payload.sourceLabel ?? "",
		targetLabel: payload.targetLabel ?? "",
		providerSessionId:
			payload.providerSessionId ?? session?.providerSessionId ?? null,
		localSessionId: payload.localSessionId || activeTabId,
		agentId: payload.agentId ?? session?.agentId ?? null,
		// The boolean on the wire is a hint. The session row is the authority,
		// so a handoff never invents a parallel set of running ids.
		running: session?.status === "running",
		composerText: payload.composerText ?? "",
		composerStarter: payload.composerStarter,
		mentions: stringList(payload.mentions),
		composerSkillIds: stringList(payload.composerSkillIds),
		includeSelectedFile: payload.includeSelectedFile === true,
		excludedFilePath: payload.excludedFilePath,
		images: Array.isArray(payload.images) ? payload.images : [],
		visualRefs: Array.isArray(payload.visualRefs) ? payload.visualRefs : [],
		queue: Array.isArray(payload.queue) ? payload.queue : [],
		permissionRequestId,
		elicitationRequestId:
			payload.elicitationRequest?.requestId ??
			payload.elicitationRequestId ??
			null,
		askUserRequestId:
			payload.askUserRequest?.requestId ?? payload.askUserRequestId ?? null,
		elicitationRequest: payload.elicitationRequest ?? null,
		askUserRequest: payload.askUserRequest ?? null,
	};
}

/** Apply a cross-window handoff snapshot (new Agent feature window boot). */
export function applyAgentSessionHandoff(
	payload: AgentSessionHandoffApplyInput,
): void {
	const sessions = Array.isArray(payload.sessions) ? payload.sessions : [];
	const activeTabId =
		typeof payload.activeTabId === "string" && payload.activeTabId
			? payload.activeTabId
			: "draft";
	const draftLines =
		Array.isArray(payload.draftLines) && payload.draftLines.length > 0
			? payload.draftLines
			: EMPTY_CHAT_LINES;
	const handoff = handoffSliceFrom(payload, sessions, activeTabId);
	agentSessionStore.setState({
		sessions: handoff.queue.length
			? sessions.map((row) =>
					row.id === activeTabId
						? { ...row, queuedPrompts: handoff.queue }
						: row,
				)
			: sessions,
		activeTabId,
		hydratingSessionId: null,
		handingOff: payload.holdQueues === true,
		draftLines,
		draftQueue: activeTabId === "draft" ? handoff.queue : EMPTY_QUEUE,
		handoff,
		...(payload.permissionRequest !== undefined
			? { permissionRequest: payload.permissionRequest }
			: {}),
	});
}

/**
 * Apply handoff at most once per feature-window process.
 * @returns true if this call applied the snapshot
 */
export function applyAgentSessionHandoffOnce(
	payload: AgentSessionHandoffApplyInput,
): boolean {
	if (agentSessionHandoffApplied) return false;
	agentSessionHandoffApplied = true;
	applyAgentSessionHandoff(payload);
	return true;
}

/** The once-latch is process-global. Tests reset it between cases. */
export function resetAgentSessionHandoffApplied(): void {
	agentSessionHandoffApplied = false;
}

/**
 * Drop chat state belonging to the vault being closed. `_sendHandler` /
 * `sendHandlerSlot` are wiring owned by AgentPanel's mount, not vault data —
 * the panel does not remount on a switch, so clearing them here would break
 * PDF-pin turns until it happened to remount.
 */
export function clearAgentVaultState(): void {
	clearSelectionChatVaultState();
	agentSessionStore.setState({
		sessions: [],
		activeTabId: "draft",
		pendingDeleteId: null,
		handingOff: false,
		hydratingSessionId: null,
		draftLines: EMPTY_CHAT_LINES,
		draftQueue: EMPTY_QUEUE,
		permissionRequest: null,
		handoff: null,
		turnRequest: null,
	});
}
