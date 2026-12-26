import { stat } from "@tauri-apps/plugin-fs";
import { createKeyedWorkQueue } from "@/lib/core/keyed-work-queue";
import { LruCache } from "@/lib/core/lru-cache";
import { normalizeLocalPath, vaultPathKey } from "@/lib/core/path";
import { createLinkedAbortController } from "@/lib/lifecycle/scope";
import { findLocalPdfPath, localFileToArrayBuffer } from "@/lib/paper/media";
import { withBackgroundPdfDocument } from "@/lib/pdf/background-engine";
import { currentVaultSession } from "@/lib/vault/store";

const covers = new LruCache<string, Blob>(96);
const coverQueue = createKeyedWorkQueue<Blob | null>({
	concurrency: 2,
	failureCooldownMs: 5_000,
	maxCooldownEntries: 512,
	shouldBackOff: (cover) => !cover,
});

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

export function loadLibraryThumbnail(
	paperPath: string,
	signal: AbortSignal,
): Promise<Blob | null> {
	const session = currentVaultSession();
	const linked = createLinkedAbortController(signal, session.signal);
	if (linked.signal.aborted) {
		linked.dispose();
		return Promise.resolve(null);
	}
	const key = JSON.stringify([session.generation, vaultPathKey(paperPath)]);
	return coverQueue
		.enqueue(
			key,
			(jobSignal) => renderCover(paperPath, jobSignal),
			linked.signal,
		)
		.finally(linked.dispose);
}
