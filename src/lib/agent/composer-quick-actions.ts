/**
 * Global (cross-vault, cross-window) customization for the Agent composer:
 *  - "+" add-menu built-in item ordering and visibility
 *  - Below-composer Quick Actions bar (rich composer templates with inline
 *    /command, $skill, and @mention tokens, plus pinned built-in "+" entries)
 *    and its visibility toggle
 *
 * Persisted in Web Storage (`localStorage`) and synced live across Tauri
 * windows (main, Zen, popout, Settings) via `storage` events and
 * `BroadcastChannel`.
 */

import { createStore, useStore } from "zustand";
import {
	COMPOSER_ADD_BUILTIN_IDS,
	type ComposerAddBuiltinId,
	type ComposerAddSection,
	isComposerAddBuiltinId,
	isComposerAddSection,
} from "@/lib/agent/composer-add-menu";
import {
	encodeCommandToken,
	encodeSkillToken,
} from "@/lib/agent/composer-inline-tokens";
import {
	type AcpCommandPrefix,
	acpCommandInvocation,
	normalizeAcpCommandName,
} from "@/lib/agent/slash-commands";
import {
	readJsonStorage,
	type StorageLike,
	writeJsonStorage,
} from "@/lib/core/storage";

export type { ComposerAddBuiltinId, ComposerAddSection };
export { isComposerAddBuiltinId, isComposerAddSection };

export const DEFAULT_ADD_MENU_BUILTIN_IDS: readonly ComposerAddBuiltinId[] =
	COMPOSER_ADD_BUILTIN_IDS;

export const COMPOSER_QUICK_ACTIONS_STORAGE_KEY =
	"agentero.composer-quick-actions.v1";

const BROADCAST_CHANNEL_NAME = "agentero.composer-quick-actions.sync.v1";

export type ComposerQuickActionPrompt = {
	id: string;
	label: string;
	kind: "prompt";
	prompt: string;
	showInAddMenu?: boolean;
};

export type ComposerQuickActionBuiltin = {
	id: string;
	label?: string;
	kind: "builtin";
	builtinId: ComposerAddBuiltinId;
};

export type ComposerCustomQuickAction = ComposerQuickActionPrompt;

export type ComposerQuickAction =
	| ComposerCustomQuickAction
	| ComposerQuickActionBuiltin;

export type ComposerQuickActionInput =
	| (Omit<ComposerQuickActionPrompt, "id"> & { id?: string })
	| (Omit<ComposerQuickActionBuiltin, "id"> & { id?: string });

export type ComposerQuickActionPatch =
	| Partial<Omit<ComposerQuickActionPrompt, "id">>
	| Partial<Omit<ComposerQuickActionBuiltin, "id">>;

export type ComposerQuickActionsPrefs = {
	addMenuOrder: ComposerAddBuiltinId[];
	hiddenAddMenuIds: ComposerAddBuiltinId[];
	quickActions: ComposerQuickAction[];
	quickBarVisible: boolean;
};

export type ComposerQuickActionsState = ComposerQuickActionsPrefs & {
	setAddMenuItemVisible: (id: ComposerAddBuiltinId, visible: boolean) => void;
	reorderAddMenuItems: (
		fromId: ComposerAddBuiltinId,
		toId: ComposerAddBuiltinId,
	) => void;
	moveAddMenuItem: (id: ComposerAddBuiltinId, direction: -1 | 1) => void;
	addQuickAction: (
		input: ComposerQuickActionInput,
	) => ComposerQuickAction | null;
	updateQuickAction: (
		id: string,
		patch: ComposerQuickActionPatch,
	) => ComposerQuickAction | null;
	removeQuickAction: (id: string) => boolean;
	reorderQuickActions: (
		fromId: string,
		toId: string,
		position?: "before" | "after",
	) => void;
	moveQuickAction: (id: string, direction: -1 | 1) => void;
	togglePinBuiltin: (builtinId: ComposerAddBuiltinId) => boolean;
	setQuickBarVisible: (visible: boolean) => void;
	resetDefaults: () => void;
};

export function createDefaultComposerQuickActionsPrefs(): ComposerQuickActionsPrefs {
	return {
		addMenuOrder: [...DEFAULT_ADD_MENU_BUILTIN_IDS],
		hiddenAddMenuIds: [],
		quickActions: [],
		quickBarVisible: true,
	};
}

/** Stable default id used when pinning a built-in "+" item to the quick bar. */
export function builtinQuickActionId(builtinId: ComposerAddBuiltinId): string {
	return `builtin:${builtinId}`;
}

function createQuickActionId(): string {
	if (
		typeof crypto !== "undefined" &&
		typeof crypto.randomUUID === "function"
	) {
		return `qa-${crypto.randomUUID()}`;
	}
	return `qa-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCommandPrefix(value: unknown): value is AcpCommandPrefix {
	return value === "/" || value === "$";
}

function normalizeAddMenuOrder(raw: unknown): ComposerAddBuiltinId[] {
	const seen = new Set<ComposerAddBuiltinId>();
	const order: ComposerAddBuiltinId[] = [];
	if (Array.isArray(raw)) {
		for (const item of raw) {
			if (isComposerAddBuiltinId(item) && !seen.has(item)) {
				seen.add(item);
				order.push(item);
			}
		}
	}
	for (const id of DEFAULT_ADD_MENU_BUILTIN_IDS) {
		if (!seen.has(id)) {
			seen.add(id);
			order.push(id);
		}
	}
	return order;
}

function normalizeHiddenAddMenuIds(raw: unknown): ComposerAddBuiltinId[] {
	if (!Array.isArray(raw)) return [];
	const seen = new Set<ComposerAddBuiltinId>();
	const hidden: ComposerAddBuiltinId[] = [];
	for (const item of raw) {
		if (isComposerAddBuiltinId(item) && !seen.has(item)) {
			seen.add(item);
			hidden.push(item);
		}
	}
	return hidden;
}

function sanitizeQuickAction(
	raw: unknown,
	fallbackId?: string,
): ComposerQuickAction | null {
	if (!isRecord(raw)) return null;
	const rawId = typeof raw.id === "string" ? raw.id.trim() : "";
	const id = rawId || fallbackId?.trim() || "";
	if (!id) return null;

	const showInAddMenu = raw.showInAddMenu === true ? true : undefined;

	switch (raw.kind) {
		case "prompt": {
			const label = typeof raw.label === "string" ? raw.label.trim() : "";
			const prompt = typeof raw.prompt === "string" ? raw.prompt : "";
			if (!label || !prompt.trim()) return null;
			return showInAddMenu
				? { id, label, kind: "prompt", prompt, showInAddMenu }
				: { id, label, kind: "prompt", prompt };
		}
		case "skill": {
			// Legacy migration: convert saved standalone skill actions to unified prompt templates.
			const skillId = typeof raw.skillId === "string" ? raw.skillId.trim() : "";
			if (!skillId) return null;
			const label =
				(typeof raw.label === "string" ? raw.label.trim() : "") || skillId;
			const prompt = encodeSkillToken(skillId);
			return showInAddMenu
				? { id, label, kind: "prompt", prompt, showInAddMenu }
				: { id, label, kind: "prompt", prompt };
		}
		case "command": {
			// Legacy migration: convert saved standalone command actions to unified prompt templates.
			const rawCommandName =
				typeof raw.commandName === "string" ? raw.commandName.trim() : "";
			const commandName = normalizeAcpCommandName(rawCommandName);
			if (!commandName) return null;
			const commandPrefix: AcpCommandPrefix = isCommandPrefix(raw.commandPrefix)
				? raw.commandPrefix
				: rawCommandName.startsWith("$")
					? "$"
					: "/";
			const invocation = acpCommandInvocation({
				name: commandName,
				prefix: commandPrefix,
			});
			const label =
				(typeof raw.label === "string" ? raw.label.trim() : "") || invocation;
			const prompt = encodeCommandToken(invocation);
			return showInAddMenu
				? { id, label, kind: "prompt", prompt, showInAddMenu }
				: { id, label, kind: "prompt", prompt };
		}
		case "builtin": {
			if (!isComposerAddBuiltinId(raw.builtinId)) return null;
			const label = typeof raw.label === "string" ? raw.label.trim() : "";
			return label
				? { id, label, kind: "builtin", builtinId: raw.builtinId }
				: { id, kind: "builtin", builtinId: raw.builtinId };
		}
		default:
			return null;
	}
}

function normalizeQuickActions(raw: unknown): ComposerQuickAction[] {
	if (!Array.isArray(raw)) return [];
	const seenIds = new Set<string>();
	const seenBuiltins = new Set<ComposerAddBuiltinId>();
	const actions: ComposerQuickAction[] = [];

	for (const entry of raw) {
		const sanitized = sanitizeQuickAction(entry);
		if (!sanitized) continue;
		if (seenIds.has(sanitized.id)) continue;
		if (sanitized.kind === "builtin") {
			if (seenBuiltins.has(sanitized.builtinId)) continue;
			seenBuiltins.add(sanitized.builtinId);
		}
		seenIds.add(sanitized.id);
		actions.push(sanitized);
	}
	return actions;
}

/**
 * Sanitize untrusted persisted or imported data into valid composer prefs:
 * deduplicates built-in IDs, appends missing built-in IDs in default order,
 * and drops malformed quick-action entries safely.
 */
export function normalizeComposerQuickActionsPrefs(
	raw: unknown,
): ComposerQuickActionsPrefs {
	if (!isRecord(raw)) return createDefaultComposerQuickActionsPrefs();
	return {
		addMenuOrder: normalizeAddMenuOrder(raw.addMenuOrder),
		hiddenAddMenuIds: normalizeHiddenAddMenuIds(raw.hiddenAddMenuIds),
		quickActions: normalizeQuickActions(raw.quickActions),
		quickBarVisible:
			typeof raw.quickBarVisible === "boolean" ? raw.quickBarVisible : true,
	};
}

export function readComposerQuickActionsPrefs(
	storage?: StorageLike | null,
): ComposerQuickActionsPrefs {
	const stored =
		storage === undefined
			? readJsonStorage<unknown>(COMPOSER_QUICK_ACTIONS_STORAGE_KEY, null)
			: readJsonStorage<unknown>(
					COMPOSER_QUICK_ACTIONS_STORAGE_KEY,
					null,
					storage,
				);
	return normalizeComposerQuickActionsPrefs(stored);
}

export function writeComposerQuickActionsPrefs(
	prefs: ComposerQuickActionsPrefs,
	storage?: StorageLike | null,
): ComposerQuickActionsPrefs {
	const normalized = normalizeComposerQuickActionsPrefs(prefs);
	if (storage === undefined) {
		writeJsonStorage(COMPOSER_QUICK_ACTIONS_STORAGE_KEY, normalized);
	} else {
		writeJsonStorage(COMPOSER_QUICK_ACTIONS_STORAGE_KEY, normalized, storage);
	}
	return normalized;
}

function sameBuiltinList(
	a: readonly ComposerAddBuiltinId[],
	b: readonly ComposerAddBuiltinId[],
): boolean {
	return a.length === b.length && a.every((id, index) => id === b[index]);
}

function sameQuickAction(
	a: ComposerQuickAction,
	b: ComposerQuickAction,
): boolean {
	if (a.id !== b.id || a.kind !== b.kind || a.label !== b.label) return false;
	if (a.kind === "prompt" && b.kind === "prompt") {
		return a.prompt === b.prompt && a.showInAddMenu === b.showInAddMenu;
	}
	if (a.kind === "builtin" && b.kind === "builtin") {
		return a.builtinId === b.builtinId;
	}
	return false;
}

function samePrefs(
	a: ComposerQuickActionsPrefs,
	b: ComposerQuickActionsPrefs,
): boolean {
	return (
		a.quickBarVisible === b.quickBarVisible &&
		sameBuiltinList(a.addMenuOrder, b.addMenuOrder) &&
		sameBuiltinList(a.hiddenAddMenuIds, b.hiddenAddMenuIds) &&
		a.quickActions.length === b.quickActions.length &&
		a.quickActions.every((item, index) => {
			const other = b.quickActions[index];
			return other !== undefined && sameQuickAction(item, other);
		})
	);
}

function moveIndex<T>(
	items: readonly T[],
	fromIndex: number,
	toIndex: number,
): T[] {
	if (
		fromIndex < 0 ||
		toIndex < 0 ||
		fromIndex >= items.length ||
		toIndex >= items.length ||
		fromIndex === toIndex
	) {
		return [...items];
	}
	const next = [...items];
	const [moved] = next.splice(fromIndex, 1);
	if (moved !== undefined) {
		next.splice(toIndex, 0, moved);
	}
	return next;
}

/** True when a custom quick action is opted into appearing in the "+" menu. */
export function isQuickActionInAddMenu(
	action: ComposerQuickAction,
): action is ComposerCustomQuickAction {
	return action.kind !== "builtin" && action.showInAddMenu === true;
}

/** Ordered built-in "+" menu items with hidden items filtered out. */
export function getVisibleAddMenuBuiltins(
	prefs: Pick<ComposerQuickActionsPrefs, "addMenuOrder" | "hiddenAddMenuIds">,
): ComposerAddBuiltinId[] {
	const hidden = new Set(prefs.hiddenAddMenuIds);
	return prefs.addMenuOrder.filter((id) => !hidden.has(id));
}

/** Custom quick actions enabled to also appear inside the "+" menu. */
export function getAddMenuQuickActions(
	prefs: Pick<ComposerQuickActionsPrefs, "quickActions">,
): ComposerCustomQuickAction[] {
	return prefs.quickActions.filter(isQuickActionInAddMenu);
}

/** True when the given built-in "+" item is currently pinned in `quickActions`. */
export function hasPinnedBuiltin(
	quickActions: readonly ComposerQuickAction[],
	builtinId: ComposerAddBuiltinId,
): boolean {
	return quickActions.some(
		(action) => action.kind === "builtin" && action.builtinId === builtinId,
	);
}

function extractPrefs(
	state: ComposerQuickActionsPrefs,
): ComposerQuickActionsPrefs {
	return {
		addMenuOrder: state.addMenuOrder,
		hiddenAddMenuIds: state.hiddenAddMenuIds,
		quickActions: state.quickActions,
		quickBarVisible: state.quickBarVisible,
	};
}

let syncChannel: BroadcastChannel | null = null;

function broadcastSync(): void {
	if (!syncChannel) return;
	try {
		syncChannel.postMessage({ type: "sync" });
	} catch {
		// Ignore closed or unavailable channel.
	}
}

const initialPrefs = readComposerQuickActionsPrefs();

export const composerQuickActionsStore = createStore<ComposerQuickActionsState>(
	(set, get) => {
		const commit = (next: ComposerQuickActionsPrefs): void => {
			const current = extractPrefs(get());
			const normalized = normalizeComposerQuickActionsPrefs(next);
			if (samePrefs(current, normalized)) return;
			writeComposerQuickActionsPrefs(normalized);
			set(normalized);
			broadcastSync();
		};

		return {
			...initialPrefs,

			setAddMenuItemVisible: (id, visible) => {
				if (!isComposerAddBuiltinId(id)) return;
				const current = extractPrefs(get());
				const isHidden = current.hiddenAddMenuIds.includes(id);
				if (visible && !isHidden) return;
				if (!visible && isHidden) return;
				const hiddenAddMenuIds = visible
					? current.hiddenAddMenuIds.filter((entry) => entry !== id)
					: [...current.hiddenAddMenuIds, id];
				commit({ ...current, hiddenAddMenuIds });
			},

			reorderAddMenuItems: (fromId, toId) => {
				if (fromId === toId) return;
				const current = extractPrefs(get());
				const fromIndex = current.addMenuOrder.indexOf(fromId);
				const toIndex = current.addMenuOrder.indexOf(toId);
				if (fromIndex === -1 || toIndex === -1) return;
				commit({
					...current,
					addMenuOrder: moveIndex(current.addMenuOrder, fromIndex, toIndex),
				});
			},

			moveAddMenuItem: (id, direction) => {
				const current = extractPrefs(get());
				const index = current.addMenuOrder.indexOf(id);
				const targetIndex = index + direction;
				if (
					index === -1 ||
					targetIndex < 0 ||
					targetIndex >= current.addMenuOrder.length
				) {
					return;
				}
				commit({
					...current,
					addMenuOrder: moveIndex(current.addMenuOrder, index, targetIndex),
				});
			},

			addQuickAction: (input) => {
				const current = extractPrefs(get());
				if (input.kind === "builtin") {
					const existing = current.quickActions.find(
						(action) =>
							action.kind === "builtin" && action.builtinId === input.builtinId,
					);
					if (existing) return existing;
				}
				const fallbackId =
					input.kind === "builtin"
						? builtinQuickActionId(input.builtinId)
						: createQuickActionId();
				const sanitized = sanitizeQuickAction(input, fallbackId);
				if (!sanitized) return null;
				if (current.quickActions.some((action) => action.id === sanitized.id)) {
					return null;
				}
				commit({
					...current,
					quickActions: [...current.quickActions, sanitized],
				});
				return sanitized;
			},

			updateQuickAction: (id, patch) => {
				const current = extractPrefs(get());
				const index = current.quickActions.findIndex(
					(action) => action.id === id,
				);
				if (index === -1) return null;
				const existing = current.quickActions[index];
				if (!existing) return null;

				const targetKind = patch.kind ?? existing.kind;
				const candidate =
					targetKind === existing.kind
						? { ...existing, ...patch, id: existing.id }
						: {
								...patch,
								id: existing.id,
								kind: targetKind,
								label: patch.label ?? existing.label,
								...("showInAddMenu" in patch
									? { showInAddMenu: patch.showInAddMenu }
									: existing.kind !== "builtin"
										? { showInAddMenu: existing.showInAddMenu }
										: {}),
							};

				const sanitized = sanitizeQuickAction(candidate, existing.id);
				if (!sanitized) return null;
				if (
					sanitized.kind === "builtin" &&
					current.quickActions.some(
						(action, i) =>
							i !== index &&
							action.kind === "builtin" &&
							action.builtinId === sanitized.builtinId,
					)
				) {
					return null;
				}

				const quickActions = [...current.quickActions];
				quickActions[index] = sanitized;
				commit({ ...current, quickActions });
				return sanitized;
			},

			removeQuickAction: (id) => {
				const current = extractPrefs(get());
				const quickActions = current.quickActions.filter(
					(action) => action.id !== id,
				);
				if (quickActions.length === current.quickActions.length) return false;
				commit({ ...current, quickActions });
				return true;
			},

			reorderQuickActions: (fromId, toId, position = "before") => {
				if (fromId === toId) return;
				const current = extractPrefs(get());
				const fromIndex = current.quickActions.findIndex(
					(action) => action.id === fromId,
				);
				if (
					fromIndex === -1 ||
					!current.quickActions.some((action) => action.id === toId)
				) {
					return;
				}
				const next = [...current.quickActions];
				const [moved] = next.splice(fromIndex, 1);
				if (moved === undefined) return;
				const targetIndex = next.findIndex((action) => action.id === toId);
				next.splice(
					position === "after" ? targetIndex + 1 : targetIndex,
					0,
					moved,
				);
				commit({ ...current, quickActions: next });
			},

			moveQuickAction: (id, direction) => {
				const current = extractPrefs(get());
				const index = current.quickActions.findIndex(
					(action) => action.id === id,
				);
				const targetIndex = index + direction;
				if (
					index === -1 ||
					targetIndex < 0 ||
					targetIndex >= current.quickActions.length
				) {
					return;
				}
				commit({
					...current,
					quickActions: moveIndex(current.quickActions, index, targetIndex),
				});
			},

			togglePinBuiltin: (builtinId) => {
				if (!isComposerAddBuiltinId(builtinId)) return false;
				const current = extractPrefs(get());
				const existing = current.quickActions.find(
					(action) =>
						action.kind === "builtin" && action.builtinId === builtinId,
				);
				if (existing) {
					commit({
						...current,
						quickActions: current.quickActions.filter(
							(action) => action.id !== existing.id,
						),
					});
					return false;
				}
				const pinned: ComposerQuickActionBuiltin = {
					id: builtinQuickActionId(builtinId),
					kind: "builtin",
					builtinId,
				};
				commit({
					...current,
					quickActions: [...current.quickActions, pinned],
				});
				return true;
			},

			setQuickBarVisible: (visible) => {
				const current = extractPrefs(get());
				const nextVisible = Boolean(visible);
				if (current.quickBarVisible === nextVisible) return;
				commit({ ...current, quickBarVisible: nextVisible });
			},

			resetDefaults: () => {
				const defaults = createDefaultComposerQuickActionsPrefs();
				writeComposerQuickActionsPrefs(defaults);
				set(defaults);
				broadcastSync();
			},
		};
	},
);

export function reloadComposerQuickActions(
	storage?: StorageLike | null,
): ComposerQuickActionsPrefs {
	const next = readComposerQuickActionsPrefs(storage);
	const current = extractPrefs(composerQuickActionsStore.getState());
	if (!samePrefs(current, next)) {
		composerQuickActionsStore.setState(next);
	}
	return next;
}

const identitySelector = <T>(state: T): T => state;

export function useComposerQuickActions(): ComposerQuickActionsState;
export function useComposerQuickActions<T>(
	selector: (state: ComposerQuickActionsState) => T,
): T;
export function useComposerQuickActions<T = ComposerQuickActionsState>(
	selector?: (state: ComposerQuickActionsState) => T,
): T {
	return useStore(
		composerQuickActionsStore,
		selector ?? (identitySelector as (state: ComposerQuickActionsState) => T),
	);
}

if (
	typeof window !== "undefined" &&
	typeof window.addEventListener === "function"
) {
	const onStorage = (event: StorageEvent) => {
		if (
			event.key === COMPOSER_QUICK_ACTIONS_STORAGE_KEY ||
			event.key === null
		) {
			reloadComposerQuickActions();
		}
	};
	window.addEventListener("storage", onStorage);

	if (typeof BroadcastChannel === "function") {
		try {
			syncChannel = new BroadcastChannel(BROADCAST_CHANNEL_NAME);
			syncChannel.addEventListener("message", () => {
				reloadComposerQuickActions();
			});
		} catch {
			syncChannel = null;
		}
	}

	import.meta.hot?.dispose(() => {
		window.removeEventListener("storage", onStorage);
		syncChannel?.close();
		syncChannel = null;
	});
}
