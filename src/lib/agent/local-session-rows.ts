/**
 * Rows for sessions this device remembers but the agent did not list.
 *
 * Some agents advertise `session/list` yet return nothing, while `session/load`
 * still works by id. The local metadata index is the only record of those
 * conversations, so history falls back to it instead of showing an empty list.
 */

import { formatLocaleTimestamp } from "@/i18n";
import type { AgentSessionRecord } from "@/lib/agent/agent-session-store";
import {
	getCachedHistoryTitle,
	getOverriddenHistoryTitle,
} from "@/lib/agent/history-title-cache";
import {
	normalizeVaultKey,
	parseSessionMetaKey,
	type SessionMetaEntry,
} from "@/lib/agent/session-meta-store";

type LocalSessionItemInput = {
	agentId: string;
	sessionId: string;
	entry: SessionMetaEntry;
	agentName: string;
	/** Fallback ordering and display time when the agent listed nothing. */
	recency: number;
	locale: string;
};

/** A history row that carries no transcript, so opening it loads by id. */
function localSessionItem({
	agentId,
	sessionId,
	entry,
	agentName,
	recency,
	locale,
}: LocalSessionItemInput): AgentSessionRecord {
	const title =
		getOverriddenHistoryTitle(agentId, sessionId, sessionId) ??
		getCachedHistoryTitle(agentId, sessionId) ??
		entry.titleSnapshot ??
		"";
	return {
		id: sessionId,
		agentId,
		agentName,
		title,
		source: "external",
		// Rows show this string as-is, so it must read like the listed rows.
		startedAt: recency > 0 ? formatLocaleTimestamp(recency, locale) : "",
		lines: [],
		status: "completed",
		providerSessionId: sessionId,
		resumeable: true,
	};
}

/** Last moment this device saw the session act; the link time is the fallback. */
function entryRecency(entry: SessionMetaEntry): number {
	const activity = Math.max(entry.lastFinishedAt ?? 0, entry.lastSeenAt ?? 0);
	if (activity > 0) return activity;
	return (
		entry.papers?.reduce(
			(latest, paper) => Math.max(latest, paper.addedAt),
			0,
		) ?? 0
	);
}

/**
 * Sessions remembered for `agentId` in `vaultPath` that `excludeIds` does not
 * already cover. A session counts as this vault's when one of its paper edges
 * or its recorded vault path matches, so other vaults stay out.
 */
export function localSessionsForAgent({
	entries,
	agentId,
	vaultPath,
	agentName,
	excludeIds,
	locale,
}: {
	entries: Record<string, SessionMetaEntry>;
	agentId: string;
	vaultPath: string | null;
	agentName: string;
	excludeIds: ReadonlySet<string>;
	locale: string;
}): AgentSessionRecord[] {
	if (!agentId) return [];
	const vault = normalizeVaultKey(vaultPath);
	const rows: { item: AgentSessionRecord; recency: number }[] = [];
	for (const [key, entry] of Object.entries(entries)) {
		const parsed = parseSessionMetaKey(key);
		if (parsed.agentId !== agentId || !parsed.sessionId) continue;
		const sessionId = parsed.sessionId;
		if (excludeIds.has(sessionId)) continue;
		const inVault =
			entry.papers?.some(
				(paper) => normalizeVaultKey(paper.vaultPath) === vault,
			) ||
			(entry.vaultPath != null && normalizeVaultKey(entry.vaultPath) === vault);
		if (!inVault) continue;
		const recency = entryRecency(entry);
		rows.push({
			recency,
			item: localSessionItem({
				agentId,
				sessionId,
				entry,
				agentName,
				recency,
				locale,
			}),
		});
	}
	return rows.sort((a, b) => b.recency - a.recency).map((row) => row.item);
}
