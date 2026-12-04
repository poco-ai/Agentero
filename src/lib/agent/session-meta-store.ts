/**
 * Local persistent metadata index for Agent sessions across all Vaults.
 *
 * ACP agents own transcript storage on disk, so Agentero layers user-facing
 * organization (archive, pin, custom folders, cross-vault grouping, fork
 * lineage, parent/subagent relations, and cumulative turn telemetry) here.
 */

import { createStore, useStore } from "zustand";
import { readJsonStorage, writeJsonStorage } from "@/lib/core/storage";

const STORAGE_KEY = "agentero.agent-session-meta.v1";

export type SessionGroupBy = "project" | "time" | "agent";

export type SessionSortMode = "manual" | "recent";

export type SessionFolder = {
	id: string;
	name: string;
	/** Vault root this folder belongs to, or null for global/unscoped. */
	vaultPath: string | null;
	collapsed?: boolean;
	createdAt: number;
};

export type SessionTelemetrySummary = {
	totalInputTokens: number;
	totalOutputTokens: number;
	totalThoughtTokens: number;
	totalCachedReadTokens: number;
	totalCachedWriteTokens: number;
	totalCostAmount: number;
	costCurrency: string;
	turnCount: number;
	lastTps: number | null;
	lastElapsedMs: number | null;
	lastTtftMs: number | null;
	lastToolMs: number | null;
	lastLlmMs: number | null;
	lastModelId: string | null;
	lastInputTokens: number | null;
	lastOutputTokens: number | null;
	lastThoughtTokens: number | null;
	lastCachedReadTokens: number | null;
	lastCachedWriteTokens: number | null;
	lastContextUsed: number | null;
	lastContextSize: number | null;
};

export type SessionMetaEntry = {
	archivedAt?: number | null;
	pinned?: boolean;
	folderId?: string | null;
	vaultPath?: string | null;
	parentSessionId?: string | null;
	forkedFromSessionId?: string | null;
	roleId?: string | null;
	telemetry?: SessionTelemetrySummary;
	/**
	 * Last time a turn finished without the session on screen, and the last time
	 * the user looked at it. `lastFinishedAt > lastSeenAt` marks a session whose
	 * reply is waiting: the sidebar swaps its agent mark for a completion dot.
	 */
	lastFinishedAt?: number | null;
	lastSeenAt?: number | null;
};

export type TurnTelemetryInput = {
	inputTokens?: number | null;
	outputTokens?: number | null;
	thoughtTokens?: number | null;
	cachedReadTokens?: number | null;
	cachedWriteTokens?: number | null;
	totalTokens?: number | null;
	cost?: { amount: number | null; currency: string } | null;
	elapsedMs?: number | null;
	ttftMs?: number | null;
	toolMs?: number | null;
	llmMs?: number | null;
	tokensPerSecond?: number | null;
	modelId?: string | null;
};

type PersistedState = {
	folders: SessionFolder[];
	entries: Record<string, SessionMetaEntry>;
	groupBy: SessionGroupBy;
	sortMode: SessionSortMode;
	/** Manual drag order per session key. Lower renders first; groups renumber their own rows. */
	manualRanks: Record<string, number>;
	collapsedGroups: Record<string, boolean>;
};

export type SessionMetaState = PersistedState & {
	archiveSession: (key: string, archivedAt?: number) => void;
	unarchiveSession: (key: string) => void;
	archiveSessions: (keys: string[], archivedAt?: number) => void;
	unarchiveSessions: (keys: string[]) => void;
	togglePin: (key: string) => void;
	setPinned: (key: string, pinned: boolean) => void;
	moveToFolder: (key: string, folderId: string | null) => void;
	renameFolder: (folderId: string, name: string) => void;
	deleteFolder: (folderId: string) => void;
	toggleFolderCollapsed: (folderId: string) => void;
	setGroupBy: (groupBy: SessionGroupBy) => void;
	setSortMode: (sortMode: SessionSortMode) => void;
	setManualRanks: (keysInOrder: string[]) => void;
	toggleGroupCollapsed: (groupKey: string) => void;
	setSessionVault: (key: string, vaultPath: string | null) => void;
	setForkOrigin: (key: string, forkedFromSessionId: string) => void;
	setParentSession: (key: string, parentSessionId: string | null) => void;
	setSessionRole: (key: string, roleId: string | null) => void;
	/** Remember a finished turn the user has not looked at yet. */
	noteTurnFinished: (key: string, finishedAt?: number) => void;
	/** The user is looking at the session now; clears its completion dot. */
	markSessionSeen: (key: string, seenAt?: number) => void;
	recordTurnTelemetry: (key: string, turn: TurnTelemetryInput) => void;
	recordContextUsage: (
		key: string,
		used: number,
		size: number,
		cost?: { amount: number | null; currency: string } | null,
	) => void;
};

const EMPTY_TELEMETRY: SessionTelemetrySummary = {
	totalInputTokens: 0,
	totalOutputTokens: 0,
	totalThoughtTokens: 0,
	totalCachedReadTokens: 0,
	totalCachedWriteTokens: 0,
	totalCostAmount: 0,
	costCurrency: "USD",
	turnCount: 0,
	lastTps: null,
	lastElapsedMs: null,
	lastTtftMs: null,
	lastToolMs: null,
	lastLlmMs: null,
	lastModelId: null,
	lastInputTokens: null,
	lastOutputTokens: null,
	lastThoughtTokens: null,
	lastCachedReadTokens: null,
	lastCachedWriteTokens: null,
	lastContextUsed: null,
	lastContextSize: null,
};

/** Canonical key used across sidebar, header, and archive views. */
export function sessionMetaKey(
	agentId: string | null | undefined,
	sessionId: string | null | undefined,
): string {
	const sid = sessionId?.trim() ?? "";
	if (!sid) return "";
	const aid = agentId?.trim();
	return aid ? `${aid}::${sid}` : sid;
}

/** Normalize vault paths for stable cross-platform grouping keys. */
export function normalizeVaultKey(path: string | null | undefined): string {
	if (!path) return "";
	return path.replace(/\\/g, "/").replace(/\/+$/, "");
}

function loadInitial(): PersistedState {
	const raw = readJsonStorage<Partial<PersistedState>>(STORAGE_KEY, {});
	const groupBy: SessionGroupBy =
		raw.groupBy === "time" || raw.groupBy === "agent" ? raw.groupBy : "project";
	return {
		folders: Array.isArray(raw.folders) ? raw.folders : [],
		entries: raw.entries && typeof raw.entries === "object" ? raw.entries : {},
		groupBy,
		sortMode: raw.sortMode === "manual" ? "manual" : "recent",
		manualRanks:
			raw.manualRanks && typeof raw.manualRanks === "object"
				? raw.manualRanks
				: {},
		collapsedGroups:
			raw.collapsedGroups && typeof raw.collapsedGroups === "object"
				? raw.collapsedGroups
				: {},
	};
}

function persist(state: PersistedState): void {
	writeJsonStorage(STORAGE_KEY, {
		folders: state.folders,
		entries: state.entries,
		groupBy: state.groupBy,
		sortMode: state.sortMode,
		manualRanks: state.manualRanks,
		collapsedGroups: state.collapsedGroups,
	});
}

function patchEntry(
	entries: Record<string, SessionMetaEntry>,
	key: string,
	updater: (prev: SessionMetaEntry) => SessionMetaEntry,
): Record<string, SessionMetaEntry> {
	if (!key) return entries;
	const prev = entries[key] ?? {};
	return { ...entries, [key]: updater(prev) };
}

export const sessionMetaStore = createStore<SessionMetaState>((set, get) => {
	const updateAndPersist = (
		updater: (state: SessionMetaState) => Partial<PersistedState>,
	) => {
		set((prev) => {
			const patch = updater(prev);
			const next = { ...prev, ...patch };
			persist(next);
			return patch;
		});
	};

	return {
		...loadInitial(),

		archiveSession: (key, archivedAt = Date.now()) => {
			if (!key) return;
			updateAndPersist((s) => ({
				entries: patchEntry(s.entries, key, (prev) => ({
					...prev,
					archivedAt,
				})),
			}));
		},

		unarchiveSession: (key) => {
			if (!key) return;
			updateAndPersist((s) => ({
				entries: patchEntry(s.entries, key, (prev) => ({
					...prev,
					archivedAt: null,
				})),
			}));
		},

		archiveSessions: (keys, archivedAt = Date.now()) => {
			const valid = keys.filter(Boolean);
			if (!valid.length) return;
			updateAndPersist((s) => {
				let entries = s.entries;
				for (const key of valid) {
					entries = patchEntry(entries, key, (prev) => ({
						...prev,
						archivedAt,
					}));
				}
				return { entries };
			});
		},

		unarchiveSessions: (keys) => {
			const valid = keys.filter(Boolean);
			if (!valid.length) return;
			updateAndPersist((s) => {
				let entries = s.entries;
				for (const key of valid) {
					entries = patchEntry(entries, key, (prev) => ({
						...prev,
						archivedAt: null,
					}));
				}
				return { entries };
			});
		},

		togglePin: (key) => {
			if (!key) return;
			updateAndPersist((s) => ({
				entries: patchEntry(s.entries, key, (prev) => ({
					...prev,
					pinned: !prev.pinned,
				})),
			}));
		},

		setPinned: (key, pinned) => {
			if (!key) return;
			updateAndPersist((s) => ({
				entries: patchEntry(s.entries, key, (prev) => ({
					...prev,
					pinned,
				})),
			}));
		},

		moveToFolder: (key, folderId) => {
			if (!key) return;
			updateAndPersist((s) => ({
				entries: patchEntry(s.entries, key, (prev) => ({
					...prev,
					folderId,
				})),
			}));
		},

		renameFolder: (folderId, name) => {
			const trimmed = name.trim();
			if (!trimmed) return;
			updateAndPersist((s) => ({
				folders: s.folders.map((folder) =>
					folder.id === folderId ? { ...folder, name: trimmed } : folder,
				),
			}));
		},

		deleteFolder: (folderId) => {
			updateAndPersist((s) => {
				const entries: Record<string, SessionMetaEntry> = {};
				for (const [k, v] of Object.entries(s.entries)) {
					entries[k] = v.folderId === folderId ? { ...v, folderId: null } : v;
				}
				return {
					folders: s.folders.filter((f) => f.id !== folderId),
					entries,
				};
			});
		},

		toggleFolderCollapsed: (folderId) => {
			updateAndPersist((s) => ({
				folders: s.folders.map((folder) =>
					folder.id === folderId
						? { ...folder, collapsed: !folder.collapsed }
						: folder,
				),
			}));
		},

		setGroupBy: (groupBy) => {
			updateAndPersist(() => ({ groupBy }));
		},

		setSortMode: (sortMode) => {
			updateAndPersist(() => ({ sortMode }));
		},

		setManualRanks: (keysInOrder) => {
			const keys = keysInOrder.filter(Boolean);
			if (!keys.length) return;
			updateAndPersist((s) => {
				const manualRanks = { ...s.manualRanks };
				keys.forEach((key, index) => {
					manualRanks[key] = index;
				});
				return { manualRanks };
			});
		},

		toggleGroupCollapsed: (groupKey) => {
			updateAndPersist((s) => ({
				collapsedGroups: {
					...s.collapsedGroups,
					[groupKey]: !s.collapsedGroups[groupKey],
				},
			}));
		},

		setSessionVault: (key, vaultPath) => {
			if (!key) return;
			const normalized = vaultPath ? normalizeVaultKey(vaultPath) : null;
			if (get().entries[key]?.vaultPath === normalized) return;
			updateAndPersist((s) => ({
				entries: patchEntry(s.entries, key, (prev) => ({
					...prev,
					vaultPath: normalized,
				})),
			}));
		},

		setForkOrigin: (key, forkedFromSessionId) => {
			if (!key || !forkedFromSessionId) return;
			updateAndPersist((s) => ({
				entries: patchEntry(s.entries, key, (prev) => ({
					...prev,
					forkedFromSessionId,
				})),
			}));
		},

		setParentSession: (key, parentSessionId) => {
			if (!key) return;
			updateAndPersist((s) => ({
				entries: patchEntry(s.entries, key, (prev) => ({
					...prev,
					parentSessionId,
				})),
			}));
		},

		setSessionRole: (key, roleId) => {
			if (!key) return;
			updateAndPersist((s) => ({
				entries: patchEntry(s.entries, key, (prev) => ({
					...prev,
					roleId,
				})),
			}));
		},

		noteTurnFinished: (key, finishedAt = Date.now()) => {
			if (!key) return;
			updateAndPersist((s) => ({
				entries: patchEntry(s.entries, key, (prev) => ({
					...prev,
					lastFinishedAt: finishedAt,
				})),
			}));
		},

		markSessionSeen: (key, seenAt = Date.now()) => {
			if (!key) return;
			// Only a pending reply is worth clearing, so merely looking at a
			// session never grows the stored metadata.
			if (!hasPendingCompletion(get().entries[key])) return;
			updateAndPersist((s) => ({
				entries: patchEntry(s.entries, key, (entry) => ({
					...entry,
					lastSeenAt: seenAt,
				})),
			}));
		},

		recordTurnTelemetry: (key, turn) => {
			if (!key) return;
			updateAndPersist((s) => ({
				entries: patchEntry(s.entries, key, (prev) => {
					const base = prev.telemetry ?? EMPTY_TELEMETRY;
					const inTok = turn.inputTokens ?? 0;
					const outTok = turn.outputTokens ?? 0;
					const thoughtTok = turn.thoughtTokens ?? 0;
					const cacheRead = turn.cachedReadTokens ?? 0;
					const cacheWrite = turn.cachedWriteTokens ?? 0;
					// Cost from UsageUpdate is often cumulative session spend; take max
					// when non-decreasing so multi-step updates never double-count.
					const nextCost =
						turn.cost &&
						typeof turn.cost.amount === "number" &&
						Number.isFinite(turn.cost.amount)
							? Math.max(base.totalCostAmount, turn.cost.amount)
							: base.totalCostAmount;
					const next: SessionTelemetrySummary = {
						...base,
						totalInputTokens: base.totalInputTokens + inTok,
						totalOutputTokens: base.totalOutputTokens + outTok,
						totalThoughtTokens: base.totalThoughtTokens + thoughtTok,
						totalCachedReadTokens: base.totalCachedReadTokens + cacheRead,
						totalCachedWriteTokens: base.totalCachedWriteTokens + cacheWrite,
						totalCostAmount: nextCost,
						costCurrency: turn.cost?.currency || base.costCurrency,
						turnCount: base.turnCount + 1,
						lastTps: turn.tokensPerSecond ?? base.lastTps,
						lastElapsedMs: turn.elapsedMs ?? base.lastElapsedMs,
						lastTtftMs: turn.ttftMs ?? base.lastTtftMs,
						lastToolMs: turn.toolMs ?? base.lastToolMs,
						lastLlmMs: turn.llmMs ?? base.lastLlmMs,
						lastModelId: turn.modelId ?? base.lastModelId,
						lastInputTokens: turn.inputTokens ?? base.lastInputTokens,
						lastOutputTokens: turn.outputTokens ?? base.lastOutputTokens,
						lastThoughtTokens: turn.thoughtTokens ?? base.lastThoughtTokens,
						lastCachedReadTokens:
							turn.cachedReadTokens ?? base.lastCachedReadTokens,
						lastCachedWriteTokens:
							turn.cachedWriteTokens ?? base.lastCachedWriteTokens,
					};
					return { ...prev, telemetry: next };
				}),
			}));
		},

		recordContextUsage: (key, used, size, cost) => {
			if (!key || size <= 0) return;
			updateAndPersist((s) => ({
				entries: patchEntry(s.entries, key, (prev) => {
					const base = prev.telemetry ?? EMPTY_TELEMETRY;
					const nextCost =
						cost &&
						typeof cost.amount === "number" &&
						Number.isFinite(cost.amount)
							? Math.max(base.totalCostAmount, cost.amount)
							: base.totalCostAmount;
					return {
						...prev,
						telemetry: {
							...base,
							lastContextUsed: used,
							lastContextSize: size,
							totalCostAmount: nextCost,
							costCurrency: cost?.currency || base.costCurrency,
						},
					};
				}),
			}));
		},
	};
});

export function useSessionMetaStore<T>(
	selector: (state: SessionMetaState) => T,
): T {
	return useStore(sessionMetaStore, selector);
}

/** A finished turn whose reply the user has not opened yet. */
export function hasPendingCompletion(
	entry: Pick<SessionMetaEntry, "lastFinishedAt" | "lastSeenAt"> | undefined,
): boolean {
	if (!entry?.lastFinishedAt) return false;
	return entry.lastFinishedAt > (entry.lastSeenAt ?? 0);
}

/** Lookup entry by `(agentId, sessionId)` with bare `sessionId` fallback. */
export function lookupSessionMeta(
	entries: Record<string, SessionMetaEntry>,
	agentId: string | null | undefined,
	sessionId: string | null | undefined,
): SessionMetaEntry | undefined {
	if (!sessionId) return undefined;
	const full = sessionMetaKey(agentId, sessionId);
	return entries[full] ?? entries[sessionId];
}

export function formatCompactTokens(value: number | null | undefined): string {
	if (value == null || !Number.isFinite(value) || value <= 0) return "0";
	if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
	if (value >= 10_000) return `${Math.round(value / 1000)}k`;
	if (value >= 1_000) return `${(value / 1000).toFixed(1)}k`;
	return String(Math.round(value));
}

export function formatCostUsd(
	amount: number | null | undefined,
	currency = "USD",
): string | null {
	if (amount == null || !Number.isFinite(amount) || amount <= 0) return null;
	const symbol = currency === "USD" ? "$" : `${currency} `;
	if (amount < 0.01) return `${symbol}${amount.toFixed(4)}`;
	if (amount < 1) return `${symbol}${amount.toFixed(3)}`;
	return `${symbol}${amount.toFixed(2)}`;
}

export function formatDurationMs(ms: number | null | undefined): string | null {
	if (ms == null || !Number.isFinite(ms) || ms <= 0) return null;
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const sec = ms / 1000;
	if (sec < 60) return `${sec.toFixed(1)}s`;
	const mins = Math.floor(sec / 60);
	const rem = Math.round(sec % 60);
	return `${mins}m ${rem}s`;
}

export function formatTps(tps: number | null | undefined): string | null {
	if (tps == null || !Number.isFinite(tps) || tps <= 0) return null;
	return `~${tps >= 100 ? Math.round(tps) : tps.toFixed(1)} tok/s`;
}

export function computeCacheHitPercent(
	inputTokens: number | null | undefined,
	cachedReadTokens: number | null | undefined,
): number | null {
	if (!cachedReadTokens || cachedReadTokens <= 0) return null;
	const totalInput = (inputTokens ?? 0) + cachedReadTokens;
	if (totalInput <= 0) return null;
	return Math.round((cachedReadTokens / totalInput) * 100);
}
