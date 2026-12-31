import { vaultPathKey } from "@/lib/core/path";
import { STORAGE_KEYS } from "@/lib/platform/storage-registry";

function key(vaultPath: string) {
	return STORAGE_KEYS.openReviewOnImportPrefix + vaultPathKey(vaultPath);
}

// Remember when the user opted in. A delayed catalog refresh must not
// upload the titles of papers imported before that decision.
export function reviewOnImportSince(vaultPath: string) {
	try {
		const value = Number(localStorage.getItem(key(vaultPath)));
		return Number.isFinite(value) && value > 0 ? value : null;
	} catch {
		return null;
	}
}

export function setReviewOnImport(vaultPath: string, enabled: boolean) {
	if (enabled) localStorage.setItem(key(vaultPath), String(Date.now()));
	else localStorage.removeItem(key(vaultPath));
}
