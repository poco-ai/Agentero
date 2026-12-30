/**
 * Projection of every Zen slot's sessions for host surfaces (history rail and
 * Dockview tabs). Open session rows update on stream/session changes without
 * re-rendering on transcript line flushes.
 */

import { useCallback, useMemo, useSyncExternalStore } from "react";
import type { ZenHarnessHistory } from "@/components/agent/zen/use-zen-history";
import type { AgentSessionRecord } from "@/lib/agent/agent-session-store";
import type { ZenSlot } from "@/lib/agent/zen-store";

/** Open-session projection — the only signals the row list reacts to. */
export type ZenOpenRow = {
	slotId: string;
	sessionId: string | null;
	providerSessionId: string | null;
	agentId: string | null;
	title: string;
	status: AgentSessionRecord["status"] | null;
	needsApproval: boolean;
	queuedCount?: number;
	queueFailed?: boolean;
	startedAt: string;
	updatedAt?: string;
	activeTab: boolean;
	pendingId: string | null;
};

export function openSessionSortTime(
	row: ZenOpenRow,
	historySections: ZenHarnessHistory[],
): number {
	const sessionId = row.providerSessionId ?? row.pendingId ?? row.sessionId;
	if (!sessionId) return Number.POSITIVE_INFINITY;
	const listed = historySections
		.find((section) => section.agent.id === row.agentId)
		?.sessions.find((session) => session.sessionId === sessionId);
	return Math.max(
		Date.parse(row.updatedAt ?? row.startedAt) || 0,
		Date.parse(listed?.updatedAt ?? "") || 0,
	);
}

function openRowsSnapshot(slots: ZenSlot[]): ZenOpenRow[] {
	const rows: ZenOpenRow[] = [];
	for (const slot of slots) {
		const state = slot.store.getState();
		if (state.sessions.length === 0) {
			rows.push({
				slotId: slot.id,
				sessionId: null,
				providerSessionId: null,
				agentId: slot.agent.id,
				title: slot.pendingHistory?.title ?? "",
				status: null,
				needsApproval: false,
				startedAt: slot.pendingHistory?.startedAt ?? "",
				activeTab: true,
				pendingId: slot.pendingHistory?.id ?? null,
			});
			continue;
		}
		for (const session of state.sessions) {
			rows.push({
				slotId: slot.id,
				sessionId: session.id,
				providerSessionId: session.providerSessionId ?? null,
				agentId: session.agentId ?? slot.agent.id,
				title: session.title,
				status: session.status,
				needsApproval: state.permissionRequest?.sessionId === session.id,
				queuedCount: session.queuedPrompts?.length,
				queueFailed: session.queuedPrompts?.[0]?.delivery === "failed",
				startedAt: session.startedAt,
				updatedAt: session.updatedAt,
				activeTab: session.id === state.activeTabId,
				pendingId: null,
			});
		}
	}
	return rows;
}

/**
 * Subscribe to every slot's store and project open sessions. The snapshot is a
 * JSON signature of presentation-only fields, so stream flushes (`lines`) do
 * not re-render the list.
 */
export function useZenOpenRows(slots: ZenSlot[]): ZenOpenRow[] {
	const subscribe = useCallback(
		(onChange: () => void) => {
			const unsubs = slots.map((slot) => slot.store.subscribe(onChange));
			return () => {
				for (const unsubscribe of unsubs) unsubscribe();
			};
		},
		[slots],
	);
	const getSnapshot = useCallback(
		() => JSON.stringify(openRowsSnapshot(slots)),
		[slots],
	);
	const signature = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
	return useMemo(() => JSON.parse(signature) as ZenOpenRow[], [signature]);
}
