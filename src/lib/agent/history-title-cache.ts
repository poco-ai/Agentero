import type { AcpLoadSessionResult, AcpSessionInfo } from "@/lib/agent/api";
import { displayHistoryTitle } from "@/lib/agent/prompt-display";
import { readJsonStorage, writeJsonStorage } from "@/lib/platform/storage";
import { STORAGE_KEYS } from "@/lib/platform/storage-registry";

/**
 * Best-effort cache of hydrated ACP history titles.
 *
 * `session/list` does not include user prompts, so titles for agents like Kimi
 * must be derived via `session/load`. Caching avoids re-loading every session
 * on each Agent panel mount / history open (#484).
 *
 * Non-authoritative: a missing/stale entry just triggers another load.
 * User renames (#710) are stored as overrides and always win over ACP titles.
 */

const STORAGE_KEY = STORAGE_KEYS.agentHistoryTitles;
const OVERRIDE_KEY = STORAGE_KEYS.agentHistoryTitleOverrides;
const EMPTY_KEY = STORAGE_KEYS.agentEmptySessions;
const DISMISSED_KEY = STORAGE_KEYS.agentDismissedSessions;
const MAX_ENTRIES = 400;
const MAX_EMPTY = 2000;

const historyEditListeners = new Set<() => void>();
let historyEditRevision = 0;

function notifyHistoryEdit(): void {
	historyEditRevision += 1;
	for (const listener of historyEditListeners) listener();
}

function onHistoryStorage(event: StorageEvent): void {
	if (event.key === OVERRIDE_KEY || event.key === DISMISSED_KEY) {
		notifyHistoryEdit();
	}
}

export function subscribeHistoryEdits(listener: () => void): () => void {
	if (!historyEditListeners.size) {
		window.addEventListener("storage", onHistoryStorage);
	}
	historyEditListeners.add(listener);
	return () => {
		historyEditListeners.delete(listener);
		if (!historyEditListeners.size) {
			window.removeEventListener("storage", onHistoryStorage);
		}
	};
}

export function historyEditSnapshot(): number {
	return historyEditRevision;
}

type CacheMap = Record<string, string>;

function cacheKey(agentId: string, sessionId: string): string {
	return `${agentId}\0${sessionId}`;
}

function readAll(): CacheMap {
	const parsed = readJsonStorage<unknown>(STORAGE_KEY, null);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return {};
	}
	const out: CacheMap = {};
	for (const [k, v] of Object.entries(parsed as CacheMap)) {
		if (typeof k === "string" && typeof v === "string" && v.trim()) {
			out[k] = v.trim();
		}
	}
	return out;
}

function writeAll(map: CacheMap): void {
	const entries = Object.entries(map);
	const trimmed =
		entries.length > MAX_ENTRIES
			? Object.fromEntries(entries.slice(entries.length - MAX_ENTRIES))
			: map;
	writeJsonStorage(STORAGE_KEY, trimmed);
}

function readOverrides(): CacheMap {
	const parsed = readJsonStorage<unknown>(OVERRIDE_KEY, null);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return {};
	}
	const out: CacheMap = {};
	for (const [k, v] of Object.entries(parsed as CacheMap)) {
		if (typeof k === "string" && typeof v === "string" && v.trim()) {
			out[k] = v.trim();
		}
	}
	return out;
}

function writeOverrides(map: CacheMap): void {
	const entries = Object.entries(map);
	const trimmed =
		entries.length > MAX_ENTRIES
			? Object.fromEntries(entries.slice(entries.length - MAX_ENTRIES))
			: map;
	writeJsonStorage(OVERRIDE_KEY, trimmed);
}

function lookup(
	map: CacheMap,
	agentId: string,
	sessionId: string,
	providerSessionId?: string | null,
): string | null {
	const agent = agentId.trim();
	const id = sessionId.trim();
	if (!agent || !id) return null;
	const providerId = providerSessionId?.trim() || id;
	return (
		map[cacheKey(agent, providerId)]?.trim() ||
		map[cacheKey(agent, id)]?.trim() ||
		null
	);
}

export function isSessionIdPrefixTitle(
	title: string,
	sessionId: string,
): boolean {
	const trimmed = title.trim();
	const id = sessionId.trim();
	return Boolean(
		trimmed &&
			id &&
			(trimmed === id || (trimmed.length >= 6 && id.startsWith(trimmed))),
	);
}

export function titleFromLoadedHistory(history: AcpLoadSessionResult): string {
	for (const line of history.lines) {
		if (line.kind !== "user") continue;
		const title = displayHistoryTitle(line.text);
		if (title) return title;
	}
	return displayHistoryTitle(history.title ?? "");
}

export function applyListedHistoryTitles(
	agentId: string,
	sessions: AcpSessionInfo[],
): AcpSessionInfo[] {
	const cached = readAll();
	const overrides = readOverrides();
	const empty = readEmptySessions();
	const dismissed = readDismissedSessions();
	return sessions.flatMap((session) => {
		const id = session.sessionId;
		const key = cacheKey(agentId, id);
		if (empty[key] || dismissed[key]) return [];
		const supplied = displayHistoryTitle(session.title ?? "");
		const saved = lookup(cached, agentId, id);
		const title =
			lookup(overrides, agentId, id) ??
			((!isSessionIdPrefixTitle(supplied, id) && supplied) ||
				(saved && !isSessionIdPrefixTitle(saved, id) ? saved : null));
		return [{ ...session, title }];
	});
}

export function getCachedHistoryTitle(
	agentId: string,
	sessionId: string,
): string | null {
	const id = sessionId.trim();
	const agent = agentId.trim();
	if (!id || !agent) return null;
	const value = readAll()[cacheKey(agent, id)];
	return value?.trim() || null;
}

/** User-renamed title that must not be overwritten by ACP pushes. */
export function getOverriddenHistoryTitle(
	agentId: string,
	sessionId: string,
	providerSessionId?: string | null,
): string | null {
	return lookup(readOverrides(), agentId, sessionId, providerSessionId);
}

export function setCachedHistoryTitle(
	agentId: string,
	sessionId: string,
	title: string,
): void {
	const id = sessionId.trim();
	const agent = agentId.trim();
	const cleaned = title.trim();
	if (!id || !agent || !cleaned) return;
	const map = readAll();
	map[cacheKey(agent, id)] = cleaned;
	writeAll(map);
}

/**
 * Persist a user-chosen history title. Writes both the regular cache and the
 * override map so re-list / session_info_update cannot clobber it (#710).
 */
export function setUserHistoryTitle(
	agentId: string,
	sessionId: string,
	title: string,
	providerSessionId?: string | null,
): void {
	const id = sessionId.trim();
	const agent = agentId.trim();
	const cleaned = title.trim();
	if (!id || !agent || !cleaned) return;
	const providerId = providerSessionId?.trim() || id;
	setCachedHistoryTitle(agent, providerId, cleaned);
	if (providerId !== id) setCachedHistoryTitle(agent, id, cleaned);
	const overrides = readOverrides();
	overrides[cacheKey(agent, providerId)] = cleaned;
	if (providerId !== id) overrides[cacheKey(agent, id)] = cleaned;
	writeOverrides(overrides);
	notifyHistoryEdit();
}

function readFlagSet(storageKey: string): CacheMap {
	const parsed = readJsonStorage<unknown>(storageKey, null);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return {};
	}
	const out: CacheMap = {};
	for (const [key, value] of Object.entries(parsed)) {
		if (value === true) out[key] = "1";
	}
	return out;
}

function writeFlagSet(storageKey: string, map: CacheMap): void {
	const entries = Object.entries(map);
	const trimmed =
		entries.length > MAX_EMPTY
			? Object.fromEntries(entries.slice(entries.length - MAX_EMPTY))
			: map;
	const stored: Record<string, true> = {};
	for (const key of Object.keys(trimmed)) stored[key] = true;
	writeJsonStorage(storageKey, stored);
}

function readEmptySessions(): CacheMap {
	return readFlagSet(EMPTY_KEY);
}

function writeEmptySessions(map: CacheMap): void {
	writeFlagSet(EMPTY_KEY, map);
}

/** ACP sessions whose transcript had no lines the last time we loaded them. */
export function isEmptyAcpSession(agentId: string, sessionId: string): boolean {
	const id = sessionId.trim();
	const agent = agentId.trim();
	if (!id || !agent) return false;
	return readEmptySessions()[cacheKey(agent, id)] === "1";
}

export function rememberEmptyAcpSession(
	agentId: string,
	sessionId: string,
): void {
	const id = sessionId.trim();
	const agent = agentId.trim();
	if (!id || !agent) return;
	const map = readEmptySessions();
	const key = cacheKey(agent, id);
	if (map[key] === "1") return;
	map[key] = "1";
	writeEmptySessions(map);
}

function readDismissedSessions(): CacheMap {
	return readFlagSet(DISMISSED_KEY);
}

function writeDismissedSessions(map: CacheMap): void {
	writeFlagSet(DISMISSED_KEY, map);
}

/** Sessions the user removed from history. `session/list` must not bring them back. */
export function isDismissedAcpSession(
	agentId: string,
	sessionId: string,
): boolean {
	const id = sessionId.trim();
	const agent = agentId.trim();
	if (!id || !agent) return false;
	return readDismissedSessions()[cacheKey(agent, id)] === "1";
}

export function rememberDismissedAcpSession(
	agentId: string,
	sessionId: string,
): void {
	const id = sessionId.trim();
	const agent = agentId.trim();
	if (!id || !agent) return;
	const map = readDismissedSessions();
	const key = cacheKey(agent, id);
	if (map[key] === "1") return;
	map[key] = "1";
	writeDismissedSessions(map);
	notifyHistoryEdit();
}

export function forgetEmptyAcpSession(
	agentId: string,
	sessionId: string,
): void {
	const id = sessionId.trim();
	const agent = agentId.trim();
	if (!id || !agent) return;
	const map = readEmptySessions();
	const key = cacheKey(agent, id);
	if (map[key] !== "1") return;
	delete map[key];
	writeEmptySessions(map);
}

/** Apply user edits to history rows that a panel already has in memory. */
export function applyHistoryEdits<
	T extends {
		agentId: string;
		id: string;
		providerSessionId?: string | null;
		title: string;
		titleLocked?: boolean;
	},
>(sessions: T[]): T[] {
	const dismissed = readDismissedSessions();
	const overrides = readOverrides();
	return sessions.flatMap((session) => {
		const { agentId, id, providerSessionId } = session;
		if (
			dismissed[cacheKey(agentId, id)] ||
			(providerSessionId && dismissed[cacheKey(agentId, providerSessionId)])
		) {
			return [];
		}
		const title = lookup(overrides, agentId, id, providerSessionId);
		return [title ? { ...session, title, titleLocked: true } : session];
	});
}

/** Apply cached titles onto sessions that still lack a human label. */
export function applyCachedHistoryTitles<
	T extends {
		id: string;
		agentId?: string;
		title: string;
		providerSessionId?: string | null;
		titleLocked?: boolean;
	},
>(agentId: string, sessions: T[]): T[] {
	if (sessions.length === 0) return sessions;
	const map = readAll();
	const overrides = readOverrides();
	if (Object.keys(map).length === 0 && Object.keys(overrides).length === 0) {
		return sessions;
	}
	return sessions.map((session) => {
		if (session.agentId && session.agentId !== agentId) return session;
		const overridden = lookup(
			overrides,
			agentId,
			session.id,
			session.providerSessionId,
		);
		if (overridden) {
			if (session.title === overridden && session.titleLocked) return session;
			return { ...session, title: overridden, titleLocked: true };
		}
		if (session.title.trim() || session.titleLocked) return session;
		const cached = lookup(map, agentId, session.id, session.providerSessionId);
		if (!cached) return session;
		return { ...session, title: cached };
	});
}
