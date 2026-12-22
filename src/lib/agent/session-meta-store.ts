/**
 * Local persistent metadata index for Agent sessions across all Vaults.
 *
 * ACP agents own transcript storage on disk, so Agentero layers user-facing
 * organization (archive, pin, custom folders, cross-vault grouping, fork
 * lineage, parent/subagent relations, and cumulative turn telemetry) here.
 */

import { createStore } from "zustand/vanilla";
import { encodeMentionToken } from "@/lib/agent/composer-inline-tokens";
import {
	readJsonStorage,
	removeStorageKey,
	writeJsonStorage,
} from "@/lib/platform/storage";
import {
	LEGACY_STORAGE_KEYS,
	STORAGE_KEYS,
} from "@/lib/platform/storage-registry";

const PREFIX = STORAGE_KEYS.sessionMetaPrefix;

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

export type SessionPaperRef = {
	/** Catalog paper id (`PaperRecord_Serialize.id`). */
	id: string;
	/** Vault-relative paper folder, normalized by `normalizeVaultKey`. */
	path: string;
	/** Owning Vault; ids are folder-derived, so they collide across Vaults. */
	vaultPath: string;
	/** When the edge was first written, used to order rows the agent no longer lists. */
	addedAt: number;
};

export type SessionTurnMarkup = {
	/** 0-based index among visible user turns in the session. */
	userIndex: number;
	/** Normalized visible plain text for resilient matching on reload. */
	plain: string;
	/** Composer draft with inline chip tokens (`{{m:...}}`, `{{s:...}}`, `{{c:...}}`, etc.). */
	markup: string;
};

export type SessionMetaEntry = {
	archivedAt?: number | null;
	pinned?: boolean;
	folderId?: string | null;
	vaultPath?: string | null;
	parentSessionId?: string | null;
	forkedFromSessionId?: string | null;
	roleId?: string | null;
	/**
	 * Papers this session was used with, deduplicated by paper id. A session
	 * may touch several papers and a paper collects many sessions, so the
	 * reverse lookup is computed on read instead of persisted.
	 */
	papers?: SessionPaperRef[];
	/** Last title seen for the session, so a row outlives agent-side cleanup. */
	titleSnapshot?: string;
	/**
	 * Composer drafts with inline chip tokens (`{{m:...}}`, `{{s:...}}`, etc.)
	 * persisted locally so reloaded ACP transcripts restore the exact chips.
	 */
	turnMarkups?: SessionTurnMarkup[];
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
	/** Record that a session was used with a paper. Idempotent per paper. */
	addSessionPaper: (
		key: string,
		paper: Omit<SessionPaperRef, "addedAt">,
	) => void;
	/** Remember the session title so a row survives agent-side cleanup. */
	noteSessionTitle: (key: string, title: string) => void;
	/** Persist inline chip drafts keyed by durable session so reload redraws chips. */
	setSessionTurnMarkups: (
		key: string,
		turnMarkups: SessionTurnMarkup[],
	) => void;
	/** Follow a paper rename or merge so edges keep pointing at the survivor. */
	remapSessionPapers: (remap: {
		vaultPath: string;
		oldPaperId: string;
		newPaperId: string;
		oldPath: string;
		newPath: string;
		merged: boolean;
	}) => void;
	/** Drop everything stored for a session the user deleted. */
	removeSessionMeta: (key: string) => void;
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

// Independent keys make concurrent pin/archive edits commute even when
// both webviews start from the same snapshot. Arrays are whole field values.
const preferences = [
	"folders",
	"groupBy",
	"sortMode",
	"manualRanks",
	"collapsedGroups",
] as const;

function* changes(
	previous: Partial<PersistedState>,
	patch: Partial<PersistedState>,
) {
	for (const field of preferences) {
		if (field in patch && previous[field] !== patch[field]) {
			yield [PREFIX + field, patch[field]] as const;
		}
	}
	if (!patch.entries || previous.entries === patch.entries) return;
	const keys = new Set([
		...Object.keys(previous.entries ?? {}),
		...Object.keys(patch.entries),
	]);
	for (const key of keys) {
		const before = previous.entries?.[key];
		const after = patch.entries[key];
		if (before === after) continue;
		const fields = new Set([
			...Object.keys(before ?? {}),
			...Object.keys(after ?? {}),
		]);
		for (const name of fields) {
			const field = name as keyof SessionMetaEntry;
			if (before?.[field] !== after?.[field]) {
				yield [PREFIX + JSON.stringify([key, field]), after?.[field]] as const;
			}
		}
	}
}

function loadInitial(): PersistedState {
	const legacy = readJsonStorage<Partial<PersistedState> | null>(
		LEGACY_STORAGE_KEYS.sessionMeta,
		null,
	);
	const raw = legacy ?? {};
	const entries: PersistedState["entries"] = Object.create(null);
	if (legacy?.entries && typeof legacy.entries === "object")
		Object.assign(entries, legacy.entries);
	try {
		if (typeof localStorage !== "undefined") {
			// Resume interrupted imports without overwriting newer v2 edits.
			if (legacy) {
				let verified = true;
				for (const [key, value] of changes({}, legacy)) {
					if (localStorage.getItem(key) !== null) continue;
					if (
						!writeJsonStorage(key, value) ||
						localStorage.getItem(key) !== JSON.stringify(value)
					)
						verified = false;
				}
				if (verified) removeStorageKey(LEGACY_STORAGE_KEYS.sessionMeta);
			}
			for (let i = 0; i < localStorage.length; i++) {
				const key = localStorage.key(i);
				if (!key?.startsWith(PREFIX)) continue;
				const suffix = key.slice(PREFIX.length);
				const value = readJsonStorage<unknown>(key, undefined);
				if (value === undefined) continue;
				if (preferences.some((field) => field === suffix)) {
					Object.assign(raw, { [suffix]: value });
				} else if (suffix.startsWith("[")) {
					let pair: unknown;
					try {
						pair = JSON.parse(suffix);
					} catch {
						continue;
					}
					if (
						!Array.isArray(pair) ||
						pair.length !== 2 ||
						!pair.every((v) => typeof v === "string")
					)
						continue;
					const [id, field] = pair;
					entries[id] = { ...entries[id], [field]: value };
				}
			}
		}
	} catch {
		// Storage may be unavailable or restricted. Preserve the legacy snapshot.
	}
	const groupBy: SessionGroupBy =
		raw.groupBy === "time" || raw.groupBy === "agent" ? raw.groupBy : "project";
	return {
		folders: Array.isArray(raw.folders) ? raw.folders : [],
		entries,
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

/** Keep one ref per paper; a later ref refreshes the stored path in place. */
function dedupePapers(papers: SessionPaperRef[]): SessionPaperRef[] {
	const byPaper = new Map<string, SessionPaperRef>();
	for (const paper of papers) {
		const id = paper.id.trim();
		if (!id) continue;
		const vaultPath = normalizeVaultKey(paper.vaultPath);
		byPaper.set(`${vaultPath}\u0000${id}`, {
			...paper,
			id,
			path: normalizeVaultKey(paper.path),
			vaultPath,
		});
	}
	return [...byPaper.values()];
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
			for (const [key, value] of changes(prev, patch)) {
				if (value === undefined) removeStorageKey(key);
				else writeJsonStorage(key, value);
			}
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

		addSessionPaper: (key, paper) => {
			const id = paper.id.trim();
			if (!key || !id) return;
			const vaultPath = normalizeVaultKey(paper.vaultPath);
			const prev = get().entries[key]?.papers ?? [];
			const existing = prev.find(
				(candidate) =>
					candidate.id === id &&
					normalizeVaultKey(candidate.vaultPath) === vaultPath,
			);
			const ref: SessionPaperRef = {
				id,
				path: normalizeVaultKey(paper.path),
				vaultPath,
				addedAt: existing?.addedAt ?? Date.now(),
			};
			if (
				existing &&
				existing.path === ref.path &&
				normalizeVaultKey(existing.vaultPath) === ref.vaultPath
			) {
				return;
			}
			updateAndPersist((s) => ({
				entries: patchEntry(s.entries, key, (entry) => ({
					...entry,
					papers: dedupePapers([...prev, ref]),
				})),
			}));
		},

		noteSessionTitle: (key, title) => {
			const trimmed = title.trim();
			if (!key || !trimmed) return;
			if (get().entries[key]?.titleSnapshot === trimmed) return;
			updateAndPersist((s) => ({
				entries: patchEntry(s.entries, key, (entry) => ({
					...entry,
					titleSnapshot: trimmed,
				})),
			}));
		},

		setSessionTurnMarkups: (key, turnMarkups) => {
			if (!key) return;
			const prev = get().entries[key]?.turnMarkups;
			if (turnMarkups.length === 0) {
				if (!prev?.length) return;
				updateAndPersist((s) => ({
					entries: patchEntry(s.entries, key, (entry) => {
						const { turnMarkups: _dropped, ...rest } = entry;
						return rest;
					}),
				}));
				return;
			}
			if (
				prev &&
				prev.length === turnMarkups.length &&
				prev.every(
					(item, index) =>
						item.userIndex === turnMarkups[index]?.userIndex &&
						item.plain === turnMarkups[index]?.plain &&
						item.markup === turnMarkups[index]?.markup,
				)
			) {
				return;
			}
			updateAndPersist((s) => ({
				entries: patchEntry(s.entries, key, (entry) => ({
					...entry,
					turnMarkups: turnMarkups.map((item) => ({ ...item })),
				})),
			}));
		},

		remapSessionPapers: ({
			vaultPath,
			oldPaperId,
			newPaperId,
			oldPath,
			newPath,
			merged,
		}) => {
			const vault = normalizeVaultKey(vaultPath);
			const oldId = oldPaperId.trim();
			const newId = newPaperId.trim();
			const from = normalizeVaultKey(oldPath);
			const to = normalizeVaultKey(newPath);
			if (!oldId && !from) return;
			const oldMention =
				from && to && from !== to ? encodeMentionToken(from) : "";
			const newMention =
				from && to && from !== to ? encodeMentionToken(to) : "";
			const patched: Record<string, SessionMetaEntry> = {};
			for (const [key, entry] of Object.entries(get().entries)) {
				let paperTouched = false;
				let remappedPapers = entry.papers;
				if (entry.papers?.length) {
					const mapped = entry.papers.map((paper) => {
						if (normalizeVaultKey(paper.vaultPath) !== vault) return paper;
						const hitsOld =
							(oldId !== "" && paper.id === oldId) ||
							(from !== "" && paper.path === from);
						// A merge keeps the target paper's own edges; both sides collapse
						// onto the survivor below.
						const hitsNew = merged && newId !== "" && paper.id === newId;
						if (!hitsOld && !hitsNew) return paper;
						paperTouched = true;
						return { ...paper, id: newId || paper.id, path: to || paper.path };
					});
					if (paperTouched) remappedPapers = dedupePapers(mapped);
				}
				let markupTouched = false;
				let remappedMarkups = entry.turnMarkups;
				if (oldMention && newMention && entry.turnMarkups?.length) {
					const mappedMarkups = entry.turnMarkups.map((item) => {
						if (!item.markup.includes(oldMention)) return item;
						markupTouched = true;
						return {
							...item,
							markup: item.markup.replaceAll(oldMention, newMention),
						};
					});
					if (markupTouched) remappedMarkups = mappedMarkups;
				}
				if (!paperTouched && !markupTouched) continue;
				patched[key] = {
					...entry,
					...(paperTouched && remappedPapers ? { papers: remappedPapers } : {}),
					...(markupTouched && remappedMarkups
						? { turnMarkups: remappedMarkups }
						: {}),
				};
			}
			if (!Object.keys(patched).length) return;
			updateAndPersist((s) => ({
				entries: { ...s.entries, ...patched },
			}));
		},

		removeSessionMeta: (key) => {
			if (!key) return;
			const state = get();
			if (!(key in state.entries) && !(key in state.manualRanks)) return;
			updateAndPersist((s) => {
				const entries = { ...s.entries };
				delete entries[key];
				const manualRanks = { ...s.manualRanks };
				delete manualRanks[key];
				return { entries, manualRanks };
			});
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
			const base = get().entries[key]?.telemetry ?? EMPTY_TELEMETRY;
			const amount = cost?.amount;
			const totalCostAmount =
				typeof amount === "number" && Number.isFinite(amount)
					? Math.max(base.totalCostAmount, amount)
					: base.totalCostAmount;
			const costCurrency = cost?.currency || base.costCurrency;
			if (
				base.lastContextUsed === used &&
				base.lastContextSize === size &&
				base.totalCostAmount === totalCostAmount &&
				base.costCurrency === costCurrency
			)
				return;
			updateAndPersist((s) => ({
				entries: patchEntry(s.entries, key, (prev) => ({
					...prev,
					telemetry: {
						...base,
						lastContextUsed: used,
						lastContextSize: size,
						totalCostAmount,
						costCurrency,
					},
				})),
			}));
		},
	};
});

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

/** Inverse of `sessionMetaKey`; a bare key carries no agent id. */
export function parseSessionMetaKey(key: string): {
	agentId: string | null;
	sessionId: string;
} {
	const separator = key.indexOf("::");
	if (separator < 0) return { agentId: null, sessionId: key };
	return {
		agentId: key.slice(0, separator),
		sessionId: key.slice(separator + 2),
	};
}

/** The edge for `paperId` inside `vaultPath`, if this session has one. */
export function sessionPaperRef(
	entry: SessionMetaEntry | undefined,
	paperId: string | null | undefined,
	vaultPath: string | null | undefined,
): SessionPaperRef | undefined {
	const id = paperId?.trim();
	if (!id) return undefined;
	const vault = normalizeVaultKey(vaultPath);
	return entry?.papers?.find(
		(paper) => paper.id === id && normalizeVaultKey(paper.vaultPath) === vault,
	);
}

/** Session meta keys whose session was used with `paperId` in `vaultPath`. */
export function sessionMetaKeysForPaper(
	entries: Record<string, SessionMetaEntry>,
	paperId: string | null | undefined,
	vaultPath: string | null | undefined,
): string[] {
	const id = paperId?.trim();
	if (!id) return [];
	const keys: string[] = [];
	for (const [key, entry] of Object.entries(entries)) {
		if (sessionPaperRef(entry, id, vaultPath)) keys.push(key);
	}
	return keys;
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
