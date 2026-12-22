/**
 * Remembered paper-export preferences: the export panel's last format /
 * citation style and the single-paper quick-copy format. Best-effort
 * localStorage, same pattern as the Zotero dialog options
 * (`motif.zotero.opts`).
 */

import {
	readJsonStorage,
	type StorageLike,
	writeJsonStorage,
} from "@/lib/platform/storage";
import { STORAGE_KEYS } from "@/lib/platform/storage-registry";

const STORAGE_KEY = STORAGE_KEYS.paperExportPreferences;

/** Panel output formats (local, offline). */
export type PaperExportFormat = "bibtex" | "text";
/** Text citation styles. */
export type PaperCitationStyle = "apa" | "gbt7714" | "mla";
/** Single-paper quick-copy formats: any style plus raw BibTeX. */
export type PaperQuickCopyFormat = "bibtex" | PaperCitationStyle;

export type PaperExportPrefs = {
	panelFormat: PaperExportFormat;
	panelStyle: PaperCitationStyle;
	quickCopy: PaperQuickCopyFormat;
};

export const DEFAULT_PAPER_EXPORT_PREFS: PaperExportPrefs = {
	panelFormat: "bibtex",
	panelStyle: "apa",
	quickCopy: "bibtex",
};

const PANEL_FORMATS: readonly PaperExportFormat[] = ["bibtex", "text"];
const STYLES: readonly PaperCitationStyle[] = ["apa", "gbt7714", "mla"];
const QUICK_COPY: readonly PaperQuickCopyFormat[] = [
	"bibtex",
	"apa",
	"gbt7714",
	"mla",
];

function oneOf<T extends string>(
	value: unknown,
	allowed: readonly T[],
	fallback: T,
): T {
	return typeof value === "string" && allowed.includes(value as T)
		? (value as T)
		: fallback;
}

/** Read + validate; anything unknown falls back to the defaults. */
export function loadPaperExportPrefs(
	storage: StorageLike | null | undefined = undefined,
): PaperExportPrefs {
	const raw = readJsonStorage<Record<string, unknown>>(
		STORAGE_KEY,
		{},
		storage,
	);
	return {
		panelFormat: oneOf(raw.panelFormat, PANEL_FORMATS, "bibtex"),
		panelStyle: oneOf(raw.panelStyle, STYLES, "apa"),
		quickCopy: oneOf(raw.quickCopy, QUICK_COPY, "bibtex"),
	};
}

/** Persist a partial update; returns the merged prefs. */
export function savePaperExportPrefs(
	patch: Partial<PaperExportPrefs>,
	storage: StorageLike | null | undefined = undefined,
): PaperExportPrefs {
	const next = { ...loadPaperExportPrefs(storage), ...patch };
	writeJsonStorage(STORAGE_KEY, next, storage);
	return next;
}

/** Quick-copy formats in display order: the last-used one first. */
export function quickCopyOrder(
	prefs: PaperExportPrefs,
): PaperQuickCopyFormat[] {
	return [prefs.quickCopy, ...QUICK_COPY.filter((f) => f !== prefs.quickCopy)];
}
