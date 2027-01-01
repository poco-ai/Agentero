/**
 * Renderer executors for library-scope jobs: citing scan, bibliography
 * import/export, and bulk metadata refresh. Terminal state is reported once,
 * so handlers just do the work and throw on failure.
 */

import type { ExportSelection } from "@/generated/bindings";
import i18n from "@/i18n";
import { errorText } from "@/lib/core/error";
import { matchesVault } from "@/lib/core/path";
import { mapLimit } from "@/lib/core/utils";
import { BackgroundTaskCancelledError } from "@/lib/jobs/background-tasks";
import {
	registerTaskHandler,
	reportTaskPhase,
	type TaskExecutorContext,
	type TaskHandlerOutcome,
	TaskResultError,
	throwIfTaskCancelled,
} from "@/lib/jobs/tasks";
import {
	flushCommittedLibraryList,
	noteCommittedLibraryList,
} from "@/lib/lifecycle/refresh-port";
import {
	exportLibraryToFile,
	importLibraryFromFile,
	refreshPaperCitations,
	resolveIdentifierMetadata,
	syncPublication,
	updatePaperMeta,
} from "@/lib/paper/api";
import { scheduleSilentCitationBackfillAllMissing } from "@/lib/paper/citation-backfill";
import {
	currentLookupParentDir,
	resolvedMetaPatch,
} from "@/lib/paper/library-actions";
import { refreshLibrary } from "@/lib/paper/library-store";
import { libraryCitingScan } from "@/lib/paper/refs";
import { logger } from "@/lib/platform/logger";
import { notifyWarning } from "@/lib/platform/notify";
import { getVaultPath, refreshTree } from "@/lib/vault/store";

/** Register the library-scope executors (before `startTaskRuntime`). */
export function registerLibraryTaskExecutors(): void {
	registerTaskHandler("citingScan", runCitingScanJob);
	registerTaskHandler("libraryIo", runLibraryIoJob);
	registerTaskHandler("metadataRefresh", runMetadataRefreshJob);
}

async function runCitingScanJob(
	ctx: TaskExecutorContext,
): Promise<TaskHandlerOutcome> {
	await reportTaskPhase(ctx, i18n.t("app:tasks.citingScanPhaseMeta"));
	// The Host routes the per-seed counter to the job id and polls it for
	// cancellation (bridged from the job's cancel token). Completion emits a
	// job event that refreshes the Timeline graph from `.agentero/citing-scan.json`.
	const result = await libraryCitingScan(ctx.vaultPath, { taskId: ctx.jobId });
	if (result.cancelled) throw new BackgroundTaskCancelledError();
	await reportTaskPhase(
		ctx,
		i18n.t("sidebar:papersLibrary.citingScanDone", {
			count: result.candidates.length,
		}),
	);
	return {
		result: {
			generated_at: result.generatedAt,
			since_date: result.sinceDate,
			seeds_total: result.seedsTotal,
			seeds_fetched: result.seedsFetched,
			raw_citing: result.rawCiting,
			after_filters: result.afterFilters,
			gate_passed: result.gatePassed,
			candidate_count: result.candidates.length,
			report: ".agentero/citing-scan.json",
			messages: (result.messages ?? [])
				.slice(0, 10)
				.map((m) => m.slice(0, 300)),
		},
	};
}

/** Wire guard for the export job's `selection` param (JSON job params). */
function parseExportSelection(raw: unknown): ExportSelection | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const kind = (raw as { kind?: unknown }).kind;
	if (kind === "all") return { kind: "all" };
	if (kind === "folder") {
		const { path, recursive } = raw as {
			path?: unknown;
			recursive?: unknown;
		};
		if (typeof path === "string" && path.trim()) {
			return { kind: "folder", path, recursive: recursive !== false };
		}
		return undefined;
	}
	if (kind === "paths") {
		const paths = (raw as { paths?: unknown }).paths;
		if (Array.isArray(paths) && paths.every((p) => typeof p === "string")) {
			return { kind: "paths", paths };
		}
	}
	return undefined;
}

async function runLibraryIoJob(ctx: TaskExecutorContext): Promise<void> {
	const params =
		ctx.params && typeof ctx.params === "object"
			? (ctx.params as { op?: unknown; parentDir?: unknown })
			: null;
	const op = params?.op;
	if (op === "export") {
		const { format, style, selection } = ctx.params as {
			format?: unknown;
			style?: unknown;
			selection?: unknown;
		};
		// A dismissed save dialog resolves to null: soft cancel, job succeeds.
		await exportLibraryToFile({
			vaultPath: ctx.vaultPath,
			format: typeof format === "string" ? format : "bibtex",
			style: typeof style === "string" ? style : undefined,
			selection: parseExportSelection(selection),
		});
		return;
	}
	if (op === "import") {
		const r = await importLibraryFromFile({
			vaultPath: ctx.vaultPath,
			parentDir:
				typeof params?.parentDir === "string"
					? params.parentDir
					: currentLookupParentDir(),
		});
		if (!r) return;
		await reportTaskPhase(
			ctx,
			i18n.t("sidebar:papersLibrary.importDone", { count: r.imported }),
		);
		const activeVault = getVaultPath();
		if (activeVault && matchesVault(activeVault, ctx.vaultPath)) {
			await refreshTree(activeVault);
			await refreshLibrary();
			if (r.imported > 0) {
				scheduleSilentCitationBackfillAllMissing(activeVault);
			}
		}
		if (r.errors.length) {
			notifyWarning(
				`${i18n.t("sidebar:papersLibrary.importDone", { count: r.imported })}; ${r.errors.slice(0, 2).join("; ")}`,
			);
		}
		return;
	}
	throw new Error(`unknown library op: ${JSON.stringify(ctx.params)}`);
}

type RefreshTarget = { path: string; query: string };

function metadataRefreshTargets(params: unknown): RefreshTarget[] {
	const raw =
		params && typeof params === "object"
			? (params as { papers?: unknown }).papers
			: undefined;
	if (!Array.isArray(raw)) return [];
	return raw.flatMap((item) => {
		if (!item || typeof item !== "object") return [];
		const { path, query } = item as { path?: unknown; query?: unknown };
		return typeof path === "string" && typeof query === "string" && query
			? [{ path, query }]
			: [];
	});
}

/** All paper paths in scope, including papers with no metadata query. */
function metadataSyncPaths(params: unknown): string[] {
	const raw =
		params && typeof params === "object"
			? (params as { syncPaths?: unknown }).syncPaths
			: undefined;
	if (!Array.isArray(raw)) return [];
	return raw.filter(
		(path): path is string =>
			typeof path === "string" && path.trim().length > 0,
	);
}

function metadataRefreshMode(params: unknown): string | undefined {
	if (!params || typeof params !== "object") return undefined;
	const mode = (params as { mode?: unknown }).mode;
	return typeof mode === "string" ? mode : undefined;
}

const CITATION_CHUNK_SIZE = 50;

async function runCitationRefreshJob(
	ctx: TaskExecutorContext,
	syncPaths: string[],
): Promise<TaskHandlerOutcome | undefined> {
	if (!syncPaths.length) return undefined;
	const stats = { updated: 0, unchanged: 0, empty: 0, failed: 0, processed: 0 };
	const failures: Array<{ path: string; reason: string }> = [];
	const total = syncPaths.length;
	const reportStats = () =>
		ctx
			.report({
				progress: Math.round((stats.processed / total) * 100),
				phase: i18n.t("sidebar:papersLibrary.refreshCitationsTaskDetail", {
					current: stats.processed,
					total,
					updated: stats.updated,
					failed: stats.failed,
					empty: stats.empty,
				}),
			})
			.catch((error) => {
				logger.warn("citation refresh report failed", {
					jobId: ctx.jobId,
					error: errorText(error),
				});
			});
	await reportStats();
	for (let i = 0; i < syncPaths.length; i += CITATION_CHUNK_SIZE) {
		throwIfTaskCancelled(ctx);
		const chunk = syncPaths.slice(i, i + CITATION_CHUNK_SIZE);
		const report = await refreshPaperCitations(ctx.vaultPath, chunk, {
			onlyMissing: false,
		});
		stats.updated += report.updated;
		stats.unchanged += report.unchanged;
		for (const path of report.failedPaths) {
			if (failures.length >= 50) break;
			failures.push({ path, reason: "Upstream citation lookup failed" });
		}
		stats.empty += report.empty;
		stats.failed += report.failed;
		stats.processed = Math.min(total, i + chunk.length);
		if (report.updated > 0) {
			if (matchesVault(getVaultPath(), ctx.vaultPath))
				noteCommittedLibraryList();
		}
		await reportStats();
	}
	await flushCommittedLibraryList(ctx.vaultPath);
	throwIfTaskCancelled(ctx);
	const summary = {
		total,
		processed: stats.processed,
		updated: stats.updated,
		unchanged: stats.unchanged,
		empty: stats.empty,
		failed: stats.failed,
		failures,
	};
	if (stats.failed > 0) {
		throw new TaskResultError(
			i18n.t("sidebar:papersLibrary.refreshCitationsPartial", {
				updated: stats.updated,
				failed: stats.failed,
				empty: stats.empty,
			}),
			summary,
		);
	}
	return { result: summary };
}

async function runMetadataRefreshJob(
	ctx: TaskExecutorContext,
): Promise<TaskHandlerOutcome | undefined> {
	const syncPaths = metadataSyncPaths(ctx.params);
	if (metadataRefreshMode(ctx.params) === "citations") {
		return runCitationRefreshJob(ctx, syncPaths);
	}
	const papers = metadataRefreshTargets(ctx.params);
	if (!papers.length && !syncPaths.length) return undefined;
	const stats = { updated: 0, empty: 0, failed: 0, processed: 0 };
	const failures: Array<{ path: string; reason: string }> = [];
	const maxMetadataProgress = syncPaths.length ? 90 : 100;
	const reportStats = (): Promise<void> =>
		ctx
			.report({
				progress: papers.length
					? Math.round((stats.processed / papers.length) * maxMetadataProgress)
					: 90,
				phase: i18n.t("sidebar:papersLibrary.refreshMetadataTaskDetail", {
					current: stats.processed,
					total: papers.length,
					updated: stats.updated,
					failed: stats.failed,
					empty: stats.empty,
				}),
			})
			.catch((error) => {
				logger.warn("metadata refresh report failed", {
					jobId: ctx.jobId,
					error: errorText(error),
				});
			});
	await reportStats();
	// Concurrency 3 to stay polite with metadata providers.
	await mapLimit(papers, 3, async (paper) => {
		if (ctx.signal.aborted) return;
		try {
			const meta = await resolveIdentifierMetadata(paper.query);
			if (ctx.signal.aborted) return;
			const patch = resolvedMetaPatch(meta);
			if (Object.keys(patch).length > 0 && paper.path) {
				await updatePaperMeta(ctx.vaultPath, paper.path, patch);
				stats.updated++;
				if (matchesVault(getVaultPath(), ctx.vaultPath))
					noteCommittedLibraryList();
			} else {
				stats.empty++;
			}
		} catch (e) {
			stats.failed++;
			if (failures.length < 50) {
				failures.push({
					path: paper.path,
					reason: errorText(e).slice(0, 300),
				});
			}
			logger.error("refresh metadata failed", {
				path: paper.path,
				error: String(e),
			});
		} finally {
			stats.processed++;
			await reportStats();
		}
	});
	throwIfTaskCancelled(ctx);
	if (syncPaths.length) {
		await reportTaskPhase(
			ctx,
			i18n.t("sidebar:papersLibrary.syncPublicationPhase"),
		);
		const sync = await syncPublication(ctx.vaultPath, syncPaths);
		if (sync.metricsFailed > 0) {
			notifyWarning(
				i18n.t("sidebar:papersLibrary.syncPublicationPartial", {
					failed: sync.metricsFailed,
				}),
			);
		}
	}
	await flushCommittedLibraryList(ctx.vaultPath);
	throwIfTaskCancelled(ctx);
	const summary = {
		total: papers.length || syncPaths.length,
		processed: stats.processed,
		updated: stats.updated,
		empty: stats.empty,
		failed: stats.failed,
		failures,
	};
	if (stats.failed > 0) {
		throw new TaskResultError(
			i18n.t("sidebar:papersLibrary.refreshMetadataPartial", {
				updated: stats.updated,
				failed: stats.failed,
				empty: stats.empty,
			}),
			summary,
		);
	}
	return { result: summary };
}
