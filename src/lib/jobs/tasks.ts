/**
 * Single frontend facade for background work.
 *
 * The Rust JobCenter is the scheduling engine; this module wraps job
 * enqueue / cancel, renderer-executed job registration and the task-panel
 * projection (bridge implementation in `job-center.ts`). `runLocalActivity`
 * covers pure-frontend UI activities that do not go through the Host.
 */

import {
	commands,
	type JobEnqueueArgs,
	type JobKind,
	type JobLatexCompileEnqueueArgs,
	type JobLayoutAnalyzeEnqueueArgs,
	type JobLayoutTranslateEnqueueArgs,
	type JobModelDownloadEnqueueArgs,
	type JobOfferPayload_Serialize as JobOfferPayload,
	type JobParseBodyEnqueueArgs,
	type JobSnapshot,
	type JobState,
	type JobWindowEnqueueArgs,
	type JobWritingAuditEnqueueArgs_Deserialize as JobWritingAuditEnqueueArgs,
	type Json,
} from "@/generated/bindings";
import i18n from "@/i18n";
import { errorText } from "@/lib/core/error";
import {
	BackgroundTaskCancelledError,
	completeBackgroundTask,
	confirmBackgroundTaskCancelled,
	failBackgroundTask,
	getBackgroundTasksSnapshot,
	isBackgroundTaskCancelledError,
	type LocalActivityKind,
	registerBackgroundTaskCancelHandler,
	releaseBackgroundTaskCancelHandler,
	startBackgroundTask,
	updateBackgroundTask,
} from "@/lib/jobs/background-tasks";
import {
	isPaperReadDependencyFailure,
	jobFailureMessage,
	jobReport,
	registerJobExecutor,
	rendererInstance,
	requestJobCancel,
	startJobCenterExecutorListener,
	startJobProgressListener,
	startJobTaskProjection,
	stopJobCenterExecutorListener,
	stopJobProgressListener,
	stopJobTaskProjection,
} from "@/lib/jobs/job-center";
import {
	isTerminalJobState,
	jobSnapshot,
	subscribeJobs,
	waitForTerminal,
} from "@/lib/jobs/job-store";
import { callCommand, fireCommand } from "@/lib/platform/ipc";
import { logger } from "@/lib/platform/logger";

export { isTerminalJobState } from "@/lib/jobs/job-store";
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
 * `agentWarm` is an internal warm-up and stays silent.
 */
const NOTIFIABLE_LOCAL_KINDS: ReadonlySet<LocalActivityKind> = new Set([
	"paperRead",
	"layoutRun",
]);

type NotifyActivity = (input: {
	title: string;
	body: string;
	key: string;
}) => void;
let notifyActivity: NotifyActivity | undefined;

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
	notifyActivity?.({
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
	registerBackgroundTaskCancelHandler(id, () => {
		controller.abort();
		confirmBackgroundTaskCancelled(id);
	});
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
				confirmBackgroundTaskCancelled(id);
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

/**
 * Job kinds scheduled exclusively by the Host (no frontend enqueue IPC).
 * Tracked alongside `TaskSpec` so every `JobKind` is accounted for at compile time.
 */
export type HostOnlyJobKind =
	| "recognizeMetadata"
	| "nodeInstall"
	| "latexInstall"
	| "zoteroMigrate";

export type TaskSpec =
	| ({
			kind: "parseRefs" | "downloadAssets" | "jevSmartHighlights" | "paperRead";
	  } & JobEnqueueArgs)
	| ({
			kind: "citationCheck";
	  } & JobWritingAuditEnqueueArgs)
	| ({ kind: "layoutAnalyze" } & JobLayoutAnalyzeEnqueueArgs)
	| ({ kind: "layoutTranslate" } & JobLayoutTranslateEnqueueArgs)
	| ({ kind: "parseBody" } & JobParseBodyEnqueueArgs)
	| ({ kind: "modelDownload" } & JobModelDownloadEnqueueArgs)
	| (Omit<JobWindowEnqueueArgs, "kind" | "instance" | "path"> &
			(
				| { kind: "import"; path?: string | null }
				| { kind: "paperReview"; path: string }
				| { kind: "citingScan" | "libraryIo" | "metadataRefresh" }
			))
	| ({ kind: "latexCompile" } & JobLatexCompileEnqueueArgs);

type _AssertAllJobKindsCovered =
	Exclude<JobKind, TaskSpec["kind"] | HostOnlyJobKind> extends never
		? true
		: never;
const _ALL_JOB_KINDS_COVERED: _AssertAllJobKindsCovered = true;
void _ALL_JOB_KINDS_COVERED;

export async function enqueueTask(spec: TaskSpec): Promise<JobSnapshot> {
	return callCommand(
		() => {
			switch (spec.kind) {
				case "paperReview":
				case "import":
				case "citingScan":
				case "libraryIo":
				case "metadataRefresh":
					return commands.jobWindowEnqueue({
						...spec,
						instance: rendererInstance,
					});
				case "parseRefs":
				case "downloadAssets":
				case "jevSmartHighlights":
				case "paperRead": {
					const { kind, ...args } = spec;
					return {
						parseRefs: commands.jobParseRefsEnqueue,
						downloadAssets: commands.jobDownloadAssetsEnqueue,
						jevSmartHighlights: commands.jobJevSmartHighlightsEnqueue,
						paperRead: commands.jobPaperReadEnqueue,
					}[kind](args);
				}
				case "citationCheck": {
					const { kind: _, ...args } = spec;
					return commands.jobCitationCheckEnqueue(args);
				}
				case "layoutAnalyze": {
					const { kind: _, ...args } = spec;
					return commands.jobLayoutAnalyzeEnqueue(args);
				}
				case "layoutTranslate": {
					const { kind: _, ...args } = spec;
					return commands.jobLayoutTranslateEnqueue(args);
				}
				case "parseBody": {
					const { kind: _, ...args } = spec;
					return commands.jobParseBodyEnqueue(args);
				}
				case "modelDownload": {
					const { kind: _, ...args } = spec;
					return commands.jobModelDownloadEnqueue(args);
				}
				case "latexCompile": {
					const { kind: _, ...args } = spec;
					return commands.jobLatexCompileEnqueue(args);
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
	if (terminal.state === "failed" || isPaperReadDependencyFailure(terminal)) {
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
	result?: Json | null;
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
	kind: JobOfferPayload["kind"],
	executor: TaskExecutor,
	identity: object = executor,
): void {
	registerJobExecutor(
		kind,
		(offer) => runTaskExecutor(offer, executor),
		identity,
	);
}

export type TaskHandlerOutcome = {
	skipped?: string;
	result?: Json | null;
};

/** Thrown by a domain handler to fail the job while preserving a partial result summary. */
export class TaskResultError extends Error {
	constructor(
		message: string,
		readonly result: Json,
	) {
		super(message);
		this.name = "TaskResultError";
	}
}

/** Domain handlers return on success and throw on error. Only this adapter settles the job. */
export function registerTaskHandler(
	kind: JobOfferPayload["kind"],
	handler:
		| TaskExecutor
		| ((ctx: TaskExecutorContext) => Promise<undefined | TaskHandlerOutcome>),
): void {
	registerTaskExecutor(
		kind,
		async (ctx) => {
			let outcome: TaskHandlerOutcome | undefined;
			try {
				throwIfTaskCancelled(ctx);
				const next = await handler(ctx);
				if (next) outcome = next;
				throwIfTaskCancelled(ctx);
			} catch (error) {
				const cancelled =
					ctx.signal.aborted || isBackgroundTaskCancelledError(error);
				await ctx.report({
					state: cancelled ? "cancelled" : "failed",
					error: cancelled ? undefined : errorText(error),
					result:
						!cancelled && error instanceof TaskResultError
							? error.result
							: null,
				});
				return;
			}
			const skipped = outcome?.skipped;
			await ctx.report(
				skipped
					? {
							state: "skipped",
							phase: skipped,
							result: outcome?.result ?? null,
						}
					: {
							progress: 100,
							state: "succeeded",
							result: outcome?.result ?? null,
						},
			);
		},
		handler,
	);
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
	let settled = false;
	const checkAbort = (job: JobSnapshot) => {
		if (job.id !== offer.jobId) return;
		settled = isTerminalJobState(job.state);
		if (settled || job.phase === "cancelling") controller.abort();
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
			// The Host may have already settled this job (progress timeout,
			// cancellation, dependency failure). A late report would only bounce
			// with "job not running or owned by another renderer".
			if (settled) return Promise.resolve();
			const current = jobSnapshot(offer.jobId);
			if (current && isTerminalJobState(current.state)) {
				return Promise.resolve();
			}
			// Acknowledge cancellation only after the executor exits its work.
			if (controller.signal.aborted && args.state !== "cancelled") {
				if (!args.state || args.state === "running") return Promise.resolve();
				return jobReport({ jobId: offer.jobId, state: "cancelled" });
			}
			return jobReport({ jobId: offer.jobId, ...args });
		},
	}).finally(() => {
		activeExecutors.delete(controller);
		dispose();
	});
}

type RuntimeConsumer = {
	notify: NotifyActivity | undefined;
	projectHud: boolean;
};
const runtimeConsumers: RuntimeConsumer[] = [];
let hudConsumerCount = 0;
let pageHideListener: (() => void) | null = null;

function syncNotifyActivity(): void {
	for (let i = runtimeConsumers.length - 1; i >= 0; i -= 1) {
		const candidate = runtimeConsumers[i]?.notify;
		if (candidate) {
			notifyActivity = candidate;
			return;
		}
	}
	notifyActivity = undefined;
}

export type StartTaskRuntimeOptions = {
	notify?: NotifyActivity;
	/** Mirror JobCenter jobs and byte progress into the HUD store (workspaces only). */
	projectHud?: boolean;
	/** Re-claim already-running unowned jobs on mount (workspaces only). */
	claimExisting?: boolean;
};

/**
 * Start the offer listener and (for workspace windows) the task-panel
 * projection. Ref-counted so overlapping mounts/unmounts (e.g. React
 * StrictMode or multiple surfaces) keep each layer alive until its last
 * consumer disposes.
 */
export function startTaskRuntime(
	input?: NotifyActivity | StartTaskRuntimeOptions,
): () => void {
	const options: StartTaskRuntimeOptions =
		typeof input === "function" ? { notify: input } : (input ?? {});
	const projectHud = options.projectHud ?? true;
	const claimExisting = options.claimExisting ?? projectHud;
	const consumer: RuntimeConsumer = {
		notify: options.notify,
		projectHud,
	};
	runtimeConsumers.push(consumer);
	syncNotifyActivity();
	if (runtimeConsumers.length === 1) {
		startJobCenterExecutorListener({ claimExisting });
		// Webview close does not always run the React unmount that owns this
		// disposer. `pagehide` is the existing window-lifetime signal.
		pageHideListener = () => {
			abortTaskExecutors();
			void fireCommand(
				() => commands.jobRendererRelease(rendererInstance),
				"jobRendererRelease",
			);
		};
		if (typeof window !== "undefined") {
			window.addEventListener("pagehide", pageHideListener);
		}
	}
	if (projectHud) {
		hudConsumerCount += 1;
		if (hudConsumerCount === 1) {
			startJobTaskProjection();
			startJobProgressListener();
		}
	}
	let disposed = false;
	return () => {
		if (disposed) return;
		disposed = true;
		const idx = runtimeConsumers.indexOf(consumer);
		if (idx >= 0) runtimeConsumers.splice(idx, 1);
		syncNotifyActivity();
		if (projectHud) {
			hudConsumerCount = Math.max(0, hudConsumerCount - 1);
			if (hudConsumerCount === 0) {
				stopJobTaskProjection();
				stopJobProgressListener();
			}
		}
		if (runtimeConsumers.length === 0) {
			if (typeof window !== "undefined" && pageHideListener) {
				window.removeEventListener("pagehide", pageHideListener);
			}
			pageHideListener = null;
			abortTaskExecutors();
			stopJobCenterExecutorListener();
		}
	};
}
