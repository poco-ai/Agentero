/**
 * Single frontend facade for background work.
 *
 * The Rust JobCenter is the scheduling engine; this module wraps job
 * enqueue / cancel, renderer-executed job registration and the task-panel
 * projection (bridge implementation in `job-center.ts`). `runLocalActivity`
 * covers pure-frontend UI activities that do not go through the Host.
 */

import i18n from "@/i18n";
import {
	BackgroundTaskCancelledError,
	cancelBackgroundTask,
	completeBackgroundTask,
	failBackgroundTask,
	getBackgroundTasksSnapshot,
	isBackgroundTaskCancelledError,
	type LocalActivityKind,
	registerBackgroundTaskCancelHandler,
	releaseBackgroundTaskCancelHandler,
	startBackgroundTask,
	updateBackgroundTask,
} from "@/lib/core/background-tasks";
import {
	commands,
	type JobKind,
	type JobLane,
	type JobOfferPayload,
	type JobSnapshot,
	type JobState,
	type Json,
} from "@/lib/core/bindings";
import { errorText } from "@/lib/core/error";
import { callApiResult } from "@/lib/core/ipc";
import {
	jobFailureMessage,
	jobReport,
	registerJobExecutor,
	requestJobCancel,
	startJobCenterExecutorListener,
	startJobProgressListener,
	startJobTaskProjection,
	stopJobCenterExecutorListener,
	stopJobProgressListener,
	stopJobTaskProjection,
} from "@/lib/core/job-center";
import {
	jobSnapshot,
	subscribeJobs,
	waitForTerminal,
} from "@/lib/core/job-store";
import { logger } from "@/lib/core/logger";
import { listenEventSafe } from "@/lib/core/tauri-events";
import { notifySystem } from "@/lib/system/notifications";
import { enqueueLatexBuild, type LatexBuildOptions } from "@/lib/tex/host";

export { isTerminalJobState } from "@/lib/core/job-store";
export type { JobKind, JobSnapshot, JobState };

export type LocalActivityInput = {
	kind: LocalActivityKind;
	title: string;
	detail?: string;
};

export type LocalActivityContext = {
	id: string;
	signal: AbortSignal;
	setProgress: (n: number | null) => void;
	setDetail: (d: string) => void;
};

export type LocalActivityOptions = {
	/** Same-kind frontend semaphore cap; without it the activity starts now. */
	concurrency?: number;
	/** Fires synchronously with the panel-row id before any queueing. */
	onTaskId?: (id: string) => void;
};

class Semaphore {
	private running = 0;
	private queue: Array<() => void> = [];

	constructor(private max: number) {}

	setMax(max: number): void {
		this.max = Math.max(1, Math.floor(max));
		this.drain();
	}

	private drain(): void {
		while (this.queue.length > 0 && this.running < this.max) {
			this.running++;
			this.queue.shift()?.();
		}
	}

	async acquire(): Promise<void> {
		if (this.running < this.max) {
			this.running++;
			return;
		}
		await new Promise<void>((resolve) => this.queue.push(resolve));
	}

	release(): void {
		this.running = Math.max(0, this.running - 1);
		this.drain();
	}
}

const semaphores = new Map<LocalActivityKind, Semaphore>();

function getSemaphore(kind: LocalActivityKind, concurrency: number): Semaphore {
	let sem = semaphores.get(kind);
	if (!sem) {
		sem = new Semaphore(concurrency);
		semaphores.set(kind, sem);
	} else {
		sem.setMax(concurrency);
	}
	return sem;
}

/**
 * Local activities worth an OS notification when the window is unfocused.
 * `agentWarm` is an internal warm-up and `cookieImport` is over in a second.
 */
const NOTIFIABLE_LOCAL_KINDS: ReadonlySet<LocalActivityKind> = new Set([
	"paperRead",
	"zoteroMigrate",
	"layoutRun",
	"nodeInstall",
]);

function notifyLocalActivity(
	id: string,
	input: LocalActivityInput,
	outcome: "completed" | "failed",
	error?: string,
): void {
	if (!NOTIFIABLE_LOCAL_KINDS.has(input.kind)) return;
	const status =
		outcome === "completed"
			? i18n.t("app:notifications.done")
			: error?.trim()
				? i18n.t("app:notifications.failedWith", { error: error.trim() })
				: i18n.t("app:notifications.failed");
	void notifySystem({
		title: input.title,
		body: [input.detail, status].filter(Boolean).join(" · "),
		key: `local:${id}:${outcome}`,
	});
}

function isActivityCancelled(id: string, signal: AbortSignal): boolean {
	return (
		signal.aborted ||
		getBackgroundTasksSnapshot().tasks.find((t) => t.id === id)?.status ===
			"cancelled"
	);
}

/**
 * Local (non-Host) UI activity: panel row + AbortController runner.
 * Interactive, lifecycle-bound work that deliberately stays outside the
 * JobCenter (no dedupe / dependency / restart-recovery semantics).
 * Cancellation is purely local: the panel cancel aborts the controller.
 */
export async function runLocalActivity<T>(
	input: LocalActivityInput,
	fn: (ctx: LocalActivityContext) => Promise<T>,
	options?: LocalActivityOptions,
): Promise<T> {
	const concurrency = options?.concurrency;
	const id = startBackgroundTask({
		kind: input.kind,
		title: input.title,
		detail: input.detail,
		running: concurrency == null,
	});
	const controller = new AbortController();
	registerBackgroundTaskCancelHandler(id, () => controller.abort());
	options?.onTaskId?.(id);
	logger.info(
		`op enqueue local_activity kind=${input.kind} task_id=${id} title=${input.title} concurrency=${concurrency ?? "unlimited"}`,
	);
	const throwIfCancelled = (): void => {
		if (isActivityCancelled(id, controller.signal)) {
			throw new BackgroundTaskCancelledError();
		}
	};
	let acquired = false;
	try {
		throwIfCancelled();
		if (concurrency != null) {
			await getSemaphore(input.kind, concurrency).acquire();
			acquired = true;
		}
		throwIfCancelled();
		if (concurrency != null) {
			updateBackgroundTask(id, { status: "running" });
		}
		const result = await fn({
			id,
			signal: controller.signal,
			// Absolute: callers (e.g. layout analysis) publish overall document %.
			setProgress: (n) =>
				updateBackgroundTask(id, { progress: n }, { absoluteProgress: true }),
			setDetail: (d) => updateBackgroundTask(id, { detail: d }),
		});
		throwIfCancelled();
		completeBackgroundTask(id);
		notifyLocalActivity(id, input, "completed");
		return result;
	} catch (e) {
		if (
			isActivityCancelled(id, controller.signal) ||
			isBackgroundTaskCancelledError(e)
		) {
			if (
				getBackgroundTasksSnapshot().tasks.find((t) => t.id === id)?.status !==
				"cancelled"
			) {
				cancelBackgroundTask(id);
			}
			throw new BackgroundTaskCancelledError();
		}
		const msg = errorText(e);
		failBackgroundTask(id, msg);
		notifyLocalActivity(id, input, "failed", msg);
		throw e;
	} finally {
		if (acquired) {
			getSemaphore(input.kind, concurrency as number).release();
		}
		releaseBackgroundTaskCancelHandler(id);
	}
}

export type TaskSpec = {
	kind:
		| "parseRefs"
		| "parseBody"
		| "layoutAnalyze"
		| "downloadAssets"
		| "import"
		| "connectorSync"
		| "modelDownload"
		| "citingScan"
		| "libraryIo"
		| "metadataRefresh"
		| "latexCompile";
	vaultPath: string;
	path: string;
	lane?: JobLane;
	force?: boolean;
	/** parseBody only: Host-side cooperative-cancel polling id. */
	taskId?: string | null;
	/**
	 * import / connectorSync / libraryIo / metadataRefresh / latexCompile:
	 * JSON-serializable mode / op / batch / `{ engine }` payload; feeds the
	 * dedupe fingerprint.
	 */
	params?: unknown;
};

export async function enqueueTask(spec: TaskSpec): Promise<JobSnapshot> {
	const args = {
		vaultPath: spec.vaultPath,
		path: spec.path,
		lane: spec.lane ?? null,
		force: spec.force ?? false,
	};
	return callApiResult(
		() => {
			switch (spec.kind) {
				case "parseRefs":
					return commands.jobParseRefsEnqueue(args);
				case "parseBody":
					return commands.jobParseBodyEnqueue({
						...args,
						taskId: spec.taskId ?? null,
					});
				case "layoutAnalyze":
					return commands.jobLayoutAnalyzeEnqueue(args);
				case "downloadAssets":
					return commands.jobDownloadAssetsEnqueue(args);
				case "import":
					return commands.jobImportEnqueue({
						...args,
						params: (spec.params ?? null) as Json | null,
					});
				case "connectorSync":
					return commands.jobConnectorSyncEnqueue({
						...args,
						params: (spec.params ?? null) as Json | null,
					});
				case "modelDownload":
					return commands.jobModelDownloadEnqueue({
						lane: spec.lane ?? null,
						force: spec.force ?? false,
					});
				case "citingScan":
					return commands.jobCitingScanEnqueue({
						vaultPath: spec.vaultPath,
						lane: spec.lane ?? null,
						force: spec.force ?? false,
						params: (spec.params ?? null) as Json | null,
					});
				case "libraryIo":
					return commands.jobLibraryIoEnqueue({
						vaultPath: spec.vaultPath,
						lane: spec.lane ?? null,
						force: spec.force ?? false,
						params: (spec.params ?? null) as Json | null,
					});
				case "metadataRefresh":
					return commands.jobMetadataRefreshEnqueue({
						vaultPath: spec.vaultPath,
						lane: spec.lane ?? null,
						force: spec.force ?? false,
						params: (spec.params ?? null) as Json | null,
					});
				case "latexCompile": {
					const params = spec.params as
						| { engine?: string; build?: LatexBuildOptions }
						| undefined;
					return enqueueLatexBuild({
						vaultPath: spec.vaultPath,
						texPath: spec.path,
						engine: params?.engine ?? "pdflatex",
						build: params?.build,
						lane: spec.lane ?? null,
						force: spec.force ?? false,
					}).then((data) => ({ status: "ok" as const, data }));
				}
			}
		},
		{ fallback: "job enqueue failed" },
	);
}

/**
 * Enqueue, then settle like the legacy runner did: resolves on success/skip,
 * throws {@link BackgroundTaskCancelledError} on cancel and the job's error on
 * failure, so existing `isBackgroundTaskCancelledError` / `notifyError` call
 * sites keep working.
 */
export async function enqueueTaskSettled(spec: TaskSpec): Promise<JobSnapshot> {
	return awaitTaskSettled(await enqueueTask(spec));
}

export class JobFailedError extends Error {
	constructor(readonly job: JobSnapshot) {
		super(jobFailureMessage(job) || i18n.t("app:tasks.failed"));
		this.name = "JobFailedError";
	}
}

/** Settle an already-enqueued job (for callers that need the job id first). */
export async function awaitTaskSettled(job: JobSnapshot): Promise<JobSnapshot> {
	const terminal = await waitForTerminal(job);
	if (terminal.state === "cancelled") throw new BackgroundTaskCancelledError();
	if (terminal.state === "failed") {
		throw new JobFailedError(terminal);
	}
	return terminal;
}

/** Best-effort cancel routed to `job_cancel` (same path as the panel's). */
export function cancelTask(jobId: string): void {
	requestJobCancel(jobId);
}

export type TaskReportArgs = {
	progress?: number | null;
	phase?: string | null;
	error?: string | null;
	state?: JobState | null;
	params?: Json | null;
};

export type TaskExecutorContext = {
	jobId: string;
	kind: JobKind;
	vaultPath: string;
	paperPath: string | null;
	force: boolean;
	params: Json | null;
	/** Aborts when this job is cancelled or failed, and when the task runtime unloads. */
	signal: AbortSignal;
	report: (args: TaskReportArgs) => Promise<void>;
};

export type TaskExecutor = (ctx: TaskExecutorContext) => Promise<void>;

/**
 * Status text for the panel row (the legacy `setDetail`). Best-effort: a
 * dropped report must not fail the work itself.
 */
export function reportTaskPhase(
	ctx: TaskExecutorContext,
	phase: string,
): Promise<void> {
	return ctx.report({ phase }).catch((error) => {
		logger.warn("task phase report failed", {
			jobId: ctx.jobId,
			error: errorText(error),
		});
	});
}

/** Cancellation checkpoint — the legacy runner's post-await throw. */
export function throwIfTaskCancelled(ctx: TaskExecutorContext): void {
	if (ctx.signal.aborted) throw new BackgroundTaskCancelledError();
}

/**
 * Register the renderer-side executor for a `job:offer` kind. Must run before
 * {@link startTaskRuntime} so the initial running-job re-claim sees it.
 */
export function registerTaskExecutor(
	kind: JobKind,
	executor: TaskExecutor,
): void {
	registerJobExecutor(kind, (offer) => runTaskExecutor(offer, executor));
}

const activeExecutors = new Set<AbortController>();

function abortTaskExecutors(): void {
	for (const controller of activeExecutors) controller.abort();
}

function runTaskExecutor(
	offer: JobOfferPayload,
	executor: TaskExecutor,
): Promise<void> {
	const controller = new AbortController();
	activeExecutors.add(controller);
	const checkAbort = (job: JobSnapshot) => {
		if (
			job.id === offer.jobId &&
			(job.state === "cancelled" || job.state === "failed")
		) {
			controller.abort();
		}
	};
	const dispose = subscribeJobs(checkAbort);
	const current = jobSnapshot(offer.jobId);
	if (current) checkAbort(current);
	return executor({
		jobId: offer.jobId,
		kind: offer.kind,
		vaultPath: offer.vaultPath,
		paperPath: offer.paperPath,
		force: offer.force,
		params: offer.params,
		signal: controller.signal,
		report: (args) => {
			// Host failure and window unload already ended this job. A late
			// success must not be written onto it. `job_report` on a settled
			// job is already a no-op; this keeps that result from being sent.
			if (
				controller.signal.aborted &&
				(args.state === "succeeded" || args.state === "skipped")
			) {
				return Promise.resolve();
			}
			return jobReport({ jobId: offer.jobId, ...args });
		},
	}).finally(() => {
		activeExecutors.delete(controller);
		dispose();
	});
}

/**
 * Start the offer listener + task-panel projection. Caller owns the disposer.
 */
export function startTaskRuntime(): () => void {
	startJobCenterExecutorListener();
	startJobTaskProjection();
	startJobProgressListener();
	void import("@/lib/web-view/cookie-import-task").then((m) =>
		m.ensureCookieImportListener(),
	);
	// Webview close does not always run the React unmount that owns this
	// disposer. `pagehide` is the existing window-lifetime signal.
	const onPageHide = () => abortTaskExecutors();
	if (typeof window !== "undefined") {
		window.addEventListener("pagehide", onPageHide);
	}
	return () => {
		if (typeof window !== "undefined") {
			window.removeEventListener("pagehide", onPageHide);
		}
		abortTaskExecutors();
		stopJobCenterExecutorListener();
		stopJobTaskProjection();
		stopJobProgressListener();
	};
}
