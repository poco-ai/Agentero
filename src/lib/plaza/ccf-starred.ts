import { create } from "zustand";
import { readJsonStorage, writeJsonStorage } from "@/lib/core/storage";

const STORAGE_KEY = "plaza:ccf-starred:v1";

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

type CcfStarredState = {
	starredKeys: string[];
	toggleStar: (key: string) => boolean;
};

export const useCcfStarredStore = create<CcfStarredState>((set) => ({
	starredKeys: readStarredKeys(),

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
}

if (typeof window !== "undefined") {
	window.addEventListener("storage", handleStorageChange);

	import.meta.hot?.dispose(() => {
		window.removeEventListener("storage", handleStorageChange);
	});
}
