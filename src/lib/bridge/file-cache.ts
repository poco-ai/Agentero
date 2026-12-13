export function cachePrefix(scope: string) {
	return scope ? `${JSON.stringify(scope)}:` : "";
}

export async function deleteScopedFiles(scope: string) {
	if (!scope) return;
	const db = await openDatabase();
	if (!db) return;
	try {
		const tx = db.transaction(STORE_NAME, "readwrite");
		for (const type of ["bridge-file:", "remote-pdf:"]) {
			const prefix = type + cachePrefix(scope);
			tx.objectStore(STORE_NAME).delete(
				IDBKeyRange.bound(prefix, `${prefix}\uffff`),
			);
		}
		await transactionDone(tx);
	} finally {
		db.close();
	}
}

const DB_NAME = "agentero-bridge-files";
const STORE_NAME = "files";
const MAX_CACHE_BYTES = 512 * 1024 * 1024;

export type BridgeFileVersion = {
	path: string;
	size: number;
	modifiedAt: number;
	sha256: string;
};

type CachedFile = {
	key: string;
	size: number;
	blob: Blob | ArrayBuffer;
	accessedAt: number;
	modifiedAt?: number;
	sha256?: string;
};

function openDatabase(): Promise<IDBDatabase | null> {
	if (typeof indexedDB === "undefined") return Promise.resolve(null);
	return new Promise((resolve) => {
		const request = indexedDB.open(DB_NAME, 1);
		request.onupgradeneeded = () => {
			if (!request.result.objectStoreNames.contains(STORE_NAME)) {
				request.result.createObjectStore(STORE_NAME, { keyPath: "key" });
			}
		};
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => resolve(null);
	});
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
	return new Promise((resolve, reject) => {
		transaction.oncomplete = () => resolve();
		transaction.onabort = () =>
			reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
	});
}

async function getCachedFile(
	key: string,
	matches: (cached: CachedFile) => boolean,
): Promise<Blob | null> {
	let database: IDBDatabase | null = null;
	let blob: Blob | null = null;
	try {
		database = await openDatabase();
		if (!database) return null;
		const transaction = database.transaction(STORE_NAME, "readwrite");
		const store = transaction.objectStore(STORE_NAME);
		const request = store.get(key);
		request.onsuccess = () => {
			const cached = request.result as CachedFile | undefined;
			if (!cached || !matches(cached)) return;
			blob =
				cached.blob instanceof Blob
					? cached.blob
					: new Blob([cached.blob], { type: "application/pdf" });
			if (cached.blob instanceof Blob) return;
			store.put({ ...cached, accessedAt: Date.now() });
		};
		await transactionDone(transaction);
	} catch {
		// The lookup is opportunistic, as is updating its access time.
	} finally {
		database?.close();
	}
	return blob;
}

async function putCachedFile(
	file: Omit<CachedFile, "accessedAt" | "blob"> & { blob: Blob },
): Promise<void> {
	if (file.size > MAX_CACHE_BYTES) return;
	let database: IDBDatabase | null = null;
	try {
		if (typeof indexedDB === "undefined") return;
		const bytes = await file.blob.arrayBuffer();
		database = await openDatabase();
		if (!database) return;
		const transaction = database.transaction(STORE_NAME, "readwrite");
		const store = transaction.objectStore(STORE_NAME);
		// Avoid retaining the entire PDF cache while calculating eviction order.
		const entries: Pick<CachedFile, "key" | "size" | "accessedAt">[] = [];
		const request = store.openCursor();
		request.onsuccess = () => {
			const cursor = request.result;
			if (cursor) {
				const { key, size, accessedAt } = cursor.value as CachedFile;
				if (key !== file.key) entries.push({ key, size, accessedAt });
				cursor.continue();
				return;
			}
			let total = entries.reduce((sum, entry) => sum + entry.size, file.size);
			if (total > MAX_CACHE_BYTES) {
				for (const entry of entries.sort(
					(a, b) => a.accessedAt - b.accessedAt,
				)) {
					if (total <= MAX_CACHE_BYTES) break;
					store.delete(entry.key);
					total -= entry.size;
				}
			}
			store.put({ ...file, blob: bytes, accessedAt: Date.now() });
		};
		await transactionDone(transaction);
	} catch {
		// Unavailable storage or quota limits must not stop PDF reading.
	} finally {
		database?.close();
	}
}

async function deleteCachedFile(
	key: string,
	matches: (cached: CachedFile) => boolean,
): Promise<void> {
	let database: IDBDatabase | null = null;
	try {
		database = await openDatabase();
		if (!database) return;
		const transaction = database.transaction(STORE_NAME, "readwrite");
		const store = transaction.objectStore(STORE_NAME);
		const request = store.get(key);
		request.onsuccess = () => {
			const cached = request.result as CachedFile | undefined;
			if (cached && matches(cached)) store.delete(key);
		};
		await transactionDone(transaction);
	} catch {
		// Cache invalidation is best effort, like reads and writes.
	} finally {
		database?.close();
	}
}

/** Check locally whether Bridge could have a cached PDF before calling the desktop. */
export async function hasCachedBridgePdf(paperPath: string): Promise<boolean> {
	const prefix = `bridge-file:${paperPath.replaceAll("\\", "/").replace(/\/+$/, "")}`;
	let database: IDBDatabase | null = null;
	try {
		database = await openDatabase();
		if (!database) return false;
		const transaction = database.transaction(STORE_NAME, "readonly");
		// Include only keys with the folder prefix followed by '/'. No blobs are read.
		const range = IDBKeyRange.bound(`${prefix}/`, `${prefix}0`, false, true);
		const request = transaction.objectStore(STORE_NAME).getKey(range);
		await transactionDone(transaction);
		return request.result !== undefined;
	} catch {
		return false;
	} finally {
		database?.close();
	}
}

function matchesBridgeVersion(file: BridgeFileVersion, cached: CachedFile) {
	return (
		cached.size === file.size &&
		cached.modifiedAt === file.modifiedAt &&
		cached.sha256 === file.sha256
	);
}

/** Read a versioned Bridge file from the WebView's app-sandbox cache. */
export function getCachedBridgeFile(
	file: BridgeFileVersion,
): Promise<Blob | null> {
	return getCachedFile(`bridge-file:${file.path}`, (cached) =>
		matchesBridgeVersion(file, cached),
	);
}

export function deleteCachedBridgeFile(file: BridgeFileVersion): Promise<void> {
	return deleteCachedFile(`bridge-file:${file.path}`, (cached) =>
		matchesBridgeVersion(file, cached),
	);
}

/** Cache remote and Bridge PDFs under separate keys with a shared 512 MiB LRU. */
export function putCachedBridgeFile(
	file: BridgeFileVersion,
	blob: Blob,
): Promise<void> {
	return putCachedFile({ ...file, key: `bridge-file:${file.path}`, blob });
}

export function getCachedRemotePdf(url: string): Promise<Blob | null> {
	return getCachedFile(`remote-pdf:${url}`, () => true);
}

export function putCachedRemotePdf(url: string, blob: Blob): Promise<void> {
	return putCachedFile({ key: `remote-pdf:${url}`, size: blob.size, blob });
}

export function deleteCachedRemotePdf(url: string): Promise<void> {
	return deleteCachedFile(`remote-pdf:${url}`, () => true);
}
