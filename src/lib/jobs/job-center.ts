/**
 * Renderer-side executor registry + task-panel projection for Rust JobCenter
 * jobs.
 *
 * Rust emits `job:offer` when a renderer-executed job (e.g. layout analysis)
 * starts. This module routes offers to the matching frontend executor,
 * provides helpers to report progress / completion back via `job_report`,
 * mirrors `job:changed` into the background-tasks panel and renders
 * byte/count `job:progress` events onto the projected rows.
 *
 * Internal bridge: the public facade for background work is `tasks.ts`.
 */

import {
	commands,
	events,
	type JobKind,
	type JobOfferPayload_Serialize as JobOfferPayload,
	type JobProgressEvent_Serialize as JobProgressEvent,
	type JobReportArgs,
	type JobSnapshot,
	type JobState,
	type Json,
} from "@/generated/bindings";
import i18n from "@/i18n";
import { errorText } from "@/lib/core/error";
import { matchesVault } from "@/lib/core/path";
import {
	type BackgroundTaskIcon,
	completeBackgroundTask,
	confirmBackgroundTaskCancelled,
	failBackgroundTask,
	formatBytes,
	getBackgroundTasksSnapshot,
	isFinishedBackgroundTask,
	mapDownloadProgress,
	phaseLabel,
	removeBackgroundTask,
	updateBackgroundTask,
	upsertActiveBackgroundTask,
} from "@/lib/jobs/background-tasks";
import { JOB_UI_META } from "@/lib/jobs/job-meta";
import {
	activeJobs,
	initialActiveJobs,
	isTerminalJobState,
	jobSnapshot,
	refreshJob,
	subscribeJobs,
} from "@/lib/jobs/job-store";
import { joinTaskDetail, paperTaskLabel } from "@/lib/jobs/task-label";
import { type ApiError, callCommand } from "@/lib/platform/ipc";
import { logger } from "@/lib/platform/logger";
import { notifyError } from "@/lib/platform/notify";
import { isTauri } from "@/lib/platform/tauri";
import {
	listenEventSafe,
	listenWindowEventSafe,
} from "@/lib/platform/tauri-events";

export type { JobKind, JobOfferPayload, JobState };

export type JobExecutor = (offer: JobOfferPayload) => Promise<void>;

// The Host also validates the Tauri window label. A reload receives a new id.
export const rendererInstance =
	globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;

type RendererKind = JobOfferPayload["kind"];
const executors = new Map<
	RendererKind,
	{ run: JobExecutor; identity: object }
>();
const roles = {
	import: "all",
	libraryIo: "workspace",
	metadataRefresh: "workspace",
	citingScan: "workspace",
	layoutAnalyze: "workspace",
	layoutTranslate: "workspace",
	paperRead: "workspace",
	paperReview: "workspace",
} as const satisfies Record<RendererKind, "workspace" | "all">;

export function verifyJobExecutors(workspace: boolean): void {
	for (const kind of Object.keys(roles) as RendererKind[]) {
		if ((workspace || roles[kind] === "all") !== executors.has(kind)) {
			throw new Error(`Incorrect job executor registration for ${kind}`);
		}
	}
}

function hasExecutor(kind: JobKind): kind is RendererKind {
	return Object.hasOwn(roles, kind) && executors.has(kind as RendererKind);
}
const inFlightOffers = new Set<string>();
let offerSubscription: (() => void) | null = null;
let activeVaultLookup: (() => string | null) | null = null;

/**
 * Register the active vault reader so `lib/core` stays a leaf package without
 * importing `lib/vault/store`. When unset (standalone tests), all vaults pass.
 */
export function registerActiveVaultLookup(
	lookup: (() => string | null) | null,
): void {
	activeVaultLookup = lookup;
}

function isGlobalJobVault(
	vaultId?: string | null,
	vaultPath?: string | null,
): boolean {
	return !vaultId?.trim() && !vaultPath?.trim();
}

function matchesActiveVault(
	vaultId?: string | null,
	vaultPath?: string | null,
	activeVaultOverride?: string | null,
): boolean {
	if (isGlobalJobVault(vaultId, vaultPath)) return true;
	const activeVault =
		activeVaultOverride !== undefined
			? activeVaultOverride
			: activeVaultLookup
				? activeVaultLookup()
				: undefined;
	if (activeVault === undefined) return true;
	if (!activeVault) return false;
	return matchesVault(activeVault, vaultId ?? "", vaultPath ?? "");
}

export function registerJobExecutor(
	kind: RendererKind,
	executor: JobExecutor,
	identity: object = executor,
): void {
	const existing = executors.get(kind);
	if (existing?.identity === identity) return;
	if (existing) throw new Error(`Duplicate job executor for ${kind}`);
	executors.set(kind, { run: executor, identity });
}

/**
 * Run one offer, at most once per job id. Vault-scoped offers are verified
 * against the active vault before claiming; Rust hands the job to the first
 * window that claims it, so losing windows return before touching the executor.
 * A throwing executor is reported as `failed` so Rust frees the kind's
 * concurrency slot now instead of waiting out its report timeout.
 */
async function dispatchJobOffer(offer: JobOfferPayload): Promise<void> {
	const executor = executors.get(offer.kind);
	if (!executor) {
		logger.warn("no executor registered for job offer", {
			kind: offer.kind,
			jobId: offer.jobId,
		});
		return;
	}
	if (offer.vaultPath && !matchesActiveVault(offer.vaultPath, undefined)) {
		return;
	}
	if (inFlightOffers.has(offer.jobId)) return;
	inFlightOffers.add(offer.jobId);
	try {
		const claim = await claimJobOffer(offer.jobId);
		if (!claim) return;
		if (!matchesActiveVault(offer.vaultPath, undefined)) {
			await jobReport({ jobId: offer.jobId, state: "cancelled" });
			return;
		}
		await executor.run({ ...offer, params: claim.params });
	} catch (error) {
		const message = errorText(error);
		logger.error("job executor failed", {
			kind: offer.kind,
			jobId: offer.jobId,
			error: message,
		});
		await jobReport({
			jobId: offer.jobId,
			state: "failed",
			error: message,
		}).catch(() => undefined);
	} finally {
		inFlightOffers.delete(offer.jobId);
	}
}

// A lost reply can be retried by this exact owner. An unanswered claim
// never grants permission to execute. A failure is accepted only by the Host
// for a claim it actually granted to this exact instance.
async function claimJobOffer(jobId: string) {
	const claim = () =>
		callCommand(() =>
			commands.jobRendererClaim({ jobId, instance: rendererInstance }),
		);
	return claim().catch(claim);
}

/**
 * Re-claim renderer-executed jobs Rust already moved to `running`: their
 * `job:offer` was emitted while no listener was attached (first paint, webview
 * reload), and Rust is still blocking on a report for them.
 */
async function claimRunningJobOffers(current: () => boolean): Promise<void> {
	const release = subscribeJobs(() => {});
	try {
		const jobs = await initialActiveJobs();
		if (!current()) return;
		for (const job of jobs) {
			if (
				job.state !== "running" ||
				!hasExecutor(job.kind) ||
				!matchesActiveVault(job.vaultId, job.vaultPath)
			) {
				continue;
			}
			void dispatchJobOffer({
				jobId: job.id,
				kind: job.kind,
				vaultPath: job.vaultId || job.vaultPath,
				paperPath: job.paperPath ?? null,
				force: job.force ?? false,
				params: null,
			});
		}
	} catch (error) {
		logger.warn("claiming running job offers failed", {
			error: errorText(error),
		});
	} finally {
		release();
	}
}

export function startJobCenterExecutorListener(options?: {
	claimExisting?: boolean;
}): void {
	if (offerSubscription || !isTauri()) return;
	const claimExisting = options?.claimExisting ?? true;
	const dispose = listenWindowEventSafe(events.jobOffer, (payload) => {
		if (offerSubscription === dispose) void dispatchJobOffer(payload);
	});
	offerSubscription = dispose;
	void dispose.ready.then(
		() => {
			if (!claimExisting) return;
			const current = () => offerSubscription === dispose;
			if (current()) void claimRunningJobOffers(current);
		},
		(error) => {
			if (offerSubscription === dispose) offerSubscription = null;
			logger.warn("job offer listener failed", { error: errorText(error) });
		},
	);
}

export function stopJobCenterExecutorListener(): void {
	executors.clear();
	offerSubscription?.();
	offerSubscription = null;
}

export async function jobReport(args: {
	jobId: string;
	progress?: number | null;
	phase?: string | null;
	error?: string | null;
	state?: JobState | null;
	params?: Json | null;
	result?: Json | null;
}): Promise<void> {
	const current = jobSnapshot(args.jobId);
	if (current && isTerminalJobState(current.state)) return;
	try {
		await callCommand(() =>
			commands.jobReport({
				instance: rendererInstance,
				jobId: args.jobId,
				progress: args.progress ?? null,
				phase: args.phase ?? null,
				error: args.error ?? null,
				state: args.state ?? null,
				params: args.params ?? null,
				result: args.result ?? null,
			} satisfies JobReportArgs),
		);
	} catch (error) {
		// A report dispatched before job:changed can still arrive after the
		// Host settles the job. Do not turn that race into an executor failure.
		if ((error as ApiError)?.code !== "job_report_stale") throw error;
	}
}

/**
 * Snapshot shape shared by the `job:changed` payload and `job_list`.
 * Bridge alias: the generated Rust type is `JobSnapshot`.
 */
export type JobChangedSnapshot = JobSnapshot;

/**
 * Import rows keep the icon their legacy row had (`search` for the magic wand
 * and 广场, `layout` for Cool Papers notes).
 */
function importRowIcon(params: unknown): BackgroundTaskIcon {
	switch (jobParams(params).mode) {
		case "lookup":
		case "lookupBatch":
		case "plaza":
			return "search";
		case "coolNotes":
			return "layout";
		default:
			return "fileUp";
	}
}

/** Params-dependent icon hint; other kinds derive their icon from the kind. */
function jobRowIcon(job: JobChangedSnapshot): BackgroundTaskIcon | undefined {
	if (job.kind === "import") return importRowIcon(job.params);
	if (job.kind === "libraryIo") {
		return jobParams(job.params).op === "export" ? "package" : "fileUp";
	}
	if (job.kind === "jevSmartHighlights") return "search";
	return undefined;
}

/** Scheduler-owned phase words carry no user-facing status. */
const LIFECYCLE_PHASES: ReadonlySet<string> = new Set([
	"queued",
	"running",
	"completed",
	"failed",
	"cancelled",
	"cancelling",
	"dependency failed",
]);

export function isPaperReadDependencyFailure(job: JobChangedSnapshot): boolean {
	return (
		job.kind === "paperRead" &&
		job.state === "skipped" &&
		job.phase === "dependency failed"
	);
}

export function jobFailureMessage(job: JobChangedSnapshot): string | undefined {
	if (isPaperReadDependencyFailure(job))
		return i18n.t("app:tasks.paperReadLayoutFailed");
	const error = job.error?.trim();
	if (error && job.kind === "downloadAssets" && job.phase) {
		return i18n.t(`app:openreviewDownload.${job.phase}`, {
			defaultValue: error,
		});
	}
	return error || undefined;
}

/**
 * The job's status text: executors report their localized phase (the legacy
 * `setDetail`), which the row shows while running and keeps once settled.
 */
function statusDetail(job: JobChangedSnapshot): string | undefined {
	const phase = job.phase?.trim();
	if (!phase || LIFECYCLE_PHASES.has(phase)) return undefined;
	return phase;
}

/** Absent / zero progress stays indeterminate so the ring keeps spinning. */
function panelProgress(job: JobChangedSnapshot): number | null {
	return typeof job.progress === "number" && job.progress > 0
		? job.progress
		: null;
}

function layoutTranslatePurpose(params: unknown): string | undefined {
	if (!params || typeof params !== "object") return undefined;
	const purpose = (params as { purpose?: unknown }).purpose;
	return typeof purpose === "string" ? purpose : undefined;
}

function jobPanelTitle(job: JobChangedSnapshot): string {
	switch (job.kind) {
		case "import":
			return importPanelTitle(job.params);
		case "layoutTranslate":
			return layoutTranslatePurpose(job.params) === "complete"
				? i18n.t("app:tasks.layoutTranslateComplete")
				: i18n.t(JOB_UI_META.layoutTranslate.titleKey);
		case "metadataRefresh":
			return jobParams(job.params).mode === "citations"
				? i18n.t("sidebar:papersLibrary.refreshCitationsTaskTitle")
				: i18n.t(JOB_UI_META.metadataRefresh.titleKey);
		case "libraryIo":
			return jobParams(job.params).op === "export"
				? i18n.t("app:tasks.libraryExport")
				: i18n.t(JOB_UI_META.libraryIo.titleKey);
		default:
			return i18n.t(JOB_UI_META[job.kind].titleKey);
	}
}

/**
 * Renderer-executed jobs carry their panel identity in `params`: imports their
 * flow (`mode`) plus source identifiers, library jobs their operation.
 */
type JobParams = {
	textsCount?: number;
	entriesCount?: number;
	firstFile?: string;
	papersCount?: number;
	syncPathsCount?: number;
	mode?: string;
	text?: string;
	title?: string;
	id?: string;
	detail?: string;
	op?: string;
};

function jobParams(params: unknown): JobParams {
	return (params && typeof params === "object" ? params : {}) as JobParams;
}

function importPanelTitle(params: unknown): string {
	switch (jobParams(params).mode) {
		case "skillLookup":
			return i18n.t("app:tasks.skillLookup");
		case "skill":
			return i18n.t("sidebar:lookup.skillImportTask");
		case "localPdf":
			return i18n.t("app:tasks.importPdf");
		case "plaza":
			return i18n.t("app:plazaImport.taskTitle");
		case "coolNotes":
			return i18n.t("app:coolPapers.fetchTask");
		case "lookupBatch":
			return i18n.t("sidebar:lookup.batchTask");
		default:
			return i18n.t("app:tasks.lookupImport");
	}
}

function importPanelDetail(job: JobChangedSnapshot): string | undefined {
	const p = jobParams(job.params);
	switch (p.mode) {
		case "lookup":
			// Prefer a resolved title once the executor reports it via params;
			// never surface the raw identifier / URL as the row subject.
			return p.title?.trim().slice(0, 80) || undefined;
		case "lookupBatch":
			// Executor reports the imported count as the phase; the checklist
			// size is retained in the summary for the panel.
			return (
				p.title?.trim().slice(0, 80) ||
				(p.textsCount != null ? String(p.textsCount) : undefined)
			);
		case "plaza":
			return (p.title?.trim() || "").slice(0, 80) || undefined;
		case "coolNotes":
			return (
				(p.title?.trim() || paperTaskLabel(job.paperPath) || "").slice(0, 80) ||
				undefined
			);
		case "localPdf": {
			const first = p.firstFile;
			const extra = (p.entriesCount ?? 0) - 1;
			if (!first) return undefined;
			return extra > 0 ? `${first} +${extra}` : first;
		}
		default:
			return undefined;
	}
}

/** Connector rows are titled after the paper the attachment belongs to. */
/**
 * Stable paper subject for the row (title preferred). Kept across status /
 * byte-progress updates so the panel does not fall back to `papers/<id>`.
 * `taskPaperPaths` lets progress events re-resolve after a late catalog refresh.
 */
const taskSubjects = new Map<string, string>();
const taskPaperPaths = new Map<string, string>();
function rememberTaskSubject(
	jobId: string,
	subject: string | undefined,
	paperPath?: string | null,
): void {
	const trimmed = subject?.trim();
	if (trimmed) taskSubjects.set(jobId, trimmed);
	const path = paperPath?.trim();
	if (path) taskPaperPaths.set(jobId, path);
}

function resolveTaskSubject(jobId: string): string | undefined {
	const path = taskPaperPaths.get(jobId);
	if (path) {
		const fresh = paperTaskLabel(path);
		if (fresh) {
			taskSubjects.set(jobId, fresh);
			return fresh;
		}
	}
	return taskSubjects.get(jobId);
}

function clearTaskSubject(jobId: string): void {
	taskSubjects.delete(jobId);
	taskPaperPaths.delete(jobId);
}

function jobPanelDetail(job: JobChangedSnapshot): string | undefined {
	if (job.kind === "import") return importPanelDetail(job);
	if (job.kind === "modelDownload") {
		return i18n.t("app:tasks.layoutModelDetail");
	}
	if (job.kind === "metadataRefresh") {
		const params = jobParams(job.params);
		// Covers only the queued window: the executor reports real counts as soon as it starts.
		if (params.mode === "citations") {
			return i18n.t("sidebar:papersLibrary.refreshCitationsTaskDetail", {
				current: 0,
				total: params.syncPathsCount ?? 0,
				updated: 0,
				failed: 0,
				empty: 0,
			});
		}
		return i18n.t("sidebar:papersLibrary.refreshMetadataTaskDetail", {
			current: 0,
			total: params.papersCount ?? 0,
			updated: 0,
			failed: 0,
			empty: 0,
		});
	}
	// Vault-scope kinds carry no paper target.
	if (job.kind === "citingScan" || job.kind === "libraryIo") return undefined;
	return paperTaskLabel(job.paperPath);
}

/**
 * Subject used when composing status / progress onto the row.
 */
function jobPanelSubject(job: JobChangedSnapshot): string | undefined {
	if (job.kind === "import") return importPanelDetail(job);
	if (
		job.kind === "citingScan" ||
		job.kind === "libraryIo" ||
		job.kind === "modelDownload" ||
		job.kind === "metadataRefresh"
	) {
		return undefined;
	}
	return paperTaskLabel(job.paperPath);
}

let projectionSubscription: (() => void) | null = null;

/**
 * Single global `job:changed` → background-tasks-panel projection (§7.6).
 * Mirrors projected JobCenter jobs into the task store keyed by job id, and
 * routes panel cancellation to `job_cancel`.
 */
export function startJobTaskProjection(): void {
	if (projectionSubscription) return;
	projectionSubscription = subscribeJobs((job, source) => {
		// A historical failure must not expand the panel on startup.
		if (
			source === "snapshot" &&
			isTerminalJobState(job.state) &&
			!getBackgroundTasksSnapshot().tasks.some((task) => task.id === job.id)
		)
			return;
		projectJobToBackgroundTask(job);
	});
}

export function stopJobTaskProjection(): void {
	projectionSubscription?.();
	projectionSubscription = null;
	taskSubjects.clear();
	taskPaperPaths.clear();
}

/**
 * Reconcile projected HUD rows when the window switches or closes a vault:
 * drops foreign-vault rows (preserving global jobs like `modelDownload`) and
 * re-projects currently active jobs belonging to the new vault.
 */
export function reconcileProjectedJobsForVault(
	activeVaultOverride?: string | null,
): void {
	for (const { id, jobScope } of getBackgroundTasksSnapshot().tasks) {
		if (
			jobScope &&
			!matchesActiveVault(
				jobScope.vaultId,
				jobScope.vaultPath,
				activeVaultOverride,
			)
		) {
			removeBackgroundTask(id);
			clearTaskSubject(id);
		}
	}
	for (const job of activeJobs()) {
		if (matchesActiveVault(job.vaultId, job.vaultPath, activeVaultOverride)) {
			projectJobToBackgroundTask(job, activeVaultOverride);
		}
	}
}

export function projectJobToBackgroundTask(
	job: JobChangedSnapshot,
	activeVaultOverride?: string | null,
): void {
	if (JOB_UI_META[job.kind].surface !== "panel") return;
	if (!matchesActiveVault(job.vaultId, job.vaultPath, activeVaultOverride)) {
		return;
	}
	const title = jobPanelTitle(job);
	const subject = jobPanelSubject(job);
	const detail = jobPanelDetail(job);
	const icon = jobRowIcon(job);
	const status = statusDetail(job);
	const progress = panelProgress(job);
	switch (job.state) {
		case "queued":
		case "running": {
			const existing = getBackgroundTasksSnapshot().tasks.find(
				(task) => task.id === job.id,
			);
			if (existing && isFinishedBackgroundTask(existing)) {
				return;
			}
			// Imports carry their subject in params; do not
			// bind their parent-dir paperPath into the re-resolve map.
			rememberTaskSubject(
				job.id,
				subject,
				job.kind === "import" ? null : job.paperPath,
			);
			const remembered = resolveTaskSubject(job.id);
			const rowDetail = joinTaskDetail(remembered, status ?? detail);
			const paperPath = job.kind === "import" ? null : (job.paperPath ?? null);
			upsertActiveBackgroundTask({
				jobScope: {
					vaultId: job.vaultId ?? "",
					vaultPath: job.vaultPath ?? "",
				},
				id: job.id,
				kind: job.kind,
				title,
				status: job.state === "running" ? "running" : "queued",
				detail: rowDetail,
				paperPath,
				icon,
				// Byte progress (`job:progress`) owns the bar for download/import
				// rows, so an absent job progress must not reset it to indeterminate.
				progress: progress === null ? undefined : progress,
				// A running native file picker cannot be stopped by the scheduler.
				onCancel:
					job.kind === "libraryIo" && job.state === "running"
						? undefined
						: () => requestJobCancel(job.id),
				...(job.phase === "cancelling" ? { cancelPending: true } : {}),
			});
			return;
		}
		case "succeeded":
		case "skipped":
			if (isPaperReadDependencyFailure(job)) {
				failBackgroundTask(job.id, jobFailureMessage(job) || title);
				clearTaskSubject(job.id);
				return;
			}
			completeBackgroundTask(
				job.id,
				joinTaskDetail(resolveTaskSubject(job.id), status ?? detail),
			);
			clearTaskSubject(job.id);
			return;
		case "failed":
			failBackgroundTask(job.id, jobFailureMessage(job) || title);
			clearTaskSubject(job.id);
			return;
		case "cancelled":
			confirmBackgroundTaskCancelled(job.id);
			clearTaskSubject(job.id);
			return;
	}
}

export function requestJobCancel(jobId: string): void {
	void callCommand(() => commands.jobCancel(jobId), {
		fallback: "job cancellation failed",
	})
		.then(async (accepted) => {
			// Only re-fetch when the Host rejected the cancel (e.g. a terminal
			// raced the click); an accepted cancel will deliver `job:changed`.
			if (!accepted) {
				const job = await refreshJob(jobId);
				if (job?.phase !== "cancelling")
					updateBackgroundTask(jobId, { cancelPending: false });
			}
		})
		.catch(async (error) => {
			const job = await refreshJob(jobId).catch(() => undefined);
			if (job?.phase !== "cancelling")
				updateBackgroundTask(jobId, { cancelPending: false });
			notifyError(errorText(error));
		});
}

let progressSubscription: (() => void) | null = null;

/**
 * Single global `job:progress` listener, routed by task id (= job id) onto
 * the projected panel rows. Host runners (model download) and Host commands
 * driven by renderer executors (asset downloads, citing scans, import
 * batches) report byte/count progress under their JobCenter job id.
 */
export function startJobProgressListener(): void {
	if (progressSubscription) return;
	progressSubscription = listenEventSafe(events.jobProgress, handleJobProgress);
}

export function stopJobProgressListener(): void {
	progressSubscription?.();
	progressSubscription = null;
}

function handleJobProgress(payload: JobProgressEvent): void {
	const id = payload.taskId;
	const task = getBackgroundTasksSnapshot().tasks.find((t) => t.id === id);
	if (!task || isFinishedBackgroundTask(task)) return;
	const subject = resolveTaskSubject(id);
	const { downloadedBytes, totalBytes, currentCount, totalCount } = payload;
	if (payload.phase === "parse" || payload.phase === "latex-extract") {
		updateBackgroundTask(id, {
			progress: mapDownloadProgress(payload.phase, payload.progress),
			detail: joinTaskDetail(subject, phaseLabel(payload.phase)),
		});
		return;
	}
	if (currentCount != null && totalCount != null) {
		updateBackgroundTask(id, {
			progress: payload.progress,
			detail: joinTaskDetail(
				subject,
				i18n.t("app:tasks.batchProgress", {
					phase: phaseLabel(payload.phase),
					current: currentCount,
					total: totalCount,
				}),
			),
		});
		return;
	}
	updateBackgroundTask(id, {
		progress: mapDownloadProgress(payload.phase, payload.progress),
		detail: joinTaskDetail(
			subject,
			totalBytes == null
				? i18n.t("app:tasks.downloadBytesUnknown", {
						phase: phaseLabel(payload.phase),
						downloaded: formatBytes(downloadedBytes),
					})
				: i18n.t("app:tasks.downloadBytes", {
						phase: phaseLabel(payload.phase),
						downloaded: formatBytes(downloadedBytes),
						total: formatBytes(totalBytes),
					}),
		),
	});
}
