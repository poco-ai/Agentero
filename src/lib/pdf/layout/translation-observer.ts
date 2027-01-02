/** One viewer's subscription. Aborting detaches the viewer. Only explicit
 * cancellation stops the host job, including an enqueue still in flight. */
import type { JobSnapshot } from "@/generated/bindings";
import { matchesVault, sameRelPaperPath } from "@/lib/core/path";
import {
	type BackgroundTask,
	backgroundTasksStore,
} from "@/lib/jobs/background-tasks";
import { isTerminalJobState } from "@/lib/jobs/job-store";
import { cancelTask } from "@/lib/jobs/tasks";
import {
	applyLayoutTranslateSidecar,
	buildLayoutDocumentResult,
	currentLayoutTranslateCacheKey,
	hydrateLayoutTranslateItems,
	type LayoutTranslateItem,
	layoutAnalysisStore,
	layoutSentenceScope,
	layoutSidecarBlocksAnalysis,
	layoutTranslateSidecarCacheKey,
	listTranslatableLayoutRegions,
	mergeCaptionsIntoHosts,
	normalizeLayoutPaperKey,
	type PdfLayoutRegion,
	readLayoutSidecar,
	readLayoutTranslateSidecar,
	sameLayoutTranslateCacheKey,
	setLayoutDocumentResult,
	toLayoutTranslateItems,
} from "@/lib/pdf/layout";
import {
	layoutSidecarNeedsTextLayer,
	subscribeLayoutSidecarWrite,
} from "@/lib/pdf/layout/io";
import {
	observePaperTranslation,
	type TranslationSnapshot,
	type TranslationWireMeta,
} from "@/lib/pdf/layout/translation-job";
import type { LayoutTranslateJobState } from "./comparison-translations-store";
import {
	layoutTranslateScopeIds,
	readCompactTranslationWireMeta,
	reuseCompletedTranslateItems,
	sameLayoutTranslateCacheIdentity,
} from "./translation-coordinator";
import {
	isInsidePreservedRegion,
	preservedLayoutRegions,
} from "./translation-exclusions";

type TranslationObserverOptions = {
	vaultPath: string;
	paperRelPath: string;
	paperAbsPath: string;
	start: boolean;
	force: boolean;
	forceLayout: boolean;
	complete: boolean;
	signal: AbortSignal;
	layoutRawRegions: PdfLayoutRegion[] | null;
	prepareReflow: (
		seed: LayoutTranslateItem[],
		signal: AbortSignal,
	) => Promise<LayoutTranslateItem[]>;
	onStatus: (job: JobSnapshot) => void;
	onMetadata: (job: JobSnapshot, meta?: TranslationWireMeta) => void;
	onSnapshot: (
		job: JobSnapshot,
		snapshot: TranslationSnapshot,
		prepared: LayoutTranslateItem[],
	) => void;
	onError: (error: unknown) => void;
};

export function observeDocumentTranslation(
	options: TranslationObserverOptions,
) {
	const { signal, paperAbsPath, prepareReflow } = options;
	let jobId: string | null = null;
	let cancelled = false;
	let prepared: LayoutTranslateItem[] = [];
	let preparing = false;
	let latest: { job: JobSnapshot; snapshot: TranslationSnapshot } | null = null;
	let lastCompleted = -1;
	let reading = false;
	let pending: { job: JobSnapshot; meta: TranslationWireMeta } | null = null;
	let revision = 0;

	// Only one read in flight. A local snapshot supersedes any queued disk read.
	async function reload() {
		if (reading) return;
		reading = true;
		try {
			while (pending && !signal.aborted) {
				const { job, meta } = pending;
				pending = null;
				const ticket = revision;
				try {
					if (!prepared.length) {
						const raw =
							options.layoutRawRegions ??
							(await readLayoutSidecar(paperAbsPath))?.regions ??
							[];
						if (signal.aborted || ticket !== revision) continue;
						const seed = toLayoutTranslateItems(
							listTranslatableLayoutRegions(raw),
						);
						if (seed.length) {
							const next = await prepareReflow(seed, signal).catch(() => seed);
							if (signal.aborted || ticket !== revision) continue;
							prepared = next;
						}
					}
					const sidecar = await readLayoutTranslateSidecar(
						paperAbsPath,
						meta.cacheKey,
						{ matchLanguageOnly: true },
					);
					if (signal.aborted || ticket !== revision) continue;
					const { items } = hydrateLayoutTranslateItems(prepared, sidecar, {
						requireReflowSentencePairs: true,
					});
					const sidecarKey = sidecar?.source
						? layoutTranslateSidecarCacheKey(sidecar)
						: meta.cacheKey;
					const resolvedKey = sameLayoutTranslateCacheKey(
						sidecarKey,
						meta.cacheKey,
					)
						? meta.cacheKey
						: sidecarKey;
					lastCompleted = Math.max(lastCompleted, meta.completedCount);
					options.onSnapshot(
						job,
						{ ...meta, cacheKey: resolvedKey, items },
						prepared,
					);
				} catch (error) {
					if (signal.aborted || ticket !== revision) continue;
					options.onMetadata(job);
					options.onError(error);
				}
			}
		} finally {
			reading = false;
		}
	}

	async function prepare(items: LayoutTranslateItem[]) {
		preparing = true;
		try {
			const next = await prepareReflow(items, signal);
			if (!prepared.length) prepared = next;
		} catch (error) {
			if (signal.aborted) return;
			if (!prepared.length) prepared = items;
			options.onError(error);
		} finally {
			preparing = false;
		}
		if (!signal.aborted && latest)
			options.onSnapshot(latest.job, latest.snapshot, prepared);
	}

	const attached = observePaperTranslation({
		vaultPath: options.vaultPath,
		paperPath: options.paperRelPath,
		start: options.start,
		force: options.force,
		forceLayout: options.forceLayout,
		purpose: options.complete ? "complete" : undefined,
		signal,
		onJob(id) {
			jobId = id;
			if (cancelled) cancelTask(id);
		},
		onUpdate(job, snapshot) {
			if (signal.aborted) return;
			jobId = job.id;
			options.onStatus(job);
			revision++;
			pending = null;
			if (!snapshot) {
				latest = null;
				const meta = readCompactTranslationWireMeta(job);
				if (
					meta?.retranslating &&
					!isTerminalJobState(job.state) &&
					lastCompleted >= 0 &&
					prepared.length > 0
				) {
					options.onMetadata(job, meta);
				} else if (
					meta &&
					(isTerminalJobState(job.state) ||
						meta.completedCount > lastCompleted ||
						meta.retranslating)
				) {
					pending = { job, meta };
					void reload();
				} else options.onMetadata(job, meta ?? undefined);
				return;
			}
			latest = { job, snapshot };
			if (snapshot.items.some((item) => item.reflow)) prepared = snapshot.items;
			if (prepared.length) options.onSnapshot(job, snapshot, prepared);
			else if (!preparing) void prepare(snapshot.items);
		},
	}).then((subscription) => {
		if (!subscription) return false;
		jobId = subscription.jobId;
		return true;
	});

	return {
		attached,
		cancel() {
			if (cancelled) return;
			cancelled = true;
			if (jobId) cancelTask(jobId);
		},
	};
}

export function watchLayoutSidecar(
	docId: string,
	paperAbsPath: string,
	onEmpty: () => void,
) {
	let cancelled = false;
	let ticket = 0;
	const load = async () => {
		const currentTicket = ++ticket;
		const cached = await readLayoutSidecar(paperAbsPath);
		if (cancelled || currentTicket !== ticket || !cached) return;
		if (layoutSidecarNeedsTextLayer(cached)) return;
		if (!cached.regions.length) {
			if (layoutSidecarBlocksAnalysis(false, cached)) onEmpty();
			return;
		}
		setLayoutDocumentResult(
			buildLayoutDocumentResult(
				docId,
				mergeCaptionsIntoHosts(cached.regions),
				cached.regions,
			),
		);
	};
	const unsubscribe = subscribeLayoutSidecarWrite((path) => {
		if (normalizeLayoutPaperKey(path) === normalizeLayoutPaperKey(paperAbsPath))
			void load();
	});
	void load();
	return () => {
		cancelled = true;
		unsubscribe();
	};
}

function matchesVaultPaperTask(
	task: BackgroundTask,
	vault: string | null | undefined,
	paper: string | null | undefined,
) {
	return (
		sameRelPaperPath(task.paperPath, paper) &&
		(!task.jobScope ||
			matchesVault(
				vault ?? null,
				task.jobScope.vaultId,
				task.jobScope.vaultPath,
			))
	);
}

export function matchesLayoutTask(
	task: BackgroundTask,
	vault: string | null | undefined,
	paper: string | null | undefined,
) {
	return (
		(task.kind === "layoutAnalyze" || task.kind === "layoutRun") &&
		matchesVaultPaperTask(task, vault, paper)
	);
}

export function matchesLayoutTranslateTask(
	task: BackgroundTask,
	vault: string | null | undefined,
	paper: string | null | undefined,
) {
	return (
		task.kind === "layoutTranslate" && matchesVaultPaperTask(task, vault, paper)
	);
}

export function watchLayoutFailure(
	docId: string,
	paperAbsPath: string | null | undefined,
	paperRelPath: string | null | undefined,
	vaultPath: string | null | undefined,
	onFailure: () => void,
) {
	let disposed = false;
	const fail = () => {
		if (disposed) return;
		disposed = true;
		onFailure();
	};
	const tracked = new Set<string>();
	const scanTasks = () => {
		for (const task of backgroundTasksStore.getState().tasks) {
			if (!matchesLayoutTask(task, vaultPath, paperRelPath)) continue;
			if (task.status === "queued" || task.status === "running") {
				tracked.add(task.id);
				continue;
			}
			if (
				tracked.has(task.id) &&
				(task.status === "failed" || task.status === "cancelled")
			) {
				fail();
				return;
			}
		}
	};
	const unsubTasks = backgroundTasksStore.subscribe(scanTasks);
	const unsubUi = layoutAnalysisStore.subscribe((s) => {
		if (s.ui.stage !== "error" && s.ui.stage !== "cancelled") return;
		const activeId = s.activeDocumentId;
		const sameView =
			activeId != null &&
			layoutSentenceScope(activeId) === layoutSentenceScope(docId);
		const activePaper = s.activePaperAbsPath;
		const samePaper =
			activePaper != null &&
			paperAbsPath != null &&
			normalizeLayoutPaperKey(activePaper) ===
				normalizeLayoutPaperKey(paperAbsPath);
		if (!sameView && !samePaper) return;
		fail();
	});
	scanTasks();
	return () => {
		disposed = true;
		unsubTasks();
		unsubUi();
	};
}

/** Restore a local comparison pane. Seed cached text first, then reconcile
 * the page regions against the prepared reflow output. */
export async function restoreTranslationPane(options: {
	paperAbsPath: string;
	layoutRawRegions: PdfLayoutRegion[] | null;
	prepareReflow: (
		seed: LayoutTranslateItem[],
		signal: AbortSignal,
		raw: PdfLayoutRegion[],
	) => Promise<LayoutTranslateItem[]>;
	signal: AbortSignal;
	current: () => LayoutTranslateJobState;
	isStale: () => boolean;
	onMiss: () => void;
	onResult: (patch: Partial<LayoutTranslateJobState>, ready: boolean) => void;
}) {
	const { paperAbsPath, layoutRawRegions, prepareReflow, isStale } = options;
	const cacheKey = currentLayoutTranslateCacheKey();

	const sidecar = await readLayoutTranslateSidecar(paperAbsPath, cacheKey, {
		matchLanguageOnly: true,
	});
	if (isStale() || !sidecar?.items.length) return;
	const sidecarKey = sidecar.source
		? layoutTranslateSidecarCacheKey(sidecar)
		: cacheKey;
	const resolvedKey = sameLayoutTranslateCacheKey(sidecarKey, cacheKey)
		? cacheKey
		: sidecarKey;
	const savedLayout = await readLayoutSidecar(paperAbsPath);
	if (isStale()) return;
	let raw = layoutRawRegions;
	if (!raw?.length) {
		if (!savedLayout?.regions.length) return;
		raw = savedLayout.regions;
	}
	const preserved = preservedLayoutRegions(raw);
	const seededItems = sidecar.items
		.filter((item) => !isInsidePreservedRegion(item, raw, preserved))
		.map((item) => ({
			...item,
			status: "done" as const,
		}));
	if (options.current().items.length === 0) {
		options.onResult(
			{
				status: "done",
				scope: "document",
				reflowPageOnly: false,
				fromCache: true,
				runScope: "initial",
				runScopeIds: seededItems.map((item) => item.id),
				items: seededItems,
				cacheKey: resolvedKey,
				partialCompletionFailed: false,
				layoutWarnings: savedLayout?.source.completeness?.warnings ?? [],
				layoutPageCount: savedLayout?.source.completeness?.pageCount ?? null,
			},
			false,
		);
	}
	const seed = toLayoutTranslateItems(listTranslatableLayoutRegions(raw));
	const prepared = await prepareReflow(seed, options.signal, raw);
	if (isStale()) return;
	const cachedItems = applyLayoutTranslateSidecar(prepared, sidecar, {
		requireReflowSentencePairs: true,
	});
	const current = options.current();
	const hydration = hydrateLayoutTranslateItems(
		sameLayoutTranslateCacheIdentity(current.cacheKey, cacheKey)
			? reuseCompletedTranslateItems(cachedItems, current.items)
			: cachedItems,
		null,
	);
	if (!hydration.fromCache) {
		options.onMiss();
		return;
	}
	if (isStale() || options.current().status === "running") return;

	options.onResult(
		{
			status: hydration.pendingRequired > 0 ? "partial" : "done",
			items: hydration.items,
			scope: "document",
			reflowPageOnly: false,
			fromCache: true,
			runScope: "initial",
			runScopeIds: layoutTranslateScopeIds(
				hydration.items,
				hydration.pendingRequired > 0,
			),
			cacheKey: resolvedKey,
			partialCompletionFailed: false,
			layoutWarnings: savedLayout?.source.completeness?.warnings ?? [],
			layoutPageCount: savedLayout?.source.completeness?.pageCount ?? null,
		},
		true,
	);
}
