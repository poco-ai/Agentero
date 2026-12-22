/**
 * Cross-window Agent composer seed (Settings → main).
 * Settings emits a Tauri event; main applies text into the open Agent composer.
 */

import {
	type AgentOpenWithPromptPayload,
	emitWindowEvent,
	listenWindowEvent,
	WINDOW_EVENTS,
} from "@/lib/shell/window-events";

export const AGENT_OPEN_WITH_PROMPT_EVENT = WINDOW_EVENTS.agentOpenWithPrompt;
export type { AgentOpenWithPromptPayload };

type Listener = (text: string) => void;

/** Main-window only: pending prompt until Agent panel consumes it. */
let pendingPrompt: string | null = null;
const listeners = new Set<Listener>();

export function setPendingAgentComposerPrompt(text: string): void {
	const trimmed = text.trim();
	if (!trimmed) return;
	pendingPrompt = trimmed;
	for (const listener of listeners) {
		listener(trimmed);
	}
}

/** Agent panel: take and clear one pending seed (or null). */
export function takePendingAgentComposerPrompt(): string | null {
	const next = pendingPrompt;
	pendingPrompt = null;
	return next;
}

export function subscribePendingAgentComposerPrompt(
	listener: Listener,
): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** Settings (or any window): ask main to open Agent with this prompt. */
export function broadcastOpenAgentWithPrompt(text: string): void {
	const trimmed = text.trim();
	if (!trimmed) return;
	emitWindowEvent(WINDOW_EVENTS.agentOpenWithPrompt, {
		text: trimmed,
	});
}

export async function listenOpenAgentWithPrompt(
	handler: (payload: AgentOpenWithPromptPayload) => void,
): Promise<() => void> {
	const dispose = listenWindowEvent(
		WINDOW_EVENTS.agentOpenWithPrompt,
		(payload) => {
			if (payload && typeof payload.text === "string") {
				handler(payload);
			}
		},
	);
	await dispose.ready;
	return dispose;
}
