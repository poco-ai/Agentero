import { createStore } from "zustand/vanilla";
import { readJsonStorage, writeJsonStorage } from "@/lib/platform/storage";
import { STORAGE_KEYS } from "@/lib/platform/storage-registry";

const STORAGE_KEY = STORAGE_KEYS.plazaStarred;
const CARD_VISIBLE_KEY = STORAGE_KEYS.plazaStarredCardVisible;

function readStarredKeys(): string[] {
	const saved = readJsonStorage<unknown>(STORAGE_KEY, []);

	if (!Array.isArray(saved)) return [];

	return [
		...new Set(
			saved.filter(
				(value): value is string =>
					typeof value === "string" && value.length > 0,
			),
		),
	];
}

function readCardVisible(): boolean {
	const saved = readJsonStorage<unknown>(CARD_VISIBLE_KEY, true);
	return typeof saved === "boolean" ? saved : true;
}

export type CcfStarredState = {
	starredKeys: string[];
	toggleStar: (key: string) => boolean;
	starredViewRequest: number;
	showStarredConferences: () => void;
	cardVisible: boolean;
	setCardVisible: (visible: boolean) => boolean;
};

export const ccfStarredStore = createStore<CcfStarredState>((set) => ({
	starredKeys: readStarredKeys(),
	starredViewRequest: 0,
	cardVisible: readCardVisible(),

	showStarredConferences: () => {
		set((state) => ({
			starredViewRequest: state.starredViewRequest + 1,
		}));
	},

	setCardVisible: (visible) => {
		if (!writeJsonStorage(CARD_VISIBLE_KEY, visible)) return false;

		set({ cardVisible: visible });
		return true;
	},

	toggleStar: (key) => {
		const previous = readStarredKeys();
		const next = previous.includes(key)
			? previous.filter((savedKey) => savedKey !== key)
			: [...previous, key];

		if (!writeJsonStorage(STORAGE_KEY, next)) return false;

		set({ starredKeys: next });
		return true;
	},
}));

function handleStorageChange(event: StorageEvent) {
	if (event.key === STORAGE_KEY || event.key === null) {
		ccfStarredStore.setState({
			starredKeys: readStarredKeys(),
		});
	}

	if (event.key === CARD_VISIBLE_KEY || event.key === null) {
		ccfStarredStore.setState({
			cardVisible: readCardVisible(),
		});
	}
}

/** Subscribe to cross-window `storage` updates for starred CCF entries. */
export function startCcfStarredSync(): () => void {
	if (
		typeof window === "undefined" ||
		typeof window.addEventListener !== "function"
	) {
		return () => undefined;
	}
	window.addEventListener("storage", handleStorageChange);
	return () => window.removeEventListener("storage", handleStorageChange);
}
