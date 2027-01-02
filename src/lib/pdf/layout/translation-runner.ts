/**
 * Unified pure-TS execution engine for PDF layout translation runs.
 *
 * Shared by both JobCenter headless runs (`headless-translate.ts`) and
 * viewer-initiated local/page/retry runs (`translation-controller.ts`),
 * keeping cross-provider `mixed: true` cache-key provenance, delta gating,
 * atomic staged-retranslate swap/rollback, partial error formatting,
 * incremental sidecar persistence, and final sidecar flushing identical.
 */

import i18n from "@/i18n";
import {
	flushLayoutTranslateSidecar,
	type LayoutTranslateCacheKey,
	type LayoutTranslateWriteOptions,
	persistLayoutTranslateSidecarBestEffort,
	runLayoutRegionTranslate,
} from "@/lib/pdf/layout/layout-translate";
import { layoutTranslatePageProgress } from "@/lib/pdf/layout/layout-translate-progress";
import type { LayoutTranslateItem } from "@/lib/pdf/layout/types";
import { displayTranslateError } from "@/lib/translate/errors";

export type TranslatedItemSnapshot = {
	translated: string;
	sentences?: LayoutTranslateItem["sentences"];
	terminologyRevision?: string;
};

type LayoutTranslationRunIo = {
	runLayoutRegionTranslate: typeof runLayoutRegionTranslate;
	persistLayoutTranslateSidecarBestEffort: typeof persistLayoutTranslateSidecarBestEffort;
	flushLayoutTranslateSidecar: typeof flushLayoutTranslateSidecar;
};

const DEFAULT_RUN_IO: LayoutTranslationRunIo = {
	runLayoutRegionTranslate,
	persistLayoutTranslateSidecarBestEffort,
	flushLayoutTranslateSidecar,
};

type LayoutTranslationRunProgress =
	| {
			kind: "staged";
			cacheKey: LayoutTranslateCacheKey;
			items: LayoutTranslateItem[];
			retranslateProgress: number | null;
			retranslatePages: { done: number; total: number } | null;
			translated: number;
			total: number;
	  }
	| {
			kind: "items";
			cacheKey: LayoutTranslateCacheKey;
			items: LayoutTranslateItem[];
			translated: number;
			total: number;
	  };

type LayoutTranslationRunOptions = {
	items: LayoutTranslateItem[];
	/** Prior translated items kept visible during `stagedRetranslate` and on rollback. */
	retainedItems?: LayoutTranslateItem[];
	/** Pre-run translated items used for delta gating and failed-block restoration. */
	previousTranslated?: ReadonlyMap<string, TranslatedItemSnapshot>;
	/** Active/target provider cache key. */
	targetCacheKey: LayoutTranslateCacheKey;
	/** Cache key representing the retained prior items (equals `targetCacheKey` when same-provider or no prior). */
	retainedCacheKey: LayoutTranslateCacheKey;
	/** True when completing missing blocks across providers; marks `{ ...targetCacheKey, mixed: true }` only when new blocks translate. */
	crossProviderComplete?: boolean;
	/** Atomic full retranslation: keep retained items & sidecar intact until every block succeeds. */
	stagedRetranslate?: boolean;
	/** Restore failed blocks from `previousTranslated` on non-staged completion. Defaults to true when `previousTranslated` is provided. */
	restorePreviousOnSettle?: boolean;
	/** Persist completed blocks incrementally during non-staged runs. Defaults to true. */
	persistIncremental?: boolean;
	paperAbsPath?: string | null;
	paperKey?: string | null;
	vaultPath?: string | null;
	contextItems?: readonly LayoutTranslateItem[];
	writeOptions?: LayoutTranslateWriteOptions;
	signal?: AbortSignal;
	/** Liveness predicate (defaults to `!signal?.aborted`). Allows viewer epoch checks. */
	isCurrent?: () => boolean;
	/** Optional coalescer wrapper for progress callbacks (e.g. rAF coalescing in viewer). */
	createProgressCoalescer?: (flush: (items: LayoutTranslateItem[]) => void) => {
		push: (items: LayoutTranslateItem[]) => void;
		cancel: () => void;
	};
	/** Hook run before flushing the replacement sidecar on a successful staged retranslation (e.g. final PDF cache build). */
	beforeStagedSwap?: (items: LayoutTranslateItem[]) => Promise<void>;
	/** Emitted for each progress tick (already gated for `stagedRetranslate` vs incremental). */
	onProgress?: (event: LayoutTranslationRunProgress) => void;
	/** Injectable IO boundary (defaults to `layout-translate.ts` primitives). */
	io?: Partial<LayoutTranslationRunIo>;
};

type LayoutTranslationRunResult = {
	aborted: boolean;
	/** True when a staged retranslation finished with pending blocks and kept prior state/sidecar intact. */
	rolledBack: boolean;
	/** Final settled items (retained items when `rolledBack`, otherwise translated/restored items). */
	items: LayoutTranslateItem[];
	/** Settled provenance key (`retainedCacheKey` on rollback or zero new blocks in cross-provider completion). */
	settledCacheKey: LayoutTranslateCacheKey;
	/** Whether any new block translated (always true unless cross-provider delta gating saw 0 new blocks, or rolled back). */
	hasNew: boolean;
	translated: number;
	total: number;
	pending: number;
	/** Display-ready error when `pending > 0`, undefined when all blocks succeeded. */
	error?: string;
};

function countTranslatedLayoutItems(
	items: readonly LayoutTranslateItem[],
): number {
	let count = 0;
	for (const item of items) {
		if (item.status === "done" && item.translated?.trim()) count += 1;
	}
	return count;
}

function hasNewTranslatedBeyond(
	items: readonly LayoutTranslateItem[],
	retained: ReadonlyMap<string, TranslatedItemSnapshot>,
): boolean {
	return items.some(
		(item) =>
			item.status === "done" &&
			Boolean(item.translated?.trim()) &&
			!retained.has(item.id),
	);
}

export function snapshotTranslatedLayoutItems(
	items: readonly LayoutTranslateItem[],
): Map<string, TranslatedItemSnapshot> {
	const snapshot = new Map<string, TranslatedItemSnapshot>();
	for (const item of items) {
		if (!item.translated?.trim()) continue;
		snapshot.set(item.id, {
			translated: item.translated,
			sentences: item.sentences,
			terminologyRevision: item.terminologyRevision,
		});
	}
	return snapshot;
}

export function restoreTranslatedLayoutItems(
	items: readonly LayoutTranslateItem[],
	snapshot: ReadonlyMap<string, TranslatedItemSnapshot>,
): LayoutTranslateItem[] {
	return items.map((item) => {
		if (item.translated?.trim()) return item;
		const previous = snapshot.get(item.id);
		if (!previous) return item;
		return {
			...item,
			status: "done" as const,
			translated: previous.translated,
			sentences: previous.sentences,
			terminologyRevision: previous.terminologyRevision,
			error: undefined,
		};
	});
}

function formatPartialLayoutTranslateError(
	items: readonly LayoutTranslateItem[],
	translated: number,
	total: number,
	pending: number,
): string {
	const firstError = items.find(
		(item) => item.status === "error" && item.error,
	);
	return translated === 0 && firstError?.error
		? displayTranslateError(firstError.error)
		: i18n.t("app:tasks.layoutTranslatePartial", {
				translated,
				total,
				pending,
			});
}

/**
 * Execute one layout-translation batch run with unified provenance, delta
 * gating, staged retranslate rollback/swap, incremental persist, and flush.
 */
export async function executeLayoutTranslationRun(
	options: LayoutTranslationRunOptions,
): Promise<LayoutTranslationRunResult> {
	const io: LayoutTranslationRunIo = {
		...DEFAULT_RUN_IO,
		...options.io,
	};
	const signal = options.signal;
	const isCurrent = options.isCurrent ?? (() => !signal?.aborted);
	const stagedRetranslate = Boolean(options.stagedRetranslate);
	const crossProviderComplete = Boolean(
		!stagedRetranslate && options.crossProviderComplete,
	);
	const previousTranslated = options.previousTranslated;
	const retainedItems = options.retainedItems ?? options.items;
	const persistIncremental = options.persistIncremental ?? true;
	const restorePreviousOnSettle = options.restorePreviousOnSettle ?? true;
	const completionWriteKey = crossProviderComplete
		? { ...options.targetCacheKey, mixed: true }
		: options.targetCacheKey;
	const writeOptions: LayoutTranslateWriteOptions = options.writeOptions ?? {
		signal,
	};
	const total = options.items.length;

	const hasNewDelta = (list: readonly LayoutTranslateItem[]) =>
		!crossProviderComplete ||
		!previousTranslated ||
		hasNewTranslatedBeyond(list, previousTranslated);

	const handleProgress = (next: LayoutTranslateItem[]) => {
		if (!isCurrent()) return;
		const translated = countTranslatedLayoutItems(next);
		if (stagedRetranslate) {
			const tp = layoutTranslatePageProgress(next, null);
			options.onProgress?.({
				kind: "staged",
				cacheKey: options.retainedCacheKey,
				items: retainedItems,
				retranslateProgress: tp ? tp.ratio * 0.7 : null,
				retranslatePages: tp
					? { done: tp.pagesDone, total: tp.pagesTotal }
					: null,
				translated,
				total,
			});
			return;
		}
		const hasNew = hasNewDelta(next);
		if (persistIncremental && hasNew) {
			io.persistLayoutTranslateSidecarBestEffort(
				options.paperAbsPath,
				completionWriteKey,
				next,
				writeOptions,
			);
		}
		options.onProgress?.({
			kind: "items",
			cacheKey: hasNew ? completionWriteKey : options.retainedCacheKey,
			items: next,
			translated,
			total,
		});
	};

	const coalescer = options.createProgressCoalescer?.(handleProgress);
	let finalItems: LayoutTranslateItem[];
	try {
		finalItems = await io.runLayoutRegionTranslate({
			items: options.items,
			contextItems: options.contextItems,
			signal,
			paperKey: options.paperKey,
			vaultPath: options.vaultPath,
			onUpdate: (next) => {
				if (!isCurrent()) return;
				if (coalescer) coalescer.push(next);
				else handleProgress(next);
			},
		});
	} finally {
		coalescer?.cancel();
	}

	if (!isCurrent()) {
		const translated = countTranslatedLayoutItems(finalItems);
		return {
			aborted: true,
			rolledBack: stagedRetranslate,
			items: stagedRetranslate ? retainedItems : finalItems,
			settledCacheKey: options.retainedCacheKey,
			hasNew: false,
			translated,
			total,
			pending: Math.max(0, total - translated),
		};
	}

	const settledItems =
		!stagedRetranslate && restorePreviousOnSettle && previousTranslated?.size
			? restoreTranslatedLayoutItems(finalItems, previousTranslated)
			: finalItems;
	const translated = countTranslatedLayoutItems(settledItems);
	const pending = Math.max(0, total - translated);
	const error =
		pending > 0
			? formatPartialLayoutTranslateError(
					settledItems,
					translated,
					total,
					pending,
				)
			: undefined;

	if (stagedRetranslate && !pending && options.beforeStagedSwap) {
		await options.beforeStagedSwap(settledItems);
	}
	const rolledBack = stagedRetranslate && (pending > 0 || !isCurrent());
	const hasNew = !rolledBack && hasNewDelta(settledItems);
	if (hasNew) {
		await io.flushLayoutTranslateSidecar(
			options.paperAbsPath,
			completionWriteKey,
			settledItems,
			stagedRetranslate
				? { ...writeOptions, preserveExisting: false }
				: writeOptions,
		);
	}

	return {
		aborted: !isCurrent(),
		rolledBack,
		items: rolledBack ? retainedItems : settledItems,
		settledCacheKey: hasNew ? completionWriteKey : options.retainedCacheKey,
		hasNew,
		translated,
		total,
		pending,
		error,
	};
}
