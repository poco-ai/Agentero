import { createStore, useStore } from "zustand";
import { readJsonStorage, writeJsonStorage } from "@/lib/platform/storage";
import { STORAGE_KEYS } from "@/lib/platform/storage-registry";
import { isWorkStatusSectionId, type WorkStatusSectionId } from "./sections";

/**
 * Which work-status sections the user hid or collapsed. Kept per device (Web
 * Storage) like the rest of the Agent surface preferences, and shared by every
 * session so toggling a block once sticks everywhere.
 */

const STORAGE_KEY = STORAGE_KEYS.agentWorkStatusPrefs;

/**
 * Subagents and MCP are common enough to matter but empty in most turns, so
 * they start hidden; the section menu turns them on.
 */
const DEFAULT_HIDDEN: readonly WorkStatusSectionId[] = ["subagents", "mcp"];

type PersistedPrefs = {
	hidden: WorkStatusSectionId[];
	collapsed?: WorkStatusSectionId[];
	cardHidden?: boolean;
};

type StoredPrefs = {
	hidden: WorkStatusSectionId[];
	collapsed: WorkStatusSectionId[];
	cardHidden: boolean;
};

function loadPrefs(): StoredPrefs {
	const stored = readJsonStorage<PersistedPrefs | null>(STORAGE_KEY, null);
	return {
		hidden:
			stored && Array.isArray(stored.hidden)
				? stored.hidden.filter(isWorkStatusSectionId)
				: [...DEFAULT_HIDDEN],
		collapsed: Array.isArray(stored?.collapsed)
			? stored.collapsed.filter(isWorkStatusSectionId)
			: [],
		cardHidden: stored?.cardHidden === true,
	};
}

function persist(prefs: PersistedPrefs): void {
	writeJsonStorage(STORAGE_KEY, prefs);
}

const initial = loadPrefs();

type WorkStatusPrefsState = {
	hidden: WorkStatusSectionId[];
	collapsed: WorkStatusSectionId[];
	cardHidden: boolean;
	toggleSection: (id: WorkStatusSectionId) => void;
	showAllSections: () => void;
	toggleCollapsed: (id: WorkStatusSectionId) => void;
	hideCard: () => void;
	showCard: () => void;
};

export const workStatusPrefsStore = createStore<WorkStatusPrefsState>(
	(set) => ({
		hidden: initial.hidden,
		collapsed: initial.collapsed,
		cardHidden: initial.cardHidden,
		toggleSection: (id) =>
			set((state) => {
				const hidden = state.hidden.includes(id)
					? state.hidden.filter((item) => item !== id)
					: [...state.hidden, id];
				persist({
					hidden,
					collapsed: state.collapsed,
					cardHidden: state.cardHidden,
				});
				return { hidden };
			}),
		showAllSections: () =>
			set((state) => {
				persist({
					hidden: [],
					collapsed: state.collapsed,
					cardHidden: state.cardHidden,
				});
				return { hidden: [] };
			}),
		toggleCollapsed: (id) =>
			set((state) => {
				const collapsed = state.collapsed.includes(id)
					? state.collapsed.filter((item) => item !== id)
					: [...state.collapsed, id];
				persist({
					hidden: state.hidden,
					collapsed,
					cardHidden: state.cardHidden,
				});
				return { collapsed };
			}),
		hideCard: () =>
			set((state) => {
				persist({
					hidden: state.hidden,
					collapsed: state.collapsed,
					cardHidden: true,
				});
				return { cardHidden: true };
			}),
		showCard: () =>
			set((state) => {
				persist({
					hidden: state.hidden,
					collapsed: state.collapsed,
					cardHidden: false,
				});
				return { cardHidden: false };
			}),
	}),
);

export function useHiddenWorkStatusSections(): WorkStatusSectionId[] {
	return useStore(workStatusPrefsStore, (state) => state.hidden);
}

export function useCollapsedWorkStatusSections(): WorkStatusSectionId[] {
	return useStore(workStatusPrefsStore, (state) => state.collapsed);
}

export function useWorkStatusCardHidden(): boolean {
	return useStore(workStatusPrefsStore, (state) => state.cardHidden);
}
