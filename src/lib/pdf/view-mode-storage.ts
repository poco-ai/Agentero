import { readJsonStorage, writeJsonStorage } from "@/lib/platform/storage";
/** `dual` is derived from the translation tab; only single-pane modes persist. */
export type PdfViewMode = "original" | "translated" | "bilingual" | "dual";

export type StoredMode = Exclude<PdfViewMode, "dual">;

export const KEY = "agentero-pdf-view-mode";

export function readMap(): Record<string, StoredMode> {
	const parsed = readJsonStorage<unknown>(KEY, {});
	return parsed && typeof parsed === "object" && !Array.isArray(parsed)
		? (parsed as Record<string, StoredMode>)
		: {};
}

// Upgrade only papers previously opened in the old combined translation view.
export function migrateBilingualViews() {
	const marker = `${KEY}-bilingual-v1`;
	if (readJsonStorage(marker, false)) return true;
	const modes = readMap();
	for (const key of Object.keys(modes))
		if (modes[key] === "translated") modes[key] = "bilingual";
	return writeJsonStorage(KEY, modes) && writeJsonStorage(marker, true);
}
