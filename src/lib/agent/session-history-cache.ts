/** Shared ACP history queries, keyed by Vault and Agent. */

import { type AcpSessionInfo, listSessions } from "@/lib/agent/api";
import { readJsonStorage, writeJsonStorage } from "@/lib/platform/storage";
import { STORAGE_KEYS } from "@/lib/platform/storage-registry";

export type HarnessHistoryEntry = {
	sessions: AcpSessionInfo[];
	supported: boolean;
	fetchedAt: number;
	/** A persisted snapshot may contain only the recent rows. */
	limited: boolean;
};

const STORAGE_KEY = STORAGE_KEYS.agentSessionHistory;
const TTL_MS = 5 * 60_000;
const MAX_RECENT_SESSIONS = 80;
const MAX_ENTRIES = 40;

type HistoryQuery = {
	pending: Promise<HarnessHistoryEntry>;
	invalidated: boolean;
};

let entries: Map<string, HarnessHistoryEntry> | null = null;
const inflight = new Map<string, HistoryQuery>();

function cacheKey(vaultPath: string | null, agentId: string): string {
	return `${vaultPath ?? ""}\u0000${agentId}`;
}

function isSessionInfo(value: unknown): value is AcpSessionInfo {
	if (!value || typeof value !== "object") return false;
	const session = value as AcpSessionInfo;
	return typeof session.sessionId === "string" && session.sessionId.length > 0;
}

function sanitizeEntry(value: unknown): HarnessHistoryEntry | null {
	if (!value || typeof value !== "object") return null;
	const entry = value as Partial<HarnessHistoryEntry>;
	if (!Array.isArray(entry.sessions)) return null;
	const sessions = entry.sessions.filter(isSessionInfo);
	return {
		sessions,
		supported: entry.supported === true,
		fetchedAt: typeof entry.fetchedAt === "number" ? entry.fetchedAt : 0,
		limited: entry.limited ?? sessions.length >= MAX_RECENT_SESSIONS,
	};
}

function keepRecentEntries(cache: Map<string, HarnessHistoryEntry>) {
	// Prefer the latest insertion when several requests finish in one tick.
	const newest = [...cache]
		.reverse()
		.sort((a, b) => b[1].fetchedAt - a[1].fetchedAt);
	for (const [key] of newest.splice(MAX_ENTRIES)) cache.delete(key);
	return newest;
}

function load(): Map<string, HarnessHistoryEntry> {
	if (entries) return entries;
	const parsed = readJsonStorage<unknown>(STORAGE_KEY, null);
	entries = new Map();
	if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
		for (const [key, value] of Object.entries(parsed)) {
			const entry = sanitizeEntry(value);
			if (entry) entries.set(key, entry);
		}
	}
	if (entries.size > MAX_ENTRIES) keepRecentEntries(entries);
	return entries;
}

export function recentHarnessSessions(
	sessions: AcpSessionInfo[],
): AcpSessionInfo[] {
	return [...sessions]
		.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))
		.slice(0, MAX_RECENT_SESSIONS);
}

function persist(): void {
	const newest = keepRecentEntries(load()).map(([key, entry]) => [
		key,
		entry.sessions.length > MAX_RECENT_SESSIONS
			? {
					...entry,
					sessions: recentHarnessSessions(entry.sessions),
					limited: true,
				}
			: entry,
	]);
	writeJsonStorage(STORAGE_KEY, Object.fromEntries(newest));
}

export function cachedHarnessHistory(
	vaultPath: string | null,
	agentId: string,
): HarnessHistoryEntry | null {
	return load().get(cacheKey(vaultPath, agentId)) ?? null;
}

export function isHarnessHistoryFresh(
	entry: HarnessHistoryEntry | null,
	now = Date.now(),
): boolean {
	return (
		entry !== null && entry.fetchedAt > 0 && now - entry.fetchedAt < TTL_MS
	);
}

/** Reuse fresh results and share each pending list query among callers. */
export function fetchHarnessHistory(request: {
	vaultPath: string | null;
	agentId: string;
	requireFullList?: boolean;
}): Promise<HarnessHistoryEntry> {
	const key = cacheKey(request.vaultPath, request.agentId);
	const running = inflight.get(key);
	if (running) return running.pending;
	const cached = cachedHarnessHistory(request.vaultPath, request.agentId);
	if (
		cached &&
		isHarnessHistoryFresh(cached) &&
		(!request.requireFullList || !cached.limited)
	) {
		return Promise.resolve(cached);
	}

	const run = async (): Promise<HarnessHistoryEntry> => {
		while (true) {
			query.invalidated = false;
			try {
				const result = await listSessions({
					agentId: request.agentId,
					vaultPath: request.vaultPath ?? undefined,
				});
				if (query.invalidated) continue;
				const entry: HarnessHistoryEntry = {
					sessions: result.supported ? result.sessions : [],
					supported: result.supported,
					fetchedAt: Date.now(),
					limited: false,
				};
				const cache = load();
				cache.delete(key);
				cache.set(key, entry);
				persist();
				return entry;
			} catch (error) {
				if (!query.invalidated) throw error;
			}
		}
	};
	const query: HistoryQuery = {
		invalidated: false,
		pending: Promise.resolve()
			.then(run)
			.finally(() => inflight.delete(key)),
	};
	inflight.set(key, query);
	return query.pending;
}

/** Keep the previous rows visible while the next reader refreshes. */
export function invalidateHarnessHistory(agentId: string): void {
	const suffix = `\u0000${agentId}`;
	const map = load();
	let changed = false;
	for (const [key, entry] of map) {
		if (key.endsWith(suffix) && entry.fetchedAt !== 0) {
			map.set(key, { ...entry, fetchedAt: 0 });
			changed = true;
		}
	}
	// A query already underway may have seen the old list. Its callers share
	// one follow-up request once it settles.
	for (const [key, query] of inflight) {
		if (key.endsWith(suffix)) query.invalidated = true;
	}
	if (changed) persist();
}
