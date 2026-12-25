import { stat } from "@tauri-apps/plugin-fs";
import { LruCache } from "@/lib/core/lru-cache";
import { normalizeLocalPath, vaultPathKey } from "@/lib/core/path";
import { findLocalPdfPath, localFileToArrayBuffer } from "@/lib/paper/media";
import { withBackgroundPdfDocument } from "@/lib/pdf/background-engine";
import { currentVaultSession } from "@/lib/vault/store";

const covers = new LruCache<string, Blob>(96);
const retryAfter = new LruCache<string, number>(512);

type CoverJob = {
	key: string;
	path: string;
	controller: AbortController;
	listeners: Set<(cover: Blob | null) => void>;
};

// Library and graph cards can request the same paper. Keep only jobs with
// live consumers in the queue, even while both renderer slots are busy.
const jobs = new Map<string, CoverJob>();
const queue = new Set<CoverJob>();
let running = 0;

function drainQueue() {
	for (const job of queue) {
		if (running >= 2) return;
		queue.delete(job);
		running++;
		void renderCover(job.path, job.controller.signal)
			.catch(() => null)
			.then((cover) => {
				if (job.controller.signal.aborted) return;
				if (!cover) retryAfter.set(job.key, Date.now() + 5000);
				jobs.delete(job.key);
				for (const finish of job.listeners) finish(cover);
			})
			.finally(() => {
				running--;
				drainQueue();
			});
	}
}

async function renderCover(paperPath: string, signal: AbortSignal) {
	signal.throwIfAborted();
	const path = await findLocalPdfPath(paperPath);
	if (!path || signal.aborted) return null;
	const info = await stat(normalizeLocalPath(path));
	if (!info.isFile || signal.aborted) return null;
	const key = JSON.stringify([path, info.size, info.mtime?.getTime()]);
	const cached = covers.get(key);
	if (cached) return cached;
	signal.throwIfAborted();
	const content = await localFileToArrayBuffer(path);
	if (!content || signal.aborted) return null;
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
	if (cover && !signal.aborted) covers.set(key, cover);
	return cover;
}

export function loadLibraryThumbnail(paperPath: string, signal: AbortSignal) {
	const session = currentVaultSession();
	const key = JSON.stringify([session.generation, vaultPathKey(paperPath)]);
	if (
		signal.aborted ||
		session.signal.aborted ||
		(retryAfter.get(key) ?? 0) > Date.now()
	) {
		return Promise.resolve(null);
	}
	let job = jobs.get(key);
	if (!job) {
		job = {
			key,
			path: paperPath,
			controller: new AbortController(),
			listeners: new Set(),
		};
		jobs.set(key, job);
		queue.add(job);
	}
	return new Promise<Blob | null>((resolve) => {
		const finish = (cover: Blob | null) => {
			signal.removeEventListener("abort", cancel);
			detach();
			resolve(cover);
		};
		const cancel = () => {
			job.listeners.delete(finish);
			if (!job.listeners.size) {
				queue.delete(job);
				jobs.delete(key);
				job.controller.abort();
			}
			finish(null);
		};
		job.listeners.add(finish);
		signal.addEventListener("abort", cancel, { once: true });
		const detach = session.onDispose(cancel);
		drainQueue();
	});
}
