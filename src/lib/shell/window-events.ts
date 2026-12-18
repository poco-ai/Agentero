/**
 * Typed registry and safe emit/listen helpers for all frontend↔frontend Tauri
 * wire events (events not owned by Rust specta bindings).
 *
 * Centralizing event names, payload contracts, and safe subscription wrappers
 * here keeps ad-hoc `@tauri-apps/api/event` imports out of feature modules and
 * guarantees `isTauri()` + `toSafeDisposer` safety across all windows.
 */

import type {
	AgentHandoffQueuedPrompt,
	AgentSessionRecord,
} from "@/lib/agent/agent-session-store";
import type {
	AskUserRequest,
	ElicitationRequest,
	PermissionRequest,
	PromptImage,
} from "@/lib/agent/api";
import type { ChatLine } from "@/lib/agent/chat-state";
import type { SelectionContext } from "@/lib/agent/selection-store";
import type { VisualDraft } from "@/lib/agent/visual-context-store";
import { isTauri } from "@/lib/platform/tauri";
import {
	broadcastSafe,
	type SafeDisposer,
	toSafeDisposer,
} from "@/lib/platform/tauri-events";

export const WINDOW_EVENTS = {
	workspaceActiveChanged: "workspace:active-changed",
	agentSessionHandoff: "agent:session-handoff",
	agentAttachContext: "agent:attach-context",
	agentOpenWithPrompt: "agent:open-with-prompt",
	agentFeatureComposerInput: "agent:feature-composer-input",
	onboardingRequest: "onboarding:request",
	tourRequest: "tour:request",
	docMoveRequest: "doc-window:move-request",
	docMoveResult: "doc-window:move-result",
} as const;

export type WorkspaceActiveChangedPayload = {
	path: string | null;
	vaultPath: string | null;
	/** Paper title when known (Agent header etc.). */
	paperTitle?: string | null;
};

export type AgentSessionHandoffSnapshot = {
	kind: "snapshot";
	targetInstance: string;
	vaultPath: string | null;
	deliveryId: string;
	sourceLabel: string;
	targetLabel: string;
	providerSessionId: string | null;
	localSessionId: string;
	agentId: string | null;
	/** Active session row. Null while the composer is still a draft. */
	session: AgentSessionRecord | null;
	/** `session.status === "running"`. Not a restored set of run ids. */
	running: boolean;
	sessions: AgentSessionRecord[];
	activeTabId: string;
	draftLines: ChatLine[];
	composerText: string;
	mentions: string[];
	composerSkillIds: string[];
	includeSelectedFile: boolean;
	images: PromptImage[];
	visualRefs: VisualDraft[];
	queue: AgentHandoffQueuedPrompt[];
	permissionRequestId: string | null;
	elicitationRequestId: string | null;
	askUserRequestId: string | null;
	permissionRequest: PermissionRequest | null;
	elicitationRequest: ElicitationRequest | null;
	askUserRequest: AskUserRequest | null;
};

export type AgentSessionHandoffAck = {
	kind: "ack";
	targetInstance: string;
	deliveryId: string;
	sourceLabel: string;
	targetLabel: string;
};

export type AgentSessionHandoffReady = {
	kind: "ready";
	targetInstance: string;
	vaultPath: string | null;
	targetLabel: string;
};

export type AgentSessionHandoffMessage =
	| AgentSessionHandoffSnapshot
	| AgentSessionHandoffAck
	| AgentSessionHandoffReady;

export type AgentAttachContextPayload = {
	/** Absolute (or vault-relative) paths; Agent converts to vault-relative. */
	paths: string[];
};

export type AgentOpenWithPromptPayload = {
	text: string;
};

export type FeatureComposerInput = {
	selections: SelectionContext[];
	visualDrafts?: VisualDraft[];
};

export type DocMoveRequest = {
	requestId: string;
	/** Path the target must already be showing. A mismatch is ignored. */
	path: string;
	sourceLabel: string;
};

export type DocMoveRefusal = "unsaved" | "load";

export type DocMoveResult = {
	requestId: string;
	outcome: "accept" | "refuse";
	reason?: DocMoveRefusal;
};

export type WindowEventMap = {
	"workspace:active-changed": WorkspaceActiveChangedPayload;
	"agent:session-handoff": AgentSessionHandoffMessage;
	"agent:attach-context": AgentAttachContextPayload;
	"agent:open-with-prompt": AgentOpenWithPromptPayload;
	"agent:feature-composer-input": FeatureComposerInput;
	"onboarding:request": undefined;
	"tour:request": undefined;
	"doc-window:move-request": DocMoveRequest;
	"doc-window:move-result": DocMoveResult;
};

export type WindowEventName = keyof WindowEventMap;

function noopDisposer(): SafeDisposer {
	return Object.assign(() => undefined, { ready: Promise.resolve() });
}

/** Broadcast a typed frontend↔frontend wire event to all windows. */
export function emitWindowEvent<K extends WindowEventName>(
	event: K,
	...args: WindowEventMap[K] extends undefined
		? [payload?: undefined]
		: [payload: WindowEventMap[K]]
): void {
	broadcastSafe(event, args[0]);
}

/** Emit a typed frontend↔frontend wire event to a specific window label. */
export async function emitWindowEventTo<K extends WindowEventName>(
	targetLabel: string,
	event: K,
	payload: WindowEventMap[K],
): Promise<void> {
	if (!isTauri()) return;
	try {
		const { emitTo } = await import("@tauri-apps/api/event");
		await emitTo(targetLabel, event, payload);
	} catch {
		// non-fatal
	}
}

/** Subscribe globally to a typed frontend↔frontend wire event. */
export function listenWindowEvent<K extends WindowEventName>(
	event: K,
	handler: (payload: WindowEventMap[K]) => void,
): SafeDisposer {
	if (!isTauri()) return noopDisposer();
	let active = true;
	const pending = import("@tauri-apps/api/event").then(({ listen }) =>
		listen<WindowEventMap[K]>(event, (ev) => {
			if (active) handler(ev.payload);
		}),
	);
	const inner = toSafeDisposer(pending);
	const dispose = () => {
		active = false;
		inner();
	};
	return Object.assign(dispose, { ready: inner.ready });
}

/**
 * Subscribe to a targeted frontend↔frontend wire event scoped to the current
 * webview window (`getCurrentWebviewWindow().listen`).
 */
export function listenTargetedWindowEvent<K extends WindowEventName>(
	event: K,
	handler: (payload: WindowEventMap[K]) => void,
): SafeDisposer {
	if (!isTauri()) return noopDisposer();
	let active = true;
	const pending = import("@tauri-apps/api/webviewWindow").then(
		({ getCurrentWebviewWindow }) =>
			getCurrentWebviewWindow().listen<WindowEventMap[K]>(event, (ev) => {
				if (active) handler(ev.payload);
			}),
	);
	const inner = toSafeDisposer(pending);
	const dispose = () => {
		active = false;
		inner();
	};
	return Object.assign(dispose, { ready: inner.ready });
}
