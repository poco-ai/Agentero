import { readJsonStorage, writeJsonStorage } from "@/lib/platform/storage";
import { STORAGE_KEYS } from "@/lib/platform/storage-registry";
/** `dual` is derived from the translation tab; only single-pane modes persist. */
export type PdfViewMode = "original" | "translated" | "bilingual" | "dual";

export type StoredMode = Exclude<PdfViewMode, "dual">;

export const KEY = STORAGE_KEYS.pdfViewMode;

export function readMap(): Record<string, StoredMode> {
	const parsed = readJsonStorage<unknown>(KEY, {});
	return parsed && typeof parsed === "object" && !Array.isArray(parsed)
		? (parsed as Record<string, StoredMode>)
		: {};
}

// Upgrade only papers previously opened in the old combined translation view.
export function migrateBilingualViews() {
	const marker = STORAGE_KEYS.pdfBilingualMigration;
	if (readJsonStorage(marker, false)) return true;
	const modes = readMap();
	for (const key of Object.keys(modes))
		if (modes[key] === "translated") modes[key] = "bilingual";
	return writeJsonStorage(KEY, modes) && writeJsonStorage(marker, true);
}
