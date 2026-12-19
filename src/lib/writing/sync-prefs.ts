/**
 * When the writing folder is pushed. The address itself lives with the
 * GitHub link. Nothing here runs until that link exists.
 */

import {
	readJsonStorage,
	type StorageLike,
	writeJsonStorage,
} from "@/lib/platform/storage";
import { STORAGE_KEYS } from "@/lib/platform/storage-registry";
import {
	DEFAULT_WRITING_SYNC_PREFS,
	WRITING_SYNC_INTERVALS,
	type WritingGitHubSyncConfig,
} from "@/lib/vault/writing-sync-config";

export {
	WRITING_SYNC_INTERVALS,
	type WritingSyncMode,
} from "@/lib/vault/writing-sync-config";

export const WRITING_SYNC_MODE_KEY = STORAGE_KEYS.writingSyncMode;

export type WritingSyncPrefs = Pick<
	WritingGitHubSyncConfig,
	"mode" | "intervalMinutes"
>;

const DEFAULT_PREFS: WritingSyncPrefs = DEFAULT_WRITING_SYNC_PREFS;

export function writingSyncPrefsFromConfig(
	config: WritingGitHubSyncConfig | null | undefined,
): WritingSyncPrefs {
	return {
		mode: config?.mode ?? DEFAULT_PREFS.mode,
		intervalMinutes: config?.intervalMinutes ?? DEFAULT_PREFS.intervalMinutes,
	};
}

type Stored = Record<string, WritingSyncPrefs>;

function clean(value: unknown): WritingSyncPrefs {
	if (!value || typeof value !== "object") return DEFAULT_PREFS;
	const record = value as Partial<WritingSyncPrefs>;
	const mode =
		record.mode === "manual" ||
		record.mode === "onCompile" ||
		record.mode === "interval"
			? record.mode
			: DEFAULT_PREFS.mode;
	const minutes = WRITING_SYNC_INTERVALS.find(
		(item) => item === record.intervalMinutes,
	);
	return {
		mode,
		intervalMinutes: minutes ?? DEFAULT_PREFS.intervalMinutes,
	};
}

export function readWritingSyncPrefs(
	vaultPath: string,
	storage?: StorageLike | null,
): WritingSyncPrefs {
	const map = readJsonStorage<Stored>(WRITING_SYNC_MODE_KEY, {}, storage);
	return clean(map?.[vaultPath]);
}

export function writeWritingSyncPrefs(
	vaultPath: string,
	prefs: WritingSyncPrefs,
	storage?: StorageLike | null,
): void {
	const map = readJsonStorage<Stored>(WRITING_SYNC_MODE_KEY, {}, storage);
	writeJsonStorage(
		WRITING_SYNC_MODE_KEY,
		{ ...map, [vaultPath]: clean(prefs) },
		storage,
	);
}
