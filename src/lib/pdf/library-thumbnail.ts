import { AsyncQueuer } from "@tanstack/pacer";
import { stat } from "@tauri-apps/plugin-fs";
import { LruCache } from "@/lib/core/lru-cache";
import { normalizeLocalPath } from "@/lib/core/path";
import { findLocalPdfPath, localFileToArrayBuffer } from "@/lib/paper/media";
import { withBackgroundPdfDocument } from "@/lib/pdf/background-engine";
import { normalizePathKey } from "@/lib/vault";
import { vaultStore } from "@/lib/vault/store";

const COVER_FAILURE_COOLDOWN_MS = 15_000;

type QueuedCoverJob = () => Promise<void>;

type InFlightCover = {
	controller: AbortController;
	promise: Promise<Blob | null>;
	activeSignals: Set<AbortSignal>;
	cancelQueued: () => void;
};

const covers = new LruCache<string, Blob>(96);
const failedCovers = new LruCache<string, number>(256);
const inFlightCovers = new Map<string, InFlightCover>();
const coverQueue = new AsyncQueuer((job: QueuedCoverJob) => job(), {
	concurrency: 2,
});

let thumbnailGeneration = 0;

/**
 * Cancel all queued and in-flight thumbnail scans (e.g. when a vault is
 * switched, closed, or restarted).
 */
export function cancelLibraryThumbnailTasks(): void {
	thumbnailGeneration += 1;
	coverQueue.clear();
	for (const job of inFlightCovers.values()) {
		job.controller.abort();
		job.cancelQueued();
	}
	inFlightCovers.clear();
	failedCovers.clear();
}

export function resetLibraryThumbnailsForTests(): void {
	cancelLibraryThumbnailTasks();
	covers.clear();
}

vaultStore.subscribe((state, prev) => {
	if (state.vaultPath !== prev.vaultPath) {
		cancelLibraryThumbnailTasks();
	}
});

async function resolveCoverPdfFile(
	paperPath: string,
	signal: AbortSignal,
): Promise<{ path: string; size: number; mtimeMs: number | undefined } | null> {
	const trimmed = paperPath?.trim();
	if (!trimmed || signal.aborted) return null;

	if (/\.pdf$/i.test(trimmed)) {
		try {
			const directInfo = await stat(normalizeLocalPath(trimmed));
			if (
				directInfo &&
				!directInfo.isDirectory &&
				directInfo.isFile !== false
			) {
				return {
					path: trimmed,
					size: directInfo.size,
					mtimeMs: directInfo.mtime?.getTime(),
				};
			}
		} catch {
			// Fall back to listing in case a paper directory happens to end in `.pdf`.
		}
	}

	const path = await findLocalPdfPath(trimmed);
	if (!path || signal.aborted) return null;
	const info = await stat(normalizeLocalPath(path));
	if (!info || info.isDirectory || info.isFile === false) return null;
	return {
		path,
		size: info.size,
		mtimeMs: info.mtime?.getTime(),
	};
}

async function renderCover(
	paperPath: string,
	signal: AbortSignal,
	generation: number,
): Promise<{ cover: Blob | null; aborted: boolean }> {
	if (signal.aborted || generation !== thumbnailGeneration) {
		return { cover: null, aborted: true };
	}
	const resolved = await resolveCoverPdfFile(paperPath, signal);
	if (signal.aborted || generation !== thumbnailGeneration) {
		return { cover: null, aborted: true };
	}
	if (!resolved) {
		return { cover: null, aborted: false };
	}
	const key = JSON.stringify([resolved.path, resolved.size, resolved.mtimeMs]);
	const cached = covers.get(key);
	if (cached) return { cover: cached, aborted: false };

	const content = await localFileToArrayBuffer(resolved.path);
	if (signal.aborted || generation !== thumbnailGeneration) {
		return { cover: null, aborted: true };
	}
	if (!content) {
		return { cover: null, aborted: false };
	}
	const cover = await withBackgroundPdfDocument(
		{ id: `library-cover-${crypto.randomUUID()}`, content },
		signal,
		async (engine, document) => {
			const page = document.pages[0];
			if (!page) return null;
			const { width, height } = page.size;
			return engine
				.renderPage(document, page, {
					scaleFactor: Math.min(520 / width, 900 / Math.max(width, height)),
					dpr: 1,
					imageType: "image/jpeg",
					imageQuality: 0.85,
					withAnnotations: false,
					withForms: false,
				})
				.toPromise();
		},
	);
	if (signal.aborted || generation !== thumbnailGeneration) {
		return { cover: null, aborted: true };
	}
	if (cover) covers.set(key, cover);
	return { cover, aborted: false };
}

export function loadLibraryThumbnail(
	paperPath: string,
	signal: AbortSignal,
): Promise<Blob | null> {
	if (!paperPath?.trim() || signal.aborted) {
		return Promise.resolve(null);
	}
	const paperKey = normalizePathKey(paperPath);
	const retryAt = failedCovers.get(paperKey);
	if (retryAt !== undefined && Date.now() < retryAt) {
		return Promise.resolve(null);
	}

	let entry = inFlightCovers.get(paperKey);
	if (!entry) {
		const generation = thumbnailGeneration;
		const controller = new AbortController();
		const activeSignals = new Set<AbortSignal>();
		let settleShared!: (value: Blob | null) => void;
		let settled = false;
		const finish = (value: Blob | null) => {
			if (settled) return;
			settled = true;
			if (inFlightCovers.get(paperKey) === created) {
				inFlightCovers.delete(paperKey);
			}
			settleShared(value);
		};
		const promise = new Promise<Blob | null>((resolve) => {
			settleShared = resolve;
		});
		const created: InFlightCover = {
			controller,
			promise,
			activeSignals,
			cancelQueued: () => finish(null),
		};
		entry = created;
		inFlightCovers.set(paperKey, created);

		const added = coverQueue.addItem(async () => {
			if (
				settled ||
				controller.signal.aborted ||
				generation !== thumbnailGeneration
			) {
				finish(null);
				return;
			}
			try {
				const { cover, aborted } = await renderCover(
					paperPath,
					controller.signal,
					generation,
				);
				if (!aborted && generation === thumbnailGeneration) {
					if (cover) {
						failedCovers.delete(paperKey);
					} else {
						failedCovers.set(paperKey, Date.now() + COVER_FAILURE_COOLDOWN_MS);
					}
				}
				finish(cover);
			} catch {
				if (!controller.signal.aborted && generation === thumbnailGeneration) {
					failedCovers.set(paperKey, Date.now() + COVER_FAILURE_COOLDOWN_MS);
				}
				finish(null);
			}
		});
		if (!added) {
			finish(null);
			return Promise.resolve(null);
		}
	}

	const shared = entry;
	shared.activeSignals.add(signal);

	return new Promise<Blob | null>((resolve) => {
		let done = false;
		const onAbort = () => {
			shared.activeSignals.delete(signal);
			if (shared.activeSignals.size === 0) {
				shared.controller.abort();
			}
			if (!done) {
				done = true;
				resolve(null);
			}
		};
		if (signal.aborted) {
			onAbort();
			return;
		}
		signal.addEventListener("abort", onAbort, { once: true });
		void shared.promise.then((result) => {
			signal.removeEventListener("abort", onAbort);
			shared.activeSignals.delete(signal);
			if (!done) {
				done = true;
				resolve(signal.aborted ? null : result);
			}
		});
	});
}
