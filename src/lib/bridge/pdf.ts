import { bridgeRpc } from "@/lib/bridge/client";
import {
	type BridgeFileVersion,
	cachePrefix,
	deleteCachedBridgeFile,
	getCachedBridgeFile,
	putCachedBridgeFile,
} from "@/lib/bridge/file-cache";

export const BRIDGE_READ_CHUNK_BYTES = 256 * 1024;

export type PdfTransferProgress = { loaded: number; total: number };

type BridgePdfLoadOptions = {
	signal?: AbortSignal;
	onProgress?: (progress: PdfTransferProgress) => void;
};

type BridgeReadBytesResult = {
	file: BridgeFileVersion;
	offset: number;
	bytesB64: string;
};

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
	const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
	const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
	const binary = atob(padded);
	return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

/** Resolve a version and its existing cache entry without starting a transfer. */
export async function prepareBridgePaperPdf(
	paperPath: string,
	signal?: AbortSignal,
	scope?: string,
) {
	signal?.throwIfAborted();
	const file = await bridgeRpc<BridgeFileVersion>("bridge_paper_pdf_info", {
		paperPath,
	});
	signal?.throwIfAborted();
	const key = scope ? { ...file, path: cachePrefix(scope) + file.path } : file;
	const cached = await getCachedBridgeFile(key);
	signal?.throwIfAborted();
	return {
		file,
		cached,
		download: (onProgress?: BridgePdfLoadOptions["onProgress"]) =>
			downloadBridgePaperPdf(file, { signal, onProgress }),
		cache: (blob: Blob) => putCachedBridgeFile(key, blob),
		discard: () => deleteCachedBridgeFile(key),
	};
}

async function downloadBridgePaperPdf(
	file: BridgeFileVersion,
	{ signal, onProgress }: BridgePdfLoadOptions,
): Promise<Blob> {
	signal?.throwIfAborted();
	if (file.size <= 0) throw new Error("The desktop PDF is empty");

	const chunks: Uint8Array<ArrayBuffer>[] = [];
	let offset = 0;
	onProgress?.({ loaded: 0, total: file.size });
	while (offset < file.size) {
		signal?.throwIfAborted();
		const result = await bridgeRpc<BridgeReadBytesResult>("bridge_read_bytes", {
			path: file.path,
			offset,
			len: BRIDGE_READ_CHUNK_BYTES,
		});
		// An in-flight RPC cannot be withdrawn; stop before reporting or requesting another chunk.
		signal?.throwIfAborted();
		if (
			result.offset !== offset ||
			result.file.size !== file.size ||
			result.file.modifiedAt !== file.modifiedAt ||
			result.file.sha256 !== file.sha256
		) {
			throw new Error("The desktop PDF changed while it was being downloaded");
		}
		const chunk = decodeBase64Url(result.bytesB64);
		if (chunk.byteLength === 0 || offset + chunk.byteLength > file.size) {
			throw new Error("The desktop PDF did not match the advertised size");
		}
		chunks.push(chunk);
		offset += chunk.byteLength;
		onProgress?.({ loaded: offset, total: file.size });
	}
	signal?.throwIfAborted();
	return new Blob(chunks, { type: "application/pdf" });
}

/** Fetch a paper PDF over the paired Bridge, preferring the app-sandbox cache. */
export async function loadBridgePaperPdf(
	paperPath: string,
	{ signal, onProgress }: BridgePdfLoadOptions = {},
): Promise<Blob> {
	const pdf = await prepareBridgePaperPdf(paperPath, signal);
	if (pdf.cached) return pdf.cached;
	const blob = await pdf.download(onProgress);
	signal?.throwIfAborted();
	void pdf.cache(blob);
	return blob;
}

export const bridgePdfTest = { decodeBase64Url };
