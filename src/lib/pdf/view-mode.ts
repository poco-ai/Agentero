/**
 * Per-paper PDF reading view, kept in localStorage so reopening a paper returns
 * to the mode the reader last used. The dual-pane mode is not stored: it is
 * derived from whether the paper's translation pane is open in the workspace,
 * so closing that tab always falls back to the original.
 */

import { writeJsonStorage } from "@/lib/platform/storage";
import { KEY, readMap } from "@/lib/settings/pdf-view-mode-storage";
import { normalizePathKey } from "@/lib/vault/path";

export type { PdfViewMode } from "@/lib/settings/pdf-view-mode-storage";

import type { StoredMode } from "@/lib/settings/pdf-view-mode-storage";
/**
 * Last single-pane view for this paper. Loose PDFs without a paper path are
 * not tracked and always open on the original.
 */
export function readPdfViewMode(paperKey: string | null): StoredMode {
	if (!paperKey) return "original";
	const mode = readMap()[normalizePathKey(paperKey)];
	return mode === "translated" || mode === "bilingual" ? mode : "original";
}

export function writePdfViewMode(
	paperKey: string | null,
	mode: StoredMode,
): void {
	if (!paperKey) return;
	const key = normalizePathKey(paperKey);
	// Newest first so the map cannot grow without bound on large vaults.
	const others = Object.entries(readMap()).filter(([entry]) => entry !== key);
	writeJsonStorage(
		KEY,
		Object.fromEntries([[key, mode], ...others.slice(0, 199)]) as Record<
			string,
			StoredMode
		>,
	);
}
