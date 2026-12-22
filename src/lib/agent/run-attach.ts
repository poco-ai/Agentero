/**
 * Shared run/listen core for the PDF viewer's ask + translate clusters: one
 * `runOnce` acceptance plus the three ACP listeners (stream / completed /
 * failed) that used to be copy-pasted across `use-pdf-ask-threads` and
 * `use-pdf-selection-translate`.
 *
 * Session bookkeeping follows the translate cluster's (stricter) semantics:
 * each cluster tracks its own session token (`sessionRef`), and the shared
 * single-run slot (`activeSessionRef`) is only cleared while it still holds
 * that same token — so one cluster's stop/teardown can never cancel or
 * unseat the other cluster's in-flight run.
 */

import type { UnlistenFn } from "@tauri-apps/api/event";
import {
	type AgentFailedEvent,
	type AgentResultPayload,
	type AgentStatusEvent,
	type AgentStreamEvent,
	cancelAgentRun,
	listenAgentCompleted,
	listenAgentFailed,
	listenAgentStatus,
	listenAgentStream,
	type RunOnceAccepted,
} from "@/lib/agent/api";
import { createDisposableScope } from "@/lib/lifecycle/scope";
import { toSafeDisposer } from "@/lib/platform/tauri-events";

export type MutableRef<T> = { current: T };

export type AgentRunRefs = {
	/** True once the owning viewer unmounted; guards late-accepted runs. */
	disposedRef: MutableRef<boolean>;
	/** IPC unlisteners of the in-flight run (null when idle). */
	unsubsRef: MutableRef<UnlistenFn[] | null>;
	/** The cluster's own token for the in-flight run. */
	sessionRef: MutableRef<string | null>;
	/** Viewer-wide single-run slot shared by the ask + translate clusters. */
	activeSessionRef: MutableRef<string | null>;
};

export type AttachAgentRunOptions = AgentRunRefs & {
	start: () => Promise<RunOnceAccepted>;
	/** Runs once the session refs are armed, before buffered messages replay. */
	onArmed?: (sessionId: string) => void;
	/** Message chunk; foreign sessions and thought chunks are filtered out. */
	onStream: (ev: AgentStreamEvent) => void;
	/** Optional status/notice updates (e.g. provider retry notices). */
	onStatus?: (ev: AgentStatusEvent) => void;
	/** Terminal success; the listeners are detached right after. */
	onCompleted: (ev: AgentResultPayload) => void;
	/** Terminal failure; the listeners are detached right after. */
	onFailed: (ev: AgentFailedEvent) => void;
	/** Called when the run stops streaming (terminal event or late dispose). */
	onSettled?: () => void;
};

/** Listen before submitting. A fast Host can finish before returning the
 * session id. Buffer only across that IPC and replay the matching run. */
export async function attachAgentRun({
	start,
	disposedRef,
	unsubsRef,
	sessionRef,
	activeSessionRef,
	onArmed,
	onStream,
	onStatus,
	onCompleted,
	onFailed,
	onSettled,
}: AttachAgentRunOptions): Promise<void> {
	if (disposedRef.current) return;
	const scope = createDisposableScope();
	const unsubs = [scope.dispose];
	unsubsRef.current = unsubs;
	let sessionId: string | undefined;
	const buffered: Array<() => void> = [];
	scope.onDispose(() => {
		buffered.length = 0;
		if (unsubsRef.current === unsubs) unsubsRef.current = null;
	});
	function receive(id: string, deliver: () => void, terminal = false) {
		if (!scope.isActive()) return;
		if (!sessionId) {
			buffered.push(() => receive(id, deliver, terminal));
			return;
		}
		if (id !== sessionId) return;
		try {
			deliver();
		} finally {
			if (terminal) {
				scope.dispose();
				if (sessionRef.current === id) sessionRef.current = null;
				if (activeSessionRef.current === id) activeSessionRef.current = null;
				onSettled?.();
			}
		}
	}
	const subscribe = (pending: Promise<UnlistenFn>) => {
		scope.onDispose(toSafeDisposer(pending));
		return pending;
	};
	try {
		const listeners: Array<Promise<UnlistenFn>> = [
			subscribe(
				listenAgentStream((ev) => {
					if (ev.kind !== "thought") receive(ev.sessionId, () => onStream(ev));
				}),
			),
			subscribe(
				listenAgentCompleted((ev) =>
					receive(ev.sessionId, () => onCompleted(ev), true),
				),
			),
			subscribe(
				listenAgentFailed((ev) =>
					receive(ev.sessionId, () => onFailed(ev), true),
				),
			),
		];
		if (onStatus) {
			listeners.push(
				subscribe(
					listenAgentStatus((ev) => receive(ev.sessionId, () => onStatus(ev))),
				),
			);
		}
		await Promise.all(listeners);
		if (!scope.isActive() || disposedRef.current) {
			scope.dispose();
			return;
		}
		sessionId = (await start()).sessionId;
		if (
			!scope.isActive() ||
			disposedRef.current ||
			unsubsRef.current !== unsubs
		) {
			scope.dispose();
			void cancelAgentRun(sessionId).catch(() => undefined);
			return;
		}
		sessionRef.current = sessionId;
		activeSessionRef.current = sessionId;
		onArmed?.(sessionId);
		for (const replay of buffered.splice(0)) replay();
	} catch (error) {
		scope.dispose();
		if (sessionId && sessionRef.current === sessionId) {
			sessionRef.current = null;
			if (activeSessionRef.current === sessionId)
				activeSessionRef.current = null;
			void cancelAgentRun(sessionId).catch(() => undefined);
		}
		throw error;
	}
}

/**
 * Viewer-teardown half of {@link attachAgentRun}: detach the in-flight run's
 * listeners and cancel the run itself. Terminal events never arrive for a
 * hung run, so teardown cannot rely on the completed/failed handlers alone.
 */
export function disposeAgentRun({
	disposedRef,
	unsubsRef,
	sessionRef,
	activeSessionRef,
}: AgentRunRefs): void {
	disposedRef.current = true;
	const unsubs = unsubsRef.current;
	unsubsRef.current = null;
	if (unsubs) for (const u of unsubs) u();
	const sid = sessionRef.current;
	if (sid) {
		sessionRef.current = null;
		if (activeSessionRef.current === sid) activeSessionRef.current = null;
		void cancelAgentRun(sid).catch(() => undefined);
	}
}
