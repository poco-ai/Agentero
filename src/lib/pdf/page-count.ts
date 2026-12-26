/**
 * Get PDF page count without full layout analysis.
 * Uses headless @embedpdf stack to read page count on demand.
 */

import { PluginRegistry } from "@embedpdf/core";
import type { DocumentManagerCapability } from "@embedpdf/plugin-document-manager";
import { DocumentManagerPluginPackage } from "@embedpdf/plugin-document-manager";
import { RenderPluginPackage } from "@embedpdf/plugin-render";
import { nanoid } from "nanoid";

import { createKeyedWorkQueue } from "@/lib/core/keyed-work-queue";
import { createLinkedAbortController } from "@/lib/lifecycle/scope";
import { findLocalPdfPath, localFileToArrayBuffer } from "@/lib/paper";
import { acquireBackgroundPdfEngine } from "@/lib/pdf/background-engine";
import { joinVaultPath } from "@/lib/vault/path";

/**
 * Get PDF page count for a paper folder.
 * Returns null if no PDF found, aborted, or failed to read.
 */
export async function getPdfPageCount(
	paperAbsPath: string,
	signal?: AbortSignal,
): Promise<number | null> {
	try {
		signal?.throwIfAborted();
		const pdfPath = await findLocalPdfPath(paperAbsPath);
		if (!pdfPath || signal?.aborted) return null;

		const buffer = await localFileToArrayBuffer(pdfPath);
		if (!buffer || signal?.aborted) return null;

		const { engine, release } = await acquireBackgroundPdfEngine(signal);
		const documentId = `page-count-${nanoid()}`;
		const registry = new PluginRegistry(engine);
		let docCap: DocumentManagerCapability | null = null;
		try {
			registry.registerPlugin(DocumentManagerPluginPackage, {});
			registry.registerPlugin(RenderPluginPackage);

			await registry.initialize();
			await registry.pluginsReady();
			signal?.throwIfAborted();

			const docPlugin = registry.getPlugin("document-manager");
			if (!docPlugin) return null;

			docCap = (
				docPlugin as unknown as { provides: () => DocumentManagerCapability }
			).provides();

			const openRes = await docCap
				.openDocumentBuffer({
					buffer,
					documentId,
					name: "page-count",
					autoActivate: true,
				})
				.toPromise();
			const doc = await openRes.task.toPromise();
			const pageCount = doc.pageCount ?? 0;

			return pageCount > 0 ? pageCount : null;
		} finally {
			// Release this probe's document, never the shared headless engine.
			try {
				if (docCap) await docCap.closeDocument(documentId).toPromise();
			} catch {
				// Registry teardown retries closing documents still in its store.
			}
			try {
				await registry.destroy();
			} catch {
				// Cleanup must not replace a page count or the null failure result.
			}
			release();
		}
	} catch {
		return null;
	}
}

export type VisiblePageCountScanner = {
	/** Reconcile queued/in-flight probes to the currently visible paper keys. */
	sync(visibleKeys: ReadonlySet<string>): void;
	/** Abort all probes and release parent signal listeners. */
	dispose(): void;
};

/**
 * Headless serial page-count scanner bound to a vault session.
 * Cancels rows that scroll out of view so rapid scrolling never accumulates
 * off-screen PDFium opens, while keeping still-visible probes undisturbed.
 */
export function createVisiblePageCountScanner({
	vaultPath,
	sessionSignal,
	onResult,
	probe = getPdfPageCount,
}: {
	vaultPath: string;
	sessionSignal: AbortSignal;
	onResult: (key: string, count: number | null) => void;
	probe?: (
		paperAbsPath: string,
		signal?: AbortSignal,
	) => Promise<number | null>;
}): VisiblePageCountScanner {
	const queue = createKeyedWorkQueue<number | null>({ concurrency: 1 });
	const scope = createLinkedAbortController(sessionSignal);
	const active = new Map<
		string,
		{ controller: AbortController; signal: AbortSignal; dispose: () => void }
	>();

	const cancelKey = (key: string) => {
		const handle = active.get(key);
		if (!handle) return;
		active.delete(key);
		handle.controller.abort();
		handle.dispose();
	};

	return {
		sync(visibleKeys) {
			if (scope.signal.aborted) return;
			for (const key of [...active.keys()]) {
				if (!visibleKeys.has(key)) cancelKey(key);
			}
			for (const key of visibleKeys) {
				if (active.has(key)) continue;
				const handle = createLinkedAbortController(scope.signal);
				active.set(key, handle);
				void queue
					.enqueue(
						key,
						(signal) => probe(joinVaultPath(vaultPath, key), signal),
						handle.signal,
					)
					.then((count) => {
						if (active.get(key) !== handle || handle.signal.aborted) return;
						active.delete(key);
						handle.dispose();
						onResult(key, count);
					})
					.finally(() => {
						if (active.get(key) === handle) {
							active.delete(key);
							handle.dispose();
						}
					});
			}
		},
		dispose() {
			for (const key of [...active.keys()]) cancelKey(key);
			scope.controller.abort();
			scope.dispose();
		},
	};
}
