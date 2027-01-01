/**
 * Headless full-text translation of one paper, driven by the `layoutTranslate`
 * JobCenter job after layout analysis succeeds.
 *
 * Mirrors the viewer's cache-first flow without a viewer: open the paper PDF
 * off-viewer, prepare the reflow IR, hydrate `source/layout-translate.json`,
 * translate only the pending blocks and write the sidecar back. When
 * `translate.cacheReflowFinal` is on, the finished translated PDF is built and
 * stored in the existing build cache so opening the paper reuses it.
 *
 * Viewers subscribe to this execution; opening a translation never restarts it.
 */

import type { PdfDocumentObject, PdfEngine } from "@embedpdf/models";
import i18n from "@/i18n";
import { errorText } from "@/lib/core/error";
import { isBackgroundTaskCancelledError } from "@/lib/jobs/background-tasks";
import {
	registerTaskHandler,
	type TaskExecutorContext,
	type TaskHandlerOutcome,
	type TaskReportArgs,
	TaskResultError,
	throwIfTaskCancelled,
} from "@/lib/jobs/tasks";
import {
	findCanonicalPaperPdfPath,
	localFileToArrayBuffer,
} from "@/lib/paper/media";
import { withBackgroundPdfDocument } from "@/lib/pdf/background-engine";
import {
	assessLayoutReadiness,
	type LayoutCompletenessWarning,
} from "@/lib/pdf/layout/completeness";
import { analyzePaperLayoutHeadless } from "@/lib/pdf/layout/headless-analyze";
import { readLayoutSidecar } from "@/lib/pdf/layout/io";
import {
	currentLayoutTranslateCacheKey,
	flushLayoutTranslateSidecar,
	hydrateLayoutTranslateItems,
	type LayoutTranslateCacheKey,
	layoutTranslateSidecarCacheKey,
	layoutTranslateSidecarPath,
	listTranslatableLayoutRegions,
	persistLayoutTranslateSidecarBestEffort,
	readLayoutTranslateSidecar,
	runLayoutRegionTranslate,
	sameLayoutTranslateCacheKey,
	toLayoutTranslateItems,
} from "@/lib/pdf/layout/layout-translate";
import { layoutTranslatePageProgress } from "@/lib/pdf/layout/layout-translate-progress";
import {
	createTranslationPublisher,
	type TranslationRetranslateMeta,
} from "@/lib/pdf/layout/translation-job";
import type {
	LayoutTranslateItem,
	PdfLayoutRegion,
} from "@/lib/pdf/layout/types";
import { captureLayoutTarget } from "@/lib/pdf/layout/write-target";
import { createReflowBuildCache } from "@/lib/pdf/reflow/build-cache";
import { createReflowIrCache } from "@/lib/pdf/reflow/cache";
import { buildReflowPdf } from "@/lib/pdf/reflow/export";
import { loadReflowFonts } from "@/lib/pdf/reflow/fonts";
import { FormulaPdfCallStalledError } from "@/lib/pdf/reflow/formula-engine";
import {
	prepareReflowItems,
	reflowDocumentFromItems,
} from "@/lib/pdf/reflow/service";
import { logger } from "@/lib/platform/logger";
import { loadSettings } from "@/lib/settings";
import { displayTranslateError } from "@/lib/translate/errors";
import { joinVaultPath } from "@/lib/vault";

export type HeadlessTranslateResult = {
	skipped: boolean;
	translated: number;
	total: number;
	pending: number;
	/** Display-ready message when every block failed (empty otherwise). */
	error?: string;
	reason?: string;
};

/** Register the renderer-side `layoutTranslate` executor (before task runtime). */
export function registerLayoutTranslateTaskExecutor(): void {
	registerTaskHandler("layoutTranslate", runLayoutTranslateExecutor);
}

async function runLayoutTranslateExecutor(
	ctx: TaskExecutorContext,
): Promise<undefined | TaskHandlerOutcome> {
	const { jobId, vaultPath, paperPath, signal } = ctx;
	const report = (args: TaskReportArgs) =>
		ctx.report(args).catch((error) => {
			logger.warn("layout translate job report failed", {
				jobId,
				error: errorText(error),
			});
		});
	if (!paperPath) return;

	const paperAbsPath = joinVaultPath(vaultPath, paperPath);
	const publisher = createTranslationPublisher(report, jobId);
	const purpose =
		ctx.params &&
		typeof ctx.params === "object" &&
		!Array.isArray(ctx.params) &&
		(ctx.params as { purpose?: unknown }).purpose === "complete"
			? "complete"
			: undefined;

	try {
		const result = await translatePaperLayoutHeadless({
			paperAbsPath,
			paperKey: paperPath,
			vaultPath,
			jobId,
			signal,
			report: (args) => report(args),
			force: ctx.force,
			purpose,
			onItems: (key, items, layout, retranslate) =>
				publisher.publish(key, items, layout, retranslate),
		});
		if (!signal.aborted) await publisher.flush();
		throwIfTaskCancelled(ctx);
		const summary = {
			total: result.total,
			translated: result.translated,
			pending: result.pending,
			from_cache: Boolean(result.skipped && result.reason === "complete cache"),
			translation: `${paperPath}/source/layout-translate.json`,
			...(result.reason ? { reason: result.reason } : {}),
		};
		if (result.error) {
			throw new TaskResultError(result.error, summary);
		}
		if (result.skipped) {
			return {
				skipped: result.reason ?? "skipped",
				result: summary,
			};
		}
		return { result: summary };
	} catch (error) {
		if (
			signal.aborted ||
			isBackgroundTaskCancelledError(error) ||
			error instanceof TaskResultError
		) {
			throw error;
		}
		logger.warn("layout translate job failed", {
			jobId,
			paperAbsPath,
			error: errorText(error),
		});
		throw new Error(
			error instanceof FormulaPdfCallStalledError
				? i18n.t("app:tasks.layoutTranslateFormulaStalled")
				: displayTranslateError(errorText(error)),
		);
	} finally {
		if (!signal.aborted) await publisher.flush();
		publisher.dispose();
	}
}

/**
 * Translate the pending layout blocks of one paper. Returns `skipped` when
 * there is nothing to do (no PDF, no layout, no translatable text, or a
 * complete cache), which the executor reports as success without an error.
 */
export async function translatePaperLayoutHeadless(opts: {
	paperAbsPath: string;
	/** Vault-relative paper folder, shared with the viewer's cache identity. */
	paperKey: string | null;
	vaultPath: string | null;
	jobId: string;
	signal?: AbortSignal;
	report: (args: TaskReportArgs) => Promise<void> | void;
	force?: boolean;
	/** Explicit user gap-fill action; allows completing missing blocks across providers. */
	purpose?: "complete";
	onItems?: (
		key: LayoutTranslateCacheKey,
		items: LayoutTranslateItem[],
		layout?: {
			warnings: LayoutCompletenessWarning[];
			pageCount: number | null;
		},
		retranslate?: TranslationRetranslateMeta,
	) => void;
}): Promise<HeadlessTranslateResult> {
	const signal = opts.signal;
	const report = (args: TaskReportArgs) => {
		void Promise.resolve(opts.report(args)).catch(() => undefined);
	};
	signal?.throwIfAborted();

	const skipped = (
		reason: string,
		translated = 0,
		pending = 0,
	): HeadlessTranslateResult => {
		logger.info("pdf.translate.headless", {
			result: "skipped",
			reason,
			paper: opts.paperKey,
		});
		return {
			skipped: true,
			translated,
			total: translated + pending,
			pending,
			reason,
		};
	};

	const target = await captureLayoutTarget(opts.paperAbsPath, opts.jobId);
	let layout = await readLayoutSidecar(opts.paperAbsPath);
	signal?.throwIfAborted();
	if (!layout) throw new Error("Layout analysis is missing");
	let readiness = assessLayoutReadiness(layout.source.completeness);
	if (readiness.status === "unknown" || readiness.status === "incomplete") {
		throw new Error("Layout analysis is incomplete");
	}
	if (readiness.needsContentRepair) {
		await analyzePaperLayoutHeadless({
			target,
			paperAbsPath: opts.paperAbsPath,
			paperLabel: opts.paperKey ?? undefined,
			documentId: `headless-layout-repair-${opts.jobId}`,
			force: true,
			signal,
			onJobProgress: ({ phase }) => report({ phase }),
		});
		layout = await readLayoutSidecar(opts.paperAbsPath);
		signal?.throwIfAborted();
		if (!layout) throw new Error("Layout analysis is missing");
		readiness = assessLayoutReadiness(layout.source.completeness);
		if (readiness.status === "unknown" || readiness.status === "incomplete") {
			throw new Error("Layout analysis is incomplete");
		}
	}
	const layoutReady = {
		warnings: layout.source.completeness?.warnings ?? [],
		pageCount: layout.source.completeness?.pageCount ?? null,
	};
	const cacheKey = currentLayoutTranslateCacheKey();
	// Raw (pre-merge) detections feed IR extraction and obstacles, exactly like
	// the viewer's `layoutRawRegions`; only the seed items use the filtered set.
	const rawRegions = layout.regions;
	const regions = listTranslatableLayoutRegions(rawRegions);
	if (!regions.length) {
		opts.onItems?.(cacheKey, [], layoutReady);
		return skipped("no translatable regions");
	}

	const pdfPath = await findCanonicalPaperPdfPath(opts.paperAbsPath);
	if (!pdfPath) return skipped("no local PDF");
	const pdfBytes = await localFileToArrayBuffer(pdfPath);
	if (!pdfBytes) throw new Error("Failed to read paper PDF");
	signal?.throwIfAborted();

	const sidecar = await readLayoutTranslateSidecar(
		opts.paperAbsPath,
		cacheKey,
		{ matchLanguageOnly: true },
	);
	signal?.throwIfAborted();
	const sidecarKey = sidecar?.source
		? layoutTranslateSidecarCacheKey(sidecar)
		: null;
	const sameProvider =
		!sidecarKey || sameLayoutTranslateCacheKey(sidecarKey, cacheKey);
	const retainedKey = sidecarKey ?? cacheKey;

	const seedItems = toLayoutTranslateItems(regions);
	const documentId = `headless-layout-translate-${opts.jobId}`;
	const withDocument = <T>(
		run: (engine: PdfEngine, doc: PdfDocumentObject) => Promise<T>,
	) =>
		withBackgroundPdfDocument(
			{ id: documentId, content: pdfBytes.slice(0) },
			signal,
			run,
		);
	report({
		progress: 2,
		phase: i18n.t("app:tasks.layoutTranslatePrepareItems"),
	});
	const prepared = await withDocument((engine, doc) => {
		const irCache = createReflowIrCache(
			{
				paperKey: opts.paperKey,
				paperAbsPath: opts.paperAbsPath,
				pdfBytes,
				items: seedItems,
				regions: rawRegions,
			},
			{ writesEnabled: () => loadSettings().translate.cacheReflowIr },
		);
		return prepareReflowItems(
			engine,
			doc,
			seedItems,
			rawRegions,
			signal,
			irCache,
		);
	});
	signal?.throwIfAborted();
	const hydration = hydrateLayoutTranslateItems(prepared, sidecar, {
		requireReflowSentencePairs: true,
	});
	const total = hydration.items.length;
	const previous = new Map(
		hydration.items
			.filter((item) => item.translated?.trim())
			.map((item) => [item.id, item]),
	);
	const hasPrevious = previous.size > 0;
	if (
		!opts.force &&
		opts.purpose !== "complete" &&
		!sameProvider &&
		hasPrevious
	) {
		opts.onItems?.(retainedKey, hydration.items, layoutReady);
		report({ progress: 100 });
		return skipped(
			"different provider cache",
			hydration.cachedCount,
			hydration.pendingRequired,
		);
	}
	if (!opts.force && hydration.pendingRequired === 0) {
		// Complete sidecar: the job is a no-op, no rewrite and no PDF build.
		opts.onItems?.(
			sameProvider ? cacheKey : retainedKey,
			hydration.items,
			layoutReady,
		);
		report({ progress: 100 });
		return skipped("complete cache", total, 0);
	}
	const stagedRetranslate = Boolean(opts.force && hasPrevious);
	const writeOptions = {
		preserveExisting: !opts.force && (sameProvider || hasPrevious),
		target,
		signal,
	};
	const crossProviderComplete = !opts.force && !sameProvider && hasPrevious;
	const completionWriteKey: LayoutTranslateCacheKey = crossProviderComplete
		? { ...cacheKey, mixed: true }
		: cacheKey;
	const hasNewlyTranslated = (list: readonly LayoutTranslateItem[]) =>
		list.some(
			(item) =>
				item.status === "done" &&
				Boolean(item.translated?.trim()) &&
				!previous.has(item.id),
		);
	const retainedItems = hydration.items;
	const runItems = opts.force
		? hydration.items.map((item) => ({
				...item,
				status: "pending" as const,
				error: undefined,
			}))
		: hydration.items;
	if (stagedRetranslate) {
		opts.onItems?.(retainedKey, retainedItems, layoutReady, {
			retranslating: true,
			retranslateProgress: 0,
			retranslatePages: null,
		});
	} else {
		opts.onItems?.(
			crossProviderComplete ? retainedKey : cacheKey,
			runItems,
			layoutReady,
		);
	}

	report({
		progress: 5,
		phase: i18n.t("app:tasks.layoutTranslateRun"),
	});
	let reported = 5;
	const items = await runLayoutRegionTranslate({
		items: runItems,
		signal,
		paperKey: opts.paperKey,
		vaultPath: opts.vaultPath,
		onUpdate: (next) => {
			if (signal?.aborted) return;
			if (stagedRetranslate) {
				const tp = layoutTranslatePageProgress(next, null);
				opts.onItems?.(retainedKey, retainedItems, layoutReady, {
					retranslating: true,
					retranslateProgress: tp ? tp.ratio * 0.7 : null,
					retranslatePages: tp
						? { done: tp.pagesDone, total: tp.pagesTotal }
						: null,
				});
			} else {
				const hasNew = !crossProviderComplete || hasNewlyTranslated(next);
				opts.onItems?.(
					hasNew ? completionWriteKey : retainedKey,
					next,
					layoutReady,
				);
				// Persist completed blocks for crash recovery while viewers
				// consume the shared in-memory progress.
				if (hasNew) {
					persistLayoutTranslateSidecarBestEffort(
						opts.paperAbsPath,
						completionWriteKey,
						next,
						writeOptions,
					);
				}
			}
			const done = countTranslated(next);
			const percent = 5 + Math.floor((85 * done) / Math.max(1, total));
			if (percent <= reported) return;
			reported = percent;
			report({ progress: percent });
		},
	});

	signal?.throwIfAborted();
	const firstError = items.find(
		(item) => item.status === "error" && item.error,
	);
	if (stagedRetranslate) {
		const translated = countTranslated(items);
		const pending = total - translated;
		if (pending > 0) {
			// Keep the previous translation and disk sidecar intact unless the
			// replacement completed every block.
			opts.onItems?.(retainedKey, retainedItems, layoutReady, {
				retranslating: false,
				retranslateProgress: null,
				retranslatePages: null,
			});
			return {
				skipped: false,
				translated,
				total,
				pending,
				error:
					translated === 0 && firstError?.error
						? displayTranslateError(firstError.error)
						: i18n.t("app:tasks.layoutTranslatePartial", {
								translated,
								total,
								pending,
							}),
			};
		}
		if (
			!signal?.aborted &&
			loadSettings().translate.cacheReflowFinal &&
			translated > 0
		) {
			await withDocument((engine, doc) =>
				buildFinalCache({
					engine,
					doc,
					items,
					regions: rawRegions,
					pdfBytes,
					paperKey: opts.paperKey,
					paperAbsPath: opts.paperAbsPath,
					signal,
					report,
				}),
			);
		}
		signal?.throwIfAborted();
		await flushLayoutTranslateSidecar(opts.paperAbsPath, cacheKey, items, {
			...writeOptions,
			preserveExisting: false,
		});
		signal?.throwIfAborted();
		opts.onItems?.(cacheKey, items, layoutReady, {
			retranslating: false,
			retranslateProgress: null,
			retranslatePages: null,
		});
		logger.info("pdf.translate.headless", {
			result: "written",
			paper: opts.paperKey,
			path: layoutTranslateSidecarPath(opts.paperAbsPath),
			translated,
			total,
		});
		return {
			skipped: false,
			translated,
			total,
			pending: 0,
		};
	}
	// Retain successful prior text when an explicit retranslation fails.
	for (let i = 0; i < items.length; i++) {
		const old = previous.get(items[i].id);
		if (old && !items[i].translated?.trim()) items[i] = old;
	}
	const translated = countTranslated(items);
	const pending = total - translated;
	const hasNew = !crossProviderComplete || hasNewlyTranslated(items);
	const settledKey = hasNew ? completionWriteKey : retainedKey;
	opts.onItems?.(settledKey, items, layoutReady);
	if (hasNew) {
		await flushLayoutTranslateSidecar(
			opts.paperAbsPath,
			completionWriteKey,
			items,
			writeOptions,
		);
	}
	signal?.throwIfAborted();

	logger.info("pdf.translate.headless", {
		result: hasNew ? "written" : "unchanged",
		paper: opts.paperKey,
		path: layoutTranslateSidecarPath(opts.paperAbsPath),
		translated,
		total,
	});

	if (
		!signal?.aborted &&
		loadSettings().translate.cacheReflowFinal &&
		translated > 0 &&
		hasNew
	) {
		await withDocument((engine, doc) =>
			buildFinalCache({
				engine,
				doc,
				items,
				regions: rawRegions,
				pdfBytes,
				paperKey: opts.paperKey,
				paperAbsPath: opts.paperAbsPath,
				signal,
				report,
			}),
		);
	}

	return {
		skipped: false,
		translated,
		total,
		pending,
		// A complete cache returns earlier with pendingRequired === 0.
		// Written sidecar blocks stay; a partial run is not success.
		error:
			pending > 0
				? translated === 0 && firstError?.error
					? displayTranslateError(firstError.error)
					: i18n.t("app:tasks.layoutTranslatePartial", {
							translated,
							total,
							pending,
						})
				: undefined,
	};
}

function countTranslated(items: readonly LayoutTranslateItem[]): number {
	return items.filter(
		(item) => item.status === "done" && item.translated?.trim(),
	).length;
}

/**
 * Build and persist the translated PDF through the same content-keyed cache the
 * viewer uses. A stalled formula call fails the task. Other build failures stay
 * best-effort: the sidecar is already written, and the next open rebuilds the PDF.
 */
async function buildFinalCache(opts: {
	engine: PdfEngine;
	doc: PdfDocumentObject;
	items: readonly LayoutTranslateItem[];
	regions: readonly PdfLayoutRegion[];
	pdfBytes: ArrayBuffer;
	paperKey: string | null;
	paperAbsPath: string;
	signal?: AbortSignal;
	report: (args: TaskReportArgs) => void;
}): Promise<void> {
	opts.signal?.throwIfAborted();
	const run = async (): Promise<void> => {
		const { bytes: fonts, fontSetId } = await loadReflowFonts(opts.signal);
		opts.signal?.throwIfAborted();
		const ir = reflowDocumentFromItems(opts.doc, opts.items, opts.regions);
		const translations = new Map(
			opts.items
				.filter((item) => item.status === "done" && item.translated?.trim())
				.map((item) => [item.id, item.translated?.trim() ?? ""]),
		);
		if (translations.size === 0) return;
		const cache = createReflowBuildCache(
			{
				paperKey: opts.paperKey,
				paperAbsPath: opts.paperAbsPath,
				pdfBytes: opts.pdfBytes,
			},
			{ writesEnabled: () => loadSettings().translate.cacheReflowFinal },
		);
		const cached = await cache.readFinal(ir, translations, fontSetId);
		opts.signal?.throwIfAborted();
		if (cached) {
			logger.info("pdf.translate.headless", { result: "pdf-cache-hit" });
			return;
		}
		let writingPdf = false;
		opts.report({ phase: i18n.t("app:tasks.layoutTranslateFormulas") });
		const built = await buildReflowPdf(
			opts.engine,
			opts.doc,
			ir,
			translations,
			fonts,
			opts.signal,
			true,
			(ratio) => {
				if (!writingPdf && ratio >= 0.6) {
					writingPdf = true;
					opts.report({
						progress: 90 + Math.round(9 * ratio),
						phase: i18n.t("app:tasks.layoutTranslateWritePdf"),
					});
					return;
				}
				opts.report({ progress: 90 + Math.round(9 * ratio) });
			},
		);
		opts.signal?.throwIfAborted();
		await cache.writeFinal(ir, translations, fontSetId, built.bytes);
		logger.info("pdf.translate.headless", {
			result: "pdf-cached",
			bytes: built.bytes.byteLength,
		});
	};
	try {
		await run();
	} catch (error) {
		if (opts.signal?.aborted || error instanceof FormulaPdfCallStalledError) {
			throw error;
		}
		logger.warn("layout translate final PDF failed", {
			paperAbsPath: opts.paperAbsPath,
			error: errorText(error),
		});
	}
}
