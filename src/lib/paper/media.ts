import { readDir, stat } from "@tauri-apps/plugin-fs";
import { errorText } from "@/lib/core/error";
import { LruCache } from "@/lib/core/lru-cache";
import { basenameOf, joinPath, normalizeLocalPath } from "@/lib/core/path";
import { arxivUrls } from "@/lib/paper/arxiv";
import type { PaperMetadata } from "@/lib/paper/types";
import { logger } from "@/lib/platform/logger";
import { isTauri } from "@/lib/platform/tauri";
import { NotVaultFileError, readVaultBytes } from "@/lib/vault/fs";
import { isPdfPath } from "@/lib/vault/path-kinds";
import {
	parseRemoteJoinedPath,
	remoteList,
} from "@/lib/vault/remote/remote-vault";
import { currentVaultSession } from "@/lib/vault/store";

// Share in-flight work, not completed results. The cooldown is shorter than
// the startup paper-open re-probe and never schedules a retry. An empty
// listing is a normal result: a download may land immediately afterwards.
function createMediaProbe<T>(
	warning: string,
	probe: (path: string) => Promise<T>,
	copy: (value: T) => T,
) {
	const pending = new Map<string, Promise<T | null>>();
	const retryAfter = new LruCache<string, number>(512);
	const keyFor = (path: string) =>
		`${currentVaultSession().generation}:${normalizeLocalPath(path)}`;
	return {
		invalidate(path: string) {
			const key = keyFor(path);
			pending.delete(key);
			retryAfter.delete(key);
		},
		async load(path: string): Promise<T | null> {
			if (!isTauri() || !path?.trim()) return null;
			const { signal } = currentVaultSession();
			const key = keyFor(path);
			if ((retryAfter.get(key) ?? 0) > Date.now()) return null;
			const existing = pending.get(key);
			if (existing) {
				const value = await existing;
				return signal.aborted || value === null ? null : copy(value);
			}
			const request = probe(path).catch((error: unknown) => {
				if (signal.aborted || pending.get(key) !== request) return null;
				retryAfter.set(key, Date.now() + 1000);
				if (!(error instanceof NotVaultFileError)) {
					logger.warn(warning, { path, error: errorText(error) });
				}
				return null;
			});
			pending.set(key, request);
			try {
				const value = await request;
				return signal.aborted ? null : value;
			} finally {
				if (pending.get(key) === request) pending.delete(key);
			}
		},
	};
}

// A viewer can transfer its buffer. Only concurrent followers need a copy.
const mediaBytes = createMediaProbe(
	"pdf: read local bytes failed",
	(path) => readVaultBytes(path),
	(bytes) => bytes.slice(),
);

export function invalidateMediaFailure(path: string): void {
	mediaBytes.invalidate(path);
	paperPdfs.invalidate(path);
}

/**
 * In-process leases for `blob:` viewer URLs.
 *
 * Creating a URL takes one lease. A shallow tab copy (`cloneTabForSplit`)
 * shares that URL and must call {@link retainViewerSource} — it does not
 * call `createObjectURL` again. {@link revokePdfViewerSource} drops one
 * lease; the last holder is the one that revokes the object URL. Remote
 * `https:` sources are not tracked.
 */
const blobViewerLeases = new Map<string, number>();

function leaseViewerSource(source: string): void {
	blobViewerLeases.set(source, (blobViewerLeases.get(source) ?? 0) + 1);
}

export function resolveRemoteUrl(
	ref: string | undefined | null,
): string | null {
	if (!ref?.trim()) return null;
	const value = ref.trim();
	if (/^https?:\/\//i.test(value)) return value;
	return null;
}

/** True when a string can be passed to PDF.js `Document` `file`. */
export function isPdfViewerSource(
	source: string | null | undefined,
): source is string {
	if (!source?.trim()) return false;
	const s = source.trim();
	// blob: (local bytes) or remote https — not asset:// (PDF.js XHR fails on asset protocol)
	if (/^(https?|blob):/i.test(s)) return true;
	return false;
}

const tryReadVaultBytes = mediaBytes.load;

/**
 * Read a local file into a `blob:` URL for in-app viewers (PDF.js, img tags).
 *
 * Prefer this over `convertFileSrc` / `asset://`: PDF.js issues range/XHR
 * requests that often fail on Tauri's asset protocol ("Unexpected server response (0)").
 * The returned `blob:` URL starts with one in-process lease. Release it with
 * {@link revokePdfViewerSource}; the object URL is revoked with the last lease.
 */
export async function localBytesToViewerSource(
	absPath: string,
	mimeType: string,
): Promise<string | null> {
	const bytes = await tryReadVaultBytes(absPath);
	if (!bytes) return null;
	const blob = new Blob([bytes], { type: mimeType });
	const url = URL.createObjectURL(blob);
	leaseViewerSource(url);
	return url;
}

/**
 * Read a local (or remote-cached) file into a standalone `ArrayBuffer`.
 *
 * Preferred over {@link localBytesToViewerSource} for the PDF engine: EmbedPDF
 * can open a document straight from a buffer, avoiding a `fetch(blob:)` step
 * that stalls/fails under some webviews (Windows WebView2; see the engine host
 * note about the wasm worker re-fetching from `blob:`). Returns null on read
 * failure (logged) so callers can fall back to a remote URL.
 */
export async function localFileToArrayBuffer(
	absPath: string,
): Promise<ArrayBuffer | null> {
	const bytes = await tryReadVaultBytes(absPath);
	if (!bytes) return null;
	// Consumers may transfer this buffer to workers, so it must be owned and
	// exactly sized. plugin-fs `readFile` already returns such a view; only
	// slice if a future plugin version ever hands back a sub-view.
	if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
		return bytes.buffer as ArrayBuffer;
	}
	return bytes.slice().buffer as ArrayBuffer;
}

/**
 * Read a local image into a `blob:` URL for the image viewer.
 * MIME is inferred from the file extension.
 */
export async function localImageToViewerSource(
	absPath: string,
	mimeType: string,
): Promise<string | null> {
	return localBytesToViewerSource(absPath, mimeType);
}

/** Take another lease on an existing viewer `blob:` URL (no-op otherwise). */
export function retainViewerSource(source: string | null | undefined): void {
	if (!source?.startsWith("blob:")) return;
	leaseViewerSource(source);
}

/**
 * Drop one lease on a `blob:` URL created by local*ToViewerSource.
 *
 * Untracked blob URLs (not created here) still revoke immediately. Non-blob
 * sources are ignored.
 */
export function revokePdfViewerSource(source: string | null | undefined): void {
	if (!source?.startsWith("blob:")) return;
	const leases = blobViewerLeases.get(source);
	if (leases == null) {
		try {
			URL.revokeObjectURL(source);
		} catch {
			// ignore
		}
		return;
	}
	if (leases > 1) {
		blobViewerLeases.set(source, leases - 1);
		return;
	}
	blobViewerLeases.delete(source);
	try {
		URL.revokeObjectURL(source);
	} catch {
		// ignore
	}
}

/**
 * Layout-analysis PDF: `{paperDir}/{id}.pdf` and nothing else.
 *
 * `id` is the paper folder name. The viewer also accepts legacy root PDF
 * filenames; neither path treats a source illustration as the paper.
 */
export function canonicalPaperPdfPath(paperDir: string): string | null {
	const root = paperDir.trim().replace(/[/\\]+$/, "");
	if (!root) return null;
	const id = basenameOf(root);
	if (!id || id === "." || id === "..") return null;
	return joinPath(root, `${id}.pdf`);
}

/**
 * Resolve {@link canonicalPaperPdfPath} when the file is already on disk.
 * Returns null while the root PDF has not landed — callers should skip,
 * not search `source/assets/`.
 */
export async function findCanonicalPaperPdfPath(
	paperDir: string,
): Promise<string | null> {
	const path = canonicalPaperPdfPath(paperDir);
	if (!path || !isTauri()) return null;
	if (!parseRemoteJoinedPath(path)) {
		const info = await stat(normalizeLocalPath(path)).catch(() => null);
		if (info?.isFile) return path;
	}
	return findLocalPdfPath(paperDir);
}

/**
 * Primary PDF: canonical `{id}.pdf`, then legacy root-level filenames.
 * Source illustrations and attachments never stand in for the main document.
 */
export async function findLocalPdfPath(
	paperDir: string,
): Promise<string | null> {
	return paperPdfs.load(paperDir?.replace(/[/\\]+$/, ""));
}

const paperPdfs = createMediaProbe(
	"pdf: list paper dir failed",
	async (root) => {
		const remote = parseRemoteJoinedPath(root);
		const entries = remote
			? await remoteList(remote.sessionId, remote.rel)
			: await readDir(normalizeLocalPath(root));
		const pdfs = entries
			.filter((entry) => entry.isFile && isPdfPath(entry.name))
			.map((entry) => joinPath(root, entry.name))
			.sort((a, b) => a.localeCompare(b));
		const canonical = canonicalPaperPdfPath(root);
		return pdfs.find((path) => path === canonical) ?? pdfs[0] ?? null;
	},
	(path) => path,
);

/**
 * Whether we should attempt a `DownloadAssets` job when local PDF is missing.
 * Needs a remote candidate (pdf_url or arxiv_id / arxiv-like folder id).
 */
export function canAttemptPdfDownload(
	meta: PaperMetadata | null,
	remotePdfUrl: string | null,
): boolean {
	if (remotePdfUrl) return true;
	if (meta?.arxiv_id?.trim()) return true;
	if (meta?.type === "arxiv") return true;
	return false;
}

export function paperRemoteAssetsFromMetadata(meta: PaperMetadata | null): {
	pdfUrl: string | null;
	htmlUrl: string | null;
} {
	if (!meta) return { pdfUrl: null, htmlUrl: null };

	let pdfUrl = resolveRemoteUrl(meta.pdf_url);
	let htmlUrl = resolveRemoteUrl(meta.html_url);

	const arxiv = meta.arxiv_id ? arxivUrls(meta.arxiv_id) : null;
	if (!pdfUrl && arxiv) pdfUrl = arxiv.pdf;
	if (!htmlUrl && arxiv) htmlUrl = arxiv.html;
	// Older webpage entries stored their URL only in source_url.
	if (!htmlUrl && meta.type === "html") {
		htmlUrl = resolveRemoteUrl(meta.source_url);
	}

	return { pdfUrl, htmlUrl };
}
