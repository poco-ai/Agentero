/**
 * Cross-window active-document broadcast for feature popout windows.
 * Main App windows emit; feature windows listen and follow active path.
 *
 * Agent session handoff uses the same `agent:session-handoff` event for the
 * target's ready signal, the one snapshot, and the ack. The snapshot is sent
 * once, after the feature window is listening. Host events stay on the source
 * window until that snapshot is acked.
 */

import { commands } from "@/generated/bindings";
import type {
	AgentHandoffQueuedPrompt,
	AgentSessionRecord,
} from "@/lib/agent/agent-session-store";
import { getAgentSessionState } from "@/lib/agent/agent-session-store";
import type {
	AskUserRequest,
	ElicitationRequest,
	PromptImage,
} from "@/lib/agent/api";
import {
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
import { createDisposableScope } from "@/lib/lifecycle/scope";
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
	composerText: () => string;
	mentions: () => string[];
	skillIds: () => string[];
	includeSelectedFile: () => boolean;
	images: () => Promise<PromptImage[]>;
	queue: () => AgentHandoffQueuedPrompt[];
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

/** Emit one handoff message (snapshot, ready, or ack). */
export function sendAgentSessionHandoff(
	payload: AgentSessionHandoffMessage,
): void {
	const recipient =
		payload.kind === "snapshot" ? payload.targetLabel : payload.sourceLabel;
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
): {
	text: string;
	mentions: string[];
	skillIds: string[];
	includeSelectedFile: boolean;
} {
	const empty = {
		text: "",
		mentions: [] as string[],
		skillIds: [] as string[],
		includeSelectedFile: false,
	};
	try {
		const storage = typeof localStorage === "undefined" ? null : localStorage;
		const scopeKey = composerScopeKey(getVaultPath(), agentId, null);
		if (!storage || !scopeKey) return empty;
		const saved = loadAgentComposerState(storage, scopeKey, sessionId);
		if (!saved) return empty;
		return {
			text: saved.text,
			mentions: saved.mentionedPaths,
			skillIds: saved.selectedSkillIds,
			includeSelectedFile: saved.includeSelectedFile,
		};
	} catch {
		return empty;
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
	const fallback = readComposerFallback(agentId, activeTabId);
	const composerText = handoffReaders.composerText?.() ?? fallback.text;
	const mentions = handoffReaders.mentions?.() ?? fallback.mentions;
	const composerSkillIds = handoffReaders.skillIds?.() ?? fallback.skillIds;
	const includeSelectedFile =
		handoffReaders.includeSelectedFile?.() ?? fallback.includeSelectedFile;
	const queue = handoffReaders.queue?.() ?? [];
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
		session,
		running,
		sessions: state.sessions,
		activeTabId,
		draftLines: state.draftLines,
		composerText,
		mentions,
		composerSkillIds,
		includeSelectedFile,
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

/** The source stays mounted until the matching target has attached its
 * runtime listeners, accepted the snapshot and rebound any live sessions. */
export async function beginAgentSessionHandoff(targetLabel: string) {
	const vault = currentVaultSession();
	const scope = createDisposableScope();
	const deliveryId = newDeliveryId();
	let phase: HandoffPhase = "waiting-ready";
	let snapshot: AgentSessionHandoffSnapshot | undefined;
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
		if (!scope.isActive()) return;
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
			snapshot = await captureAgentSessionHandoffSnapshot(
				targetLabel,
				message.targetInstance,
				deliveryId,
			);
			if (scope.isActive()) sendAgentSessionHandoff(snapshot);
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
