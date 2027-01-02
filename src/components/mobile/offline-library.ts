import { deleteScopedFiles } from "@/lib/bridge/file-cache";
import type { PaperMetadata } from "@/lib/paper/types";
import {
	readJsonStorage,
	removeStorageKey,
	writeJsonStorage,
} from "@/lib/platform/storage";
import { STORAGE_KEYS } from "@/lib/platform/storage-registry";

export type LibrarySnapshot = { papers: PaperMetadata[]; updated: number };
export type PinnedPaper = {
	paper: PaperMetadata;
	size: number;
	pinnedAt: number;
	sha256?: string;
	pdfPath?: string;
	source: "bridge" | "remote";
};
const recentKey = (scope: string) =>
	`${STORAGE_KEYS.mobileRecentPrefix}${scope}`;
const dbName = (scope: string) => `agentero-shelf-v1:${scope}`;

export function getRecent(scope: string) {
	const ids = readJsonStorage<string[]>(recentKey(scope), []);
	return Array.isArray(ids) ? ids : [];
}
export function markRecent(scope: string, id: string) {
	if (scope)
		writeJsonStorage(
			recentKey(scope),
			[id, ...getRecent(scope).filter((i) => i !== id)].slice(0, 50),
		);
}

// Separate object stores keep library queries independent of PDF size. Pins
// are explicit downloads and must never be evicted by the opportunistic LRU.
function open(scope: string): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		if (!scope) throw new Error("Missing library scope");
		const request = indexedDB.open(dbName(scope), 1);
		request.onupgradeneeded = () => {
			for (const name of ["catalog", "pins", "pdf"])
				request.result.createObjectStore(name);
		};
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}
async function transact<T>(
	scope: string,
	stores: string[],
	mode: IDBTransactionMode,
	work: (tx: IDBTransaction) => () => T,
): Promise<T> {
	const db = await open(scope);
	try {
		return await new Promise<T>((resolve, reject) => {
			const tx = db.transaction(stores, mode);
			tx.onabort = () => reject(tx.error ?? new Error("Storage unavailable"));
			try {
				const result = work(tx);
				tx.oncomplete = () => resolve(result());
			} catch (error) {
				tx.abort();
				reject(error);
			}
		});
	} finally {
		db.close();
	}
}
export function loadShelf(scope: string) {
	return transact(scope, ["catalog", "pins"], "readonly", (tx) => {
		const snapshot = tx.objectStore("catalog").get("latest");
		const pins = tx.objectStore("pins").getAll();
		return () => ({
			snapshot: snapshot.result as LibrarySnapshot | undefined,
			pins: pins.result as PinnedPaper[],
		});
	});
}
export function saveSnapshot(scope: string, snapshot: LibrarySnapshot) {
	return transact(scope, ["catalog"], "readwrite", (tx) => {
		// Avoid caching full text / custom properties for an entire vault.
		const papers = snapshot.papers.map(
			({
				id,
				path,
				type,
				title,
				authors,
				tags,
				status,
				is_read,
				added_at,
				updated_at,
				doi,
				arxiv_id,
				year,
				publication,
				pdf_url,
				html_url,
				source_url,
			}) => ({
				id,
				path,
				type,
				title,
				authors,
				tags,
				status,
				is_read,
				added_at,
				updated_at,
				doi,
				arxiv_id,
				year,
				publication,
				pdf_url,
				html_url,
				source_url,
			}),
		);
		tx.objectStore("catalog").put({ ...snapshot, papers }, "latest");
		return () => undefined;
	});
}
export function readPin(scope: string, id: string) {
	return transact(scope, ["pins", "pdf"], "readonly", (tx) => {
		const pin = tx.objectStore("pins").get(id);
		const blob = tx.objectStore("pdf").get(id);
		return () =>
			pin.result && blob.result
				? {
						pin: pin.result as PinnedPaper,
						blob:
							blob.result instanceof Blob
								? blob.result
								: new Blob([blob.result], { type: "application/pdf" }),
					}
				: null;
	});
}
export function savePin(
	scope: string,
	pin: PinnedPaper,
	bytes: ArrayBuffer,
	signal: AbortSignal,
) {
	return transact(scope, ["pins", "pdf"], "readwrite", (tx) => {
		signal.throwIfAborted();
		tx.objectStore("pins").put(pin, pin.paper.id);
		tx.objectStore("pdf").put(bytes, pin.paper.id);
		return () => undefined;
	});
}
export function removePin(scope: string, id: string) {
	return transact(scope, ["pins", "pdf"], "readwrite", (tx) => {
		for (const name of ["pins", "pdf"]) tx.objectStore(name).delete(id);
		return () => undefined;
	});
}
export async function clearOfflineLibrary(
	scope: string,
	preserveDrafts = false,
) {
	if (!scope) return;
	removeStorageKey(recentKey(scope));
	removeStorageKey(`${STORAGE_KEYS.mobileShelfPrefix}${scope}`);
	if (!preserveDrafts) {
		removeStorageKey(`${STORAGE_KEYS.mobileInboxDraftsPrefix}${scope}`);
	}
	if (typeof indexedDB === "undefined") return;
	await Promise.all([
		deleteScopedFiles(scope),
		new Promise<void>((resolve, reject) => {
			const request = indexedDB.deleteDatabase(dbName(scope));
			request.onsuccess = () => resolve();
			request.onerror = () => reject(request.error);
		}),
	]);
}
