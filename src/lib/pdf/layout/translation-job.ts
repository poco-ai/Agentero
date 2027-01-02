/** Shared document execution: local prepared items, Host snapshots across windows. */
import { commands, type JobSnapshot, type Json } from "@/generated/bindings";
import { matchesVault, sameRelPaperPath } from "@/lib/core/path";
import {
	isTerminalJobState,
	jobSnapshot,
	jobsReady,
	subscribeLiveJobs,
} from "@/lib/jobs/job-store";
import type { TaskReportArgs } from "@/lib/jobs/tasks";
import type { LayoutCompletenessWarning } from "@/lib/pdf/layout/completeness";
import type { LayoutTranslateCacheKey } from "@/lib/pdf/layout/layout-translate";
import type { LayoutTranslateItem } from "@/lib/pdf/layout/types";
import { callCommand } from "@/lib/platform/ipc";
import { isTauri } from "@/lib/platform/tauri";

export type TranslationRetranslateMeta = {
	retranslating?: boolean;
	/** 0–1 translation progress of the active background retranslation. */
	retranslateProgress?: number | null;
	retranslatePages?: { done: number; total: number } | null;
};

export type TranslationSnapshot = {
	cacheKey: LayoutTranslateCacheKey;
	items: LayoutTranslateItem[];
	revision: number;
	fromCache?: boolean;
	cacheOnly?: boolean;
	layoutWarnings?: LayoutCompletenessWarning[];
	layoutPageCount?: number | null;
} & TranslationRetranslateMeta;

/**
 * Compact progress metadata sent over Host `job_report` IPC. Never carries the
 * full `items[]` array, preventing O(N^2) serialization churn on every batch
 * flush. Same-window viewers read full items + reflow IR directly from the
 * in-memory store; cross-window viewers reload the persisted sidecar when
 * `completedCount` or terminal state advances.
 */
export type TranslationWireMeta = {
	cacheKey: LayoutTranslateCacheKey;
	revision: number;
	completedCount: number;
	totalCount: number;
	targetLang: string;
	fromCache?: boolean;
	cacheOnly?: boolean;
	layoutWarnings?: LayoutCompletenessWarning[];
	layoutPageCount?: number | null;
} & TranslationRetranslateMeta;

const MAX_RETAINED_SNAPSHOTS = 2;
/**
 * Async terminal `job:changed` events arrive shortly after `publisher.dispose()`;
 * expire retained snapshots promptly so settled papers (with full reflow IR)
 * do not stay pinned in WebContent memory after jobs finish and tabs close.
 */
const RETAINED_SNAPSHOT_TTL_MS = 15_000;
const localSnapshots = new Map<string, TranslationSnapshot>();
/**
 * Bounded FIFO of recently settled executor snapshots so an async terminal
 * `job:changed` delivered right after `publisher.dispose()` still resolves
 * the exact final `items[]` + reflow IR in the same window without a race.
 */
const retainedSnapshots = new Map<string, TranslationSnapshot>();
const retainedTimers = new Map<string, ReturnType<typeof setTimeout>>();
const listeners = new Set<
	(jobId: string, snapshot: TranslationSnapshot) => void
>();

function deleteRetainedSnapshot(jobId: string): void {
	const timer = retainedTimers.get(jobId);
	if (timer !== undefined) {
		clearTimeout(timer);
		retainedTimers.delete(jobId);
	}
	retainedSnapshots.delete(jobId);
}

/** Drop all settled translation snapshots (e.g. on vault switch). */
export function clearRetainedTranslationSnapshots(): void {
	for (const timer of retainedTimers.values()) clearTimeout(timer);
	retainedTimers.clear();
	retainedSnapshots.clear();
}

function getLocalSnapshot(jobId: string): TranslationSnapshot | undefined {
	return localSnapshots.get(jobId) ?? retainedSnapshots.get(jobId);
}

function retainLocalSnapshot(jobId: string): void {
	const snapshot = localSnapshots.get(jobId);
	localSnapshots.delete(jobId);
	if (!snapshot) return;
	deleteRetainedSnapshot(jobId);
	retainedSnapshots.set(jobId, snapshot);
	const timer = setTimeout(() => {
		retainedTimers.delete(jobId);
		retainedSnapshots.delete(jobId);
	}, RETAINED_SNAPSHOT_TTL_MS);
	retainedTimers.set(jobId, timer);
	while (retainedSnapshots.size > MAX_RETAINED_SNAPSHOTS) {
		const oldest = retainedSnapshots.keys().next().value;
		if (oldest === undefined) break;
		deleteRetainedSnapshot(oldest);
	}
}

export function translationWireMeta(
	job: JobSnapshot,
): TranslationWireMeta | null {
	const wire = (
		job.params as { layoutTranslate?: Record<string, unknown> } | null
	)?.layoutTranslate;
	if (
		!wire ||
		typeof wire !== "object" ||
		typeof wire.revision !== "number" ||
		!wire.cacheKey ||
		typeof wire.cacheKey !== "object"
	) {
		return null;
	}
	const items = Array.isArray(wire.items)
		? (wire.items as LayoutTranslateItem[])
		: null;
	const completedCount =
		typeof wire.completedCount === "number"
			? wire.completedCount
			: items
				? items.filter(
						(item) =>
							item.status === "done" && Boolean(item.translated?.trim()),
					).length
				: 0;
	const totalCount =
		typeof wire.totalCount === "number"
			? wire.totalCount
			: items
				? items.length
				: 0;
	const cacheKey = wire.cacheKey as LayoutTranslateCacheKey;
	return {
		cacheKey,
		revision: wire.revision,
		completedCount,
		totalCount,
		targetLang:
			typeof wire.targetLang === "string"
				? wire.targetLang
				: cacheKey.targetLang,
		fromCache: typeof wire.fromCache === "boolean" ? wire.fromCache : undefined,
		cacheOnly: typeof wire.cacheOnly === "boolean" ? wire.cacheOnly : undefined,
		layoutWarnings: Array.isArray(wire.layoutWarnings)
			? (wire.layoutWarnings as LayoutCompletenessWarning[])
			: undefined,
		layoutPageCount:
			typeof wire.layoutPageCount === "number" || wire.layoutPageCount === null
				? (wire.layoutPageCount as number | null)
				: undefined,
		retranslating:
			typeof wire.retranslating === "boolean" ? wire.retranslating : undefined,
		retranslateProgress:
			typeof wire.retranslateProgress === "number" ||
			wire.retranslateProgress === null
				? (wire.retranslateProgress as number | null)
				: undefined,
		retranslatePages:
			wire.retranslatePages &&
			typeof wire.retranslatePages === "object" &&
			"done" in wire.retranslatePages &&
			"total" in wire.retranslatePages &&
			typeof wire.retranslatePages.done === "number" &&
			typeof wire.retranslatePages.total === "number"
				? {
						done: wire.retranslatePages.done,
						total: wire.retranslatePages.total,
					}
				: wire.retranslatePages === null
					? null
					: undefined,
	};
}

export function translationSnapshot(
	job: JobSnapshot,
): TranslationSnapshot | null {
	const raw = (
		job.params as { layoutTranslate?: Partial<TranslationSnapshot> } | null
	)?.layoutTranslate;
	const wire =
		raw && Array.isArray(raw.items) && raw.cacheKey
			? (raw as TranslationSnapshot)
			: null;
	const local = getLocalSnapshot(job.id);
	return local && local.revision >= (wire?.revision ?? 0)
		? local
		: (wire ?? null);
}

/**
 * Keep full items + character IR in the in-memory live store for same-window
 * streaming, and send only compact progress metadata over Host IPC.
 */
export function createTranslationPublisher(
	report: (args: TaskReportArgs) => Promise<void>,
	jobId: string,
) {
	let revision = 0;
	let fromCache: boolean | undefined;
	let cacheOnly: boolean | undefined;
	let layoutWarnings: LayoutCompletenessWarning[] | undefined;
	let layoutPageCount: number | null | undefined;
	let pending: TranslationSnapshot | null = null;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let tail = Promise.resolve();
	const flush = () => {
		if (timer) clearTimeout(timer);
		timer = undefined;
		const snapshot = pending;
		pending = null;
		if (snapshot) {
			let completedCount = 0;
			for (const item of snapshot.items) {
				if (item.status === "done" && item.translated?.trim()) {
					completedCount += 1;
				}
			}
			const meta: TranslationWireMeta = {
				cacheKey: snapshot.cacheKey,
				revision: snapshot.revision,
				completedCount,
				totalCount: snapshot.items.length,
				targetLang: snapshot.cacheKey.targetLang,
				fromCache: snapshot.fromCache,
				cacheOnly: snapshot.cacheOnly,
				layoutWarnings: snapshot.layoutWarnings,
				layoutPageCount: snapshot.layoutPageCount,
				retranslating: snapshot.retranslating,
				retranslateProgress: snapshot.retranslateProgress,
				retranslatePages: snapshot.retranslatePages,
			};
			tail = tail.then(() =>
				report({
					params: {
						layoutTranslate: meta,
					} as unknown as Json,
				}),
			);
		}
		return tail;
	};
	return {
		publish(
			cacheKey: LayoutTranslateCacheKey,
			items: LayoutTranslateItem[],
			layout?: {
				warnings: LayoutCompletenessWarning[];
				pageCount: number | null;
			},
			retranslate?: TranslationRetranslateMeta,
		) {
			if (layout) {
				layoutWarnings = layout.warnings;
				layoutPageCount = layout.pageCount;
			}
			fromCache ??= items.some((item) => Boolean(item.translated?.trim()));
			cacheOnly ??= items.every(
				(item) => item.status === "done" && Boolean(item.translated?.trim()),
			);
			const snapshot: TranslationSnapshot = {
				cacheKey,
				items,
				revision: ++revision,
				fromCache: retranslate?.retranslating ? true : fromCache,
				cacheOnly: retranslate?.retranslating ? false : cacheOnly,
				layoutWarnings,
				layoutPageCount,
				retranslating: retranslate?.retranslating,
				retranslateProgress: retranslate?.retranslateProgress,
				retranslatePages: retranslate?.retranslatePages,
			};
			deleteRetainedSnapshot(jobId);
			localSnapshots.set(jobId, snapshot);
			for (const listener of listeners) listener(jobId, snapshot);
			pending = snapshot;
			timer ??= setTimeout(() => {
				void flush();
			}, 100);
		},
		flush,
		dispose() {
			if (timer) clearTimeout(timer);
			timer = undefined;
			pending = null;
			retainLocalSnapshot(jobId);
		},
	};
}

/** Listen before querying/enqueueing, so a fast job cannot finish between them. */
export async function observePaperTranslation(options: {
	vaultPath: string;
	paperPath: string;
	start: boolean;
	force?: boolean;
	forceLayout?: boolean;
	/** Gap-fill from the partial-translation action. Omitted for a full run. */
	purpose?: "complete";
	signal: AbortSignal;
	onUpdate: (job: JobSnapshot, snapshot: TranslationSnapshot | null) => void;
	onJob?: (jobId: string) => void;
}): Promise<{ jobId: string; dispose: () => void } | null> {
	if (!isTauri()) return null;
	let jobId: string | null = null;
	let current: JobSnapshot | null = null;
	const seen = new Map<string, JobSnapshot>();
	const matches = (job: JobSnapshot) =>
		job.kind === "layoutTranslate" &&
		sameRelPaperPath(job.paperPath, options.paperPath) &&
		matchesVault(options.vaultPath, job.vaultPath, job.vaultId);
	const accept = (job: JobSnapshot) => {
		if (!matches(job) || options.signal.aborted) return;
		seen.set(job.id, job);
		if (job.id !== jobId) return;
		current = job;
		seen.clear();
		options.onUpdate(job, translationSnapshot(job));
	};
	const localListener = (id: string, snapshot: TranslationSnapshot) => {
		if (current && id === jobId && !options.signal.aborted)
			options.onUpdate(current, snapshot);
	};
	listeners.add(localListener);
	let off: (() => void) | undefined;
	const dispose = () => {
		off?.();
		listeners.delete(localListener);
		options.signal.removeEventListener("abort", dispose);
	};
	options.signal.addEventListener("abort", dispose, { once: true });
	try {
		off = subscribeLiveJobs(accept);
		await jobsReady();
		if (options.signal.aborted) {
			dispose();
			return null;
		}
		const job = options.start
			? await callCommand(() =>
					commands.jobLayoutTranslateEnqueue({
						vaultPath: options.vaultPath,
						path: options.paperPath,
						lane: "focus",
						force: options.force ?? false,
						forceLayout: options.forceLayout ?? false,
						purpose: options.purpose ?? null,
					}),
				)
			: (
					await callCommand(() =>
						commands.jobList({
							vaultPath: options.vaultPath,
							path: options.paperPath,
						}),
					)
				).find(
					(job) =>
						job.kind === "layoutTranslate" &&
						(job.state === "queued" || job.state === "running"),
				);
		if (!job) {
			dispose();
			return null;
		}
		options.onJob?.(job.id);
		if (options.signal.aborted) {
			dispose();
			return null;
		}
		jobId = job.id;
		accept(
			isTerminalJobState(job.state)
				? job
				: (seen.get(job.id) ?? jobSnapshot(job.id) ?? job),
		);
		return { jobId, dispose };
	} catch (error) {
		dispose();
		if (options.signal.aborted) return null;
		throw error;
	}
}
