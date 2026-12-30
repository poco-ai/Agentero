/**
 * Cross-window active-document broadcast for feature popout windows.
 * Main App windows emit; feature windows listen and follow active path.
 *
 * Agent session handoff uses the same `agent:session-handoff` event for the
 * target's ready signal, the one snapshot, and the ack. The snapshot is sent
 * once, after the feature window is listening. Host events stay on the source
 * window until that snapshot is acked. Queued prompts need a final ownership
 * decision because an idle receiver could otherwise send before the rebind.
 */

import { commands } from "@/generated/bindings";
import {
	type AgentSessionRecord,
	agentSessionStore,
	applyAgentSessionHandoffOnce,
	getAgentSessionState,
	getMessageQueue,
	isQueueSending,
} from "@/lib/agent/agent-session-store";
import type {
	AskUserRequest,
	ElicitationRequest,
	PromptImage,
} from "@/lib/agent/api";
import {
	type AgentComposerState,
	composerScopeKey,
	loadAgentComposerState,
} from "@/lib/agent/composer-state";
import {
	type HandoffPhase,
	stepHandoffDelivery,
} from "@/lib/agent/session-handoff";
import { currentVisualDrafts } from "@/lib/agent/visual-context-store";
import { matchesVault } from "@/lib/core/path";
import { lifecycle } from "@/lib/lifecycle";
import {
	createDisposableScope,
	type DisposableScope,
} from "@/lib/lifecycle/scope";
import { callCommand } from "@/lib/platform/ipc";
import { currentWindowLabel } from "@/lib/platform/window-label";
import {
	type AgentSessionHandoffAck,
	type AgentSessionHandoffMessage,
	type AgentSessionHandoffReady,
	type AgentSessionHandoffSnapshot,
	emitWindowEvent,
	emitWindowEventTo,
	listenTargetedWindowEvent,
	listenWindowEvent,
	WINDOW_EVENTS,
	type WorkspaceActiveChangedPayload,
} from "@/lib/shell/window-events";
import { currentVaultSession, getVaultPath } from "@/lib/vault/store";

export const WORKSPACE_ACTIVE_CHANGED_EVENT =
	WINDOW_EVENTS.workspaceActiveChanged;
/** Main ↔ Agent feature window: one snapshot, then an ack on the same event. */
export const AGENT_SESSION_HANDOFF_EVENT = WINDOW_EVENTS.agentSessionHandoff;

export type {
	AgentSessionHandoffAck,
	AgentSessionHandoffMessage,
	AgentSessionHandoffReady,
	AgentSessionHandoffSnapshot,
	WorkspaceActiveChangedPayload,
};

type AgentHandoffReaders = {
	composer: () => AgentComposerState;
	images: () => Promise<PromptImage[]>;
	elicitationRequest: () => ElicitationRequest | null;
	askUserRequest: () => AskUserRequest | null;
	selectedAgentId: () => string | null;
};

const handoffReaders: Partial<AgentHandoffReaders> = {};

/**
 * Rail panel / composer publish live unsent state for the next snapshot.
 * Returns a disposer that removes only entries still matching this registration.
 */
export function registerAgentHandoffReaders(
	patch: Partial<AgentHandoffReaders>,
): () => void {
	Object.assign(handoffReaders, patch);
	return () => {
		for (const key of Object.keys(patch) as Array<keyof AgentHandoffReaders>) {
			if (handoffReaders[key] === patch[key]) {
				delete handoffReaders[key];
			}
		}
	};
}

/** Emit from full App windows when the active dock document changes. */
export function broadcastWorkspaceActive(
	payload: WorkspaceActiveChangedPayload,
): void {
	emitWindowEvent(WINDOW_EVENTS.workspaceActiveChanged, payload);
}

/** Subscribe in feature windows (and tests). */
export async function listenWorkspaceActive(
	handler: (payload: WorkspaceActiveChangedPayload) => void,
): Promise<() => void> {
	const dispose = listenWindowEvent(
		WINDOW_EVENTS.workspaceActiveChanged,
		handler,
	);
	await dispose.ready;
	return dispose;
}

// Agent drafts can also be handed off when neither window has a Vault.
export function matchesHandoffVault(
	local: string | null,
	remote: string | null,
) {
	return (!local && !remote) || matchesVault(local, remote);
}

/** The snapshot and the final queue decision travel to the popout. */
export function sendAgentSessionHandoff(
	payload: AgentSessionHandoffMessage,
): void {
	const recipient =
		payload.kind === "snapshot" || payload.kind === "queue-result"
			? payload.targetLabel
			: payload.sourceLabel;
	void emitWindowEventTo(recipient, WINDOW_EVENTS.agentSessionHandoff, payload);
}

export function newDeliveryId(): string {
	if (
		typeof crypto !== "undefined" &&
		typeof crypto.randomUUID === "function"
	) {
		return crypto.randomUUID();
	}
	return `handoff-${Date.now()}`;
}

function freeze<T>(value: T): T {
	if (typeof structuredClone === "function") {
		try {
			return structuredClone(value);
		} catch {
			// Fall through to JSON for values structuredClone rejects.
		}
	}
	return JSON.parse(JSON.stringify(value)) as T;
}

function readComposerFallback(
	agentId: string | null,
	sessionId: string,
): AgentComposerState | null {
	try {
		const storage = typeof localStorage === "undefined" ? null : localStorage;
		const scopeKey = composerScopeKey(getVaultPath(), agentId, null);
		return storage && scopeKey
			? loadAgentComposerState(storage, scopeKey, sessionId)
			: null;
	} catch {
		return null;
	}
}

/** Freeze the main window's agent surface. Unsent composer state is copied in. */
async function captureAgentSessionHandoffSnapshot(
	targetLabel: string,
	targetInstance: string,
	deliveryId: string,
): Promise<AgentSessionHandoffSnapshot> {
	let images: PromptImage[] = [];
	try {
		images = (await handoffReaders.images?.()) ?? [];
	} catch {
		images = [];
	}
	// A turn may complete while the image attachments are being read.
	const state = getAgentSessionState();
	const activeTabId = state.activeTabId || "draft";
	const session =
		state.sessions.find((item) => item.id === activeTabId) ?? null;
	const agentId =
		handoffReaders.selectedAgentId?.() ??
		session?.agentId ??
		state.sessions[0]?.agentId ??
		null;
	// Read the draft atomically. A cleared starter or file dismissal in live
	// state must never fall back to an older value from storage.
	const composer =
		handoffReaders.composer?.() ?? readComposerFallback(agentId, activeTabId);
	// Keep the active queue in the existing wire field. Don't serialize its
	// attachments again on both copies of the active session.
	const queue = getMessageQueue(state);
	const active = session?.queuedPrompts
		? { ...session, queuedPrompts: undefined }
		: session;
	const elicitationRequest = handoffReaders.elicitationRequest?.() ?? null;
	const askUserRequest = handoffReaders.askUserRequest?.() ?? null;
	const permissionRequest = state.permissionRequest;
	const running = session?.status === "running";
	return freeze({
		kind: "snapshot",
		deliveryId,
		targetInstance,
		vaultPath: getVaultPath(),
		sourceLabel: currentWindowLabel(),
		targetLabel,
		providerSessionId: session?.providerSessionId ?? null,
		localSessionId: activeTabId,
		agentId,
		session: active,
		running,
		sessions:
			active && active !== session
				? state.sessions.map((row) => (row === session ? active : row))
				: state.sessions,
		activeTabId,
		draftLines: state.draftLines,
		composerText: composer?.text ?? "",
		composerStarter: composer?.starter,
		mentions: composer?.mentionedPaths ?? [],
		composerSkillIds: composer?.selectedSkillIds ?? [],
		includeSelectedFile: composer?.includeSelectedFile ?? true,
		excludedFilePath: composer?.excludedFilePath,
		images,
		visualRefs: currentVisualDrafts(),
		queue,
		permissionRequestId: permissionRequest?.requestId ?? null,
		elicitationRequestId: elicitationRequest?.requestId ?? null,
		askUserRequestId: askUserRequest?.requestId ?? null,
		permissionRequest,
		elicitationRequest,
		askUserRequest,
	});
}

/** Don't copy a claimed prompt while the host is deciding whether to accept it. */
async function pauseQueueForHandoff(scope: DisposableScope) {
	agentSessionStore.setState({ handingOff: true });
	scope.onDispose(() => agentSessionStore.setState({ handingOff: false }));
	const dispatching = () => {
		const state = getAgentSessionState();
		return (
			isQueueSending(state.draftQueue) ||
			state.sessions.some((row) => isQueueSending(row.queuedPrompts))
		);
	};
	if (!dispatching()) return;
	await new Promise<void>((resolve) => {
		const off = agentSessionStore.subscribe(() => {
			if (!dispatching()) resolve();
		});
		scope.onDispose(() => {
			off();
			resolve();
		});
	});
}

function hasQueuedPrompts(snapshot: AgentSessionHandoffSnapshot) {
	return (
		snapshot.queue.length > 0 ||
		snapshot.sessions.some((row) => row.queuedPrompts?.length)
	);
}

/** Update only the prompts carried by `snapshot` in their owning queues. */
function updateHandedOffQueues(
	snapshot: AgentSessionHandoffSnapshot,
	update: (
		live: AgentSessionHandoffSnapshot["queue"],
		transferred: Set<string>,
	) => AgentSessionHandoffSnapshot["queue"],
) {
	const state = getAgentSessionState();
	const apply = (id: string, queue: AgentSessionHandoffSnapshot["queue"]) => {
		if (!queue.length) return;
		const transferred = new Set(queue.map((item) => item.id));
		state.updateQueue(id, (live) => update(live, transferred));
	};
	apply(snapshot.activeTabId, snapshot.queue);
	for (const row of snapshot.sessions) {
		if (row.queuedPrompts) apply(row.id, row.queuedPrompts);
	}
}

/** Release only the transferred prompts in the window that no longer owns them. */
function releaseHandedOffQueues(snapshot: AgentSessionHandoffSnapshot) {
	updateHandedOffQueues(snapshot, (live, transferred) =>
		live.filter((item) => !transferred.has(item.id)),
	);
}

/** The target can render the queue immediately but must not send or edit it
 * until the host confirms which window owns the running sessions. */
export function createAgentHandoffReceiver(address: AgentSessionHandoffReady) {
	let held: AgentSessionHandoffSnapshot | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const finish = (accepted?: boolean) => {
		clearTimeout(timer);
		const snapshot = held;
		held = undefined;
		const state = getAgentSessionState();
		if (!snapshot || state.handoff?.deliveryId !== snapshot.deliveryId) return;
		if (accepted === false) {
			releaseHandedOffQueues(snapshot);
		} else if (accepted === undefined) {
			// A missing decision is ambiguous. Pause every transferred prompt
			// so deleting the head cannot auto-send a follow-up the host may
			// already have dispatched.
			updateHandedOffQueues(snapshot, (live, transferred) => {
				let changed = false;
				const next = live.map((item) => {
					if (!transferred.has(item.id) || item.delivery === "failed") {
						return item;
					}
					changed = true;
					return { ...item, delivery: "failed" as const };
				});
				return changed ? next : live;
			});
		}
		agentSessionStore.setState({ handingOff: false });
	};
	const receive = (payload: AgentSessionHandoffMessage) => {
		if (
			payload.targetLabel !== address.targetLabel ||
			payload.targetInstance !== address.targetInstance ||
			payload.sourceLabel !== address.sourceLabel
		)
			return;
		if (payload.kind === "queue-result") {
			if (held?.deliveryId === payload.deliveryId) finish(payload.accepted);
			return;
		}
		if (
			payload.kind !== "snapshot" ||
			!matchesHandoffVault(address.vaultPath, payload.vaultPath)
		)
			return;
		const holdQueues = hasQueuedPrompts(payload);
		if (
			!applyAgentSessionHandoffOnce({ ...payload, holdQueues }) ||
			!holdQueues
		)
			return;
		held = payload;
		timer = setTimeout(finish, 20_000);
	};
	return { receive, dispose: () => finish() };
}

/** The source stays mounted until the matching target has attached its
 * runtime listeners, accepted the snapshot and rebound any live sessions. */
export async function beginAgentSessionHandoff(targetLabel: string) {
	const vault = currentVaultSession();
	const scope = createDisposableScope();
	const deliveryId = newDeliveryId();
	let phase: HandoffPhase = "waiting-ready";
	let snapshot: AgentSessionHandoffSnapshot | undefined;
	let transferred = false;
	let finish!: (accepted: boolean) => void;
	const delivered = new Promise<boolean>((resolve) => {
		finish = resolve;
	});
	const stop = () => scope.dispose();
	scope.onDispose(() => finish(false));
	scope.onDispose(vault.onDispose(stop));
	const timer = setTimeout(stop, 15000);
	scope.onDispose(() => clearTimeout(timer));
	scope.onDispose(
		lifecycle.on("window:closed", (event) => {
			if (event.kind === "feature" && event.view === "agent") stop();
		}),
	);
	const receive = async (message: AgentSessionHandoffMessage) => {
		if (!scope.isActive() || message.kind === "queue-result") return;
		if (
			message.kind === "ready" &&
			(message.sourceLabel !== currentWindowLabel() ||
				!matchesHandoffVault(vault.vaultPath, message.vaultPath))
		)
			return;
		if (
			message.kind === "ack" &&
			(!snapshot ||
				message.sourceLabel !== snapshot.sourceLabel ||
				message.targetInstance !== snapshot.targetInstance)
		)
			return;
		const step = stepHandoffDelivery(phase, message, {
			targetLabel,
			deliveryId,
		});
		phase = step.phase;
		if (step.effect === "send-snapshot" && message.kind === "ready") {
			await pauseQueueForHandoff(scope);
			if (!scope.isActive()) return;
			snapshot = await captureAgentSessionHandoffSnapshot(
				targetLabel,
				message.targetInstance,
				deliveryId,
			);
			if (!scope.isActive()) return;
			if (hasQueuedPrompts(snapshot)) {
				const { sourceLabel, targetInstance } = snapshot;
				scope.onDispose(() =>
					sendAgentSessionHandoff({
						kind: "queue-result",
						deliveryId,
						targetLabel,
						targetInstance,
						sourceLabel,
						accepted: transferred,
					}),
				);
			}
			sendAgentSessionHandoff(snapshot);
			return;
		}
		if (step.effect !== "rebind" || !snapshot) return;
		const { sourceLabel, sessions } = snapshot;
		const runningIds = (rows: AgentSessionRecord[]) =>
			rows.filter((row) => row.status === "running").map((row) => row.id);
		const running = runningIds(sessions);
		const live = new Set(runningIds(getAgentSessionState().sessions));
		if (live.size !== running.length || running.some((id) => !live.has(id))) {
			stop();
			return;
		}
		// The timer bounds the handshake. Once the host is committing a
		// transfer, timing out locally could leave two inconsistent owners.
		clearTimeout(timer);
		const rebound =
			!running.length ||
			(await callCommand(() =>
				commands.agentRebindEventWindow(sourceLabel, targetLabel, running),
			));
		if (scope.isActive() && rebound) {
			transferred = true;
			releaseHandedOffQueues(snapshot);
		}
		if (scope.isActive()) finish(rebound);
		stop();
	};
	try {
		scope.onDispose(
			await listenAgentSessionHandoff((message) => {
				void receive(message).catch(stop);
			}),
		);
	} catch (error) {
		stop();
		throw error;
	}
	return { delivered, stop };
}

export async function listenAgentSessionHandoff(
	handler: (payload: AgentSessionHandoffMessage) => void,
): Promise<() => void> {
	const dispose = listenTargetedWindowEvent(
		WINDOW_EVENTS.agentSessionHandoff,
		(payload) => {
			if (payload && typeof payload === "object") {
				handler(payload);
			}
		},
	);
	await dispose.ready;
	return dispose;
}
