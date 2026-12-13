import { create } from "zustand";
import { readJsonStorage, writeJsonStorage } from "@/lib/core/storage";

const STORAGE_KEY = "plaza:ccf-starred:v1";
const CARD_VISIBLE_KEY = "plaza:ccf-starred-card-visible:v1";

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

type CcfStarredState = {
	starredKeys: string[];
	toggleStar: (key: string) => boolean;
	starredViewRequest: number;
	showStarredConferences: () => void;
	cardVisible: boolean;
	setCardVisible: (visible: boolean) => boolean;
};

export const useCcfStarredStore = create<CcfStarredState>((set) => ({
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
		useCcfStarredStore.setState({
			starredKeys: readStarredKeys(),
		});
	}

	if (event.key === CARD_VISIBLE_KEY || event.key === null) {
		useCcfStarredStore.setState({
			cardVisible: readCardVisible(),
		});
	}
}

if (typeof window !== "undefined") {
	window.addEventListener("storage", handleStorageChange);

	import.meta.hot?.dispose(() => {
		window.removeEventListener("storage", handleStorageChange);
	});
}
