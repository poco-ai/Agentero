/**
 * Shared in-memory store for comparison-pane translation snapshots.
 *
 * A source paper viewer publishes its latest translated job and ready reflow
 * PDF bytes here keyed by its revision-stripped view id; a paired translation
 * pane adopts that snapshot immediately on mount without waiting for a second
 * sidecar read or reflow pass.
 */

import { createStore } from "zustand/vanilla";
import type {
	LayoutCompletenessWarning,
	LayoutTranslateCacheKey,
	LayoutTranslateItem,
	LayoutTranslateJobStatus,
	LayoutTranslateRunScope,
} from "@/lib/pdf/layout";

/**
 * One bulk-translate job. `runScopeIds` is the block set the meter measures:
 * a pending-completion run must not start from the whole-document ratio.
 */
export type LayoutTranslateJobState = {
	status: LayoutTranslateJobStatus;
	items: LayoutTranslateItem[];
	/**
	 * What `items` represents. The toolbar button only switches the whole
	 * document: a page-only run must not turn it into a page show/hide toggle,
	 * and clicking it starts a document run (cache-first) instead.
	 */
	scope: "none" | "document" | "page";
	reflowPageOnly?: boolean;
	/** True when the job started from (or reused) already translated blocks. */
	fromCache: boolean;
	runScope: LayoutTranslateRunScope;
	runScopeIds: readonly string[];
	/** Cache identity backing `items`; completed blocks reuse it on retries. */
	cacheKey: LayoutTranslateCacheKey | null;
	/** A completion / retranslate ran and some blocks still have no translation. */
	partialCompletionFailed: boolean;
	/** True while a full retranslation runs in the background over retained `items`. */
	retranslating?: boolean;
	/** 0–1 translation progress of the active background retranslation. */
	retranslateProgress?: number | null;
	/** Page counts of the active background retranslation. */
	retranslatePages?: { done: number; total: number } | null;
	layoutWarnings: LayoutCompletenessWarning[];
	layoutPageCount: number | null;
};

export const EMPTY_LAYOUT_TRANSLATE_JOB: LayoutTranslateJobState = {
	status: "idle",
	items: [],
	scope: "none",
	fromCache: false,
	runScope: "initial",
	runScopeIds: [],
	cacheKey: null,
	partialCompletionFailed: false,
	retranslating: false,
	retranslateProgress: null,
	retranslatePages: null,
	layoutWarnings: [],
	layoutPageCount: null,
};

export type ComparisonTranslation = {
	job: LayoutTranslateJobState;
	output: Uint8Array | null;
};

export const comparisonTranslationsStore = createStore<
	Record<string, ComparisonTranslation>
>(() => ({}));

export function publishComparisonTranslation(
	viewId: string,
	entry: ComparisonTranslation,
): void {
	comparisonTranslationsStore.setState({
		[viewId]: entry,
	});
}

export function clearComparisonTranslation(viewId: string): void {
	comparisonTranslationsStore.setState((sources) => {
		if (!(viewId in sources)) return sources;
		const next = { ...sources };
		delete next[viewId];
		return next;
	}, true);
}

/** Drop all cached reflow PDF snapshots on vault switch. */
export function clearAllComparisonTranslations(): void {
	if (Object.keys(comparisonTranslationsStore.getState()).length === 0) return;
	comparisonTranslationsStore.setState({}, true);
}
