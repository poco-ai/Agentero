/**
 * Enqueue post-download / post-import layout analysis as a JobCenter task.
 * The renderer registers as the executor and runs local ONNX or the Paddle
 * API when Rust emits `job:offer` for a `layoutAnalyze` job.
 */

import { commands } from "@/generated/bindings";
import i18n from "@/i18n";
import { errorText } from "@/lib/core/error";
import { createTaskProgressReporter } from "@/lib/jobs/task-progress";
import {
	awaitTaskSettled,
	type JobSnapshot,
	registerTaskHandler,
	type TaskExecutorContext,
	type TaskHandlerOutcome,
	type TaskReportArgs,
} from "@/lib/jobs/tasks";
import { findCanonicalPaperPdfPath } from "@/lib/paper/media";
import { assessLayoutReadiness } from "@/lib/pdf/layout/completeness";
import {
	layoutIndexPath,
	layoutSidecarPath,
	readLayoutSidecar,
} from "@/lib/pdf/layout/io";
import { callCommand } from "@/lib/platform/ipc";
import { logger } from "@/lib/platform/logger";
import {
	isPathMissingError,
	joinVaultPath,
	removeVaultPath,
	vaultPathExists,
	vaultRelativePath,
} from "@/lib/vault";
import { getVaultPath } from "@/lib/vault/store";

const queuedPapers = new Set<string>();

function normalizePaperKey(paperAbsPath: string): string {
	return paperAbsPath.replace(/[/\\]+$/, "").replace(/\\/g, "/");
}

/**
 * Register the renderer-side `layoutAnalyze` executor. Call before
 * `startTaskRuntime` (see `use-app-bootstrap`).
 */
export function registerLayoutTaskExecutor(): void {
	registerTaskHandler("layoutAnalyze", runLayoutAnalyzeExecutor);
}

function layoutProviderFromMode(mode: string | undefined): string {
	switch (mode) {
		case "paddle-layout":
			return "paddle";
		case "mineru-layout":
			return "mineru";
		case "llamaparse-layout":
			return "llamaparse";
		default:
			return "local";
	}
}

async function runLayoutAnalyzeExecutor(
	ctx: TaskExecutorContext,
): Promise<undefined | TaskHandlerOutcome> {
	const { jobId, vaultPath, paperPath, signal } = ctx;
	const paperAbsPath = paperPath
		? joinVaultPath(vaultPath, paperPath)
		: vaultPath;
	const paperLabel =
		paperPath?.split("/").filter(Boolean).pop() || paperAbsPath;
	const documentId = `headless-layout-${jobId}`;

	const report = (args: TaskReportArgs) =>
		ctx.report(args).catch((error) => {
			logger.warn("layout analyze job report failed", {
				jobId,
				error: errorText(error),
			});
		});

	// Progress comes from this analysis run itself. The global
	// layoutAnalysisStore is shared by every viewer tab and background job, so
	// its activeDocumentId can be overwritten mid-run and starve the Host lease.
	// Indeterminate stages still renew that lease, and the keep-alive covers
	// stretches where the run emits nothing at all.
	const progress = createTaskProgressReporter(report, {
		initialPhase: i18n.t("viewer:figures.analyzing"),
		signal,
	});

	try {
		const { analyzePaperLayoutHeadless } = await import(
			"@/lib/pdf/layout/headless-analyze"
		);
		const result = await analyzePaperLayoutHeadless({
			jobId,
			paperAbsPath,
			paperLabel,
			documentId,
			signal,
			force: ctx.force,
			onJobProgress: progress.update,
		});
		if (result.skipped) {
			return {
				skipped: result.skipped,
				result: {
					status: result.skipped,
					from_cache: false,
					warning_pages: [],
				},
			};
		}
		const sidecar = await readLayoutSidecar(paperAbsPath).catch(() => null);
		const readiness = assessLayoutReadiness(sidecar?.source.completeness);
		const warningPages = Array.from(
			new Set(
				(sidecar?.source.completeness?.warnings ?? []).flatMap((w) =>
					w.pages.map((p) => p + 1),
				),
			),
		).sort((a, b) => a - b);
		return {
			result: {
				provider: layoutProviderFromMode(sidecar?.source.mode),
				...(sidecar?.source.model ? { model: sidecar.source.model } : {}),
				status: readiness.status,
				from_cache: result.fromCache,
				layout: paperPath ? `${paperPath}/source/layout.json` : null,
				index: paperPath ? `${paperPath}/source/layout-index.json` : null,
				warning_pages: warningPages,
			},
		};
	} finally {
		// Drain queued reports before the handler reports the terminal state.
		await progress.dispose();
	}
}

/**
 * After assets land on disk, ensure layout.json is produced. Enqueues a
 * JobCenter `layoutAnalyze` job; the `job:changed` projection owns the task
 * panel row, progress, and cancellation (§7.4 入口②). No-op when the sidecar
 * already exists or a job is already queued for this paper this session.
 */
export function enqueuePaperLayoutAnalysis(opts: {
	paperAbsPath: string;
	paperLabel?: string;
	/** Explicit reading action takes priority over background imports. */
	focus?: boolean;
	/**
	 * When true and Settings → Translate → auto-translate after layout
	 * analysis is on, the Host also queues a `layoutTranslate` job that
	 * starts only after this layout analysis succeeds. Import, download, and
	 * manual reparse set it. Opening a paper leaves it false.
	 */
	autoTranslate?: boolean;
	onError?: (error: unknown) => void;
}): void {
	const paperAbsPath = normalizePaperKey(opts.paperAbsPath);
	if (!paperAbsPath || (!opts.focus && queuedPapers.has(paperAbsPath))) return;

	const vaultPath = getVaultPath();
	const paperRelPath = vaultPath
		? vaultRelativePath(vaultPath, paperAbsPath)
		: null;
	if (!vaultPath || !paperRelPath) {
		// The caller parks the UI synchronously, so report invalid scope on
		// the next microtask rather than silently leaving it waiting forever.
		queueMicrotask(() =>
			opts.onError?.(new Error(i18n.t("viewer:pdf.layoutTranslate.failed"))),
		);
		return;
	}

	queuedPapers.add(paperAbsPath);

	void (async () => {
		try {
			const cached = await readLayoutSidecar(paperAbsPath);
			if (cached?.regions?.length) return;
			await callCommand(
				() =>
					commands.jobLayoutAnalyzeEnqueue({
						vaultPath,
						path: paperRelPath,
						lane: opts.focus ? "focus" : "normal",
						force: false,
						autoTranslate: opts.autoTranslate ?? false,
					}),
				{ fallback: "layout analysis enqueue failed" },
			);
			// Enqueue dedupes with an existing job without changing its lane.
			if (opts.focus) {
				await callCommand(
					() => commands.jobFocusPaper({ vaultPath, path: paperRelPath }),
					{ fallback: "layout analysis priority failed" },
				);
			}
		} catch (e) {
			logger.warn("enqueue paper layout analysis failed", {
				paperAbsPath,
				error: errorText(e),
			});
			opts.onError?.(e);
		} finally {
			queuedPapers.delete(paperAbsPath);
		}
	})();
}

export class LayoutReanalyzeError extends Error {
	readonly code: "missing-pdf" | "missing-paper";

	constructor(code: "missing-pdf" | "missing-paper") {
		super(code);
		this.name = "LayoutReanalyzeError";
		this.code = code;
	}
}

async function removePaperLayoutSidecars(paperAbsPath: string): Promise<void> {
	await Promise.all(
		[layoutSidecarPath(paperAbsPath), layoutIndexPath(paperAbsPath)].map(
			async (path) => {
				try {
					if (!(await vaultPathExists(path))) return;
					await removeVaultPath(path);
				} catch (error) {
					if (isPathMissingError(error)) return;
					logger.warn("layout sidecar remove failed", {
						path,
						error: errorText(error),
					});
				}
			},
		),
	);
}

export function resolveActiveVaultPaperRelPath(
	paperAbsPath: string | null | undefined,
	explicitRelPath?: string | null,
): { vaultPath: string; paperRelPath: string } | null {
	const vaultPath = getVaultPath();
	if (!vaultPath || vaultPath.startsWith("remote:")) return null;
	const explicit = (explicitRelPath ?? "")
		.replace(/\\/g, "/")
		.replace(/^[/\\]+/, "");
	if (explicit) return { vaultPath, paperRelPath: explicit };
	const normalizedAbs = paperAbsPath?.trim().replace(/[/\\]+$/, "") ?? "";
	if (!normalizedAbs) return null;
	const rel = vaultRelativePath(vaultPath, normalizedAbs)?.replace(
		/^[/\\]+/,
		"",
	);
	return rel ? { vaultPath, paperRelPath: rel } : null;
}

/**
 * Run layout analysis for an active-vault paper through JobCenter
 * (`JobKind::LayoutAnalyze`, `lane: "focus"`) so in-viewer and headless runs
 * share ONNX concurrency=1, dedupe, `LayoutTranslate` invalidation, and
 * `LayoutWriteTarget.jobId` write protection. Returns `null` when the paper
 * does not belong to the active local vault (caller falls back to local run).
 */
export async function runPaperLayoutAnalysisJob(opts: {
	paperAbsPath: string;
	paperRelPath?: string | null;
	force?: boolean;
}): Promise<JobSnapshot | null> {
	const scope = resolveActiveVaultPaperRelPath(
		opts.paperAbsPath,
		opts.paperRelPath,
	);
	if (!scope) return null;
	const job = await callCommand(
		() =>
			commands.jobLayoutAnalyzeEnqueue({
				vaultPath: scope.vaultPath,
				path: scope.paperRelPath,
				lane: "focus",
				force: opts.force ?? true,
				autoTranslate: false,
			}),
		{ fallback: "layout analysis enqueue failed" },
	);
	// Promote an existing deduped normal/idle job to focus.
	await callCommand(
		() =>
			commands.jobFocusPaper({
				vaultPath: scope.vaultPath,
				path: scope.paperRelPath,
			}),
		{ fallback: "layout analysis priority failed" },
	).catch(() => undefined);
	return awaitTaskSettled(job);
}

/**
 * Enqueue a focus `layoutAnalyze` job with `force: true` for one paper.
 * The executor forwards `force` into `analyzePaperLayoutHeadless`, which
 * otherwise returns when `layout.json` already has regions. After the job
 * is queued, the two sidecar files are removed so other readers do not
 * keep the old parse. The root `{id}.pdf` must already be on disk; this
 * does not fall through to `source/assets/`.
 *
 * An in-flight layout analysis or translation for this paper is cancelled
 * first, so the replacement does not keep writing the old layout. The
 * enqueue asks for a dependent translation; the Host queues it only when
 * auto-translate after layout analysis is on, and only after this analysis
 * succeeds.
 */
export async function forcePaperLayoutAnalysis(opts: {
	paperAbsPath: string;
	paperRelPath?: string | null;
}): Promise<void> {
	const paperAbsPath = opts.paperAbsPath.trim().replace(/[/\\]+$/, "");
	if (!paperAbsPath) throw new LayoutReanalyzeError("missing-paper");

	const vaultPath = getVaultPath();
	if (!vaultPath) throw new LayoutReanalyzeError("missing-paper");

	const explicitRel = (opts.paperRelPath ?? "")
		.replace(/\\/g, "/")
		.replace(/^[/\\]+/, "");
	const paperRelPath =
		explicitRel ||
		vaultRelativePath(vaultPath, paperAbsPath)?.replace(/^[/\\]+/, "") ||
		"";
	if (!paperRelPath) throw new LayoutReanalyzeError("missing-paper");

	const pdfPath = await findCanonicalPaperPdfPath(paperAbsPath);
	if (!pdfPath) throw new LayoutReanalyzeError("missing-pdf");

	await callCommand(
		() =>
			commands.jobLayoutAnalyzeEnqueue({
				vaultPath,
				path: paperRelPath,
				lane: "focus",
				force: true,
				autoTranslate: true,
			}),
		{ fallback: "layout analysis enqueue failed" },
	);
	// Drop the old parse only after the force job is queued. A failed enqueue
	// leaves the sidecar in place. `force` makes the new run ignore whatever
	// is still on disk, then overwrite it.
	await removePaperLayoutSidecars(paperAbsPath);
}
