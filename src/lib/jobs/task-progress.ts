/**
 * Lease-aware progress reporting for renderer-executed JobCenter tasks.
 *
 * The Host fails a renderer job after `RENDERER_JOB_TIMEOUT` (15 min) without a
 * non-terminal `job_report`; every report bumps the job `seq`, which renews
 * that lease. Two failure modes this helper closes:
 *
 * - Indeterminate phases (`progress: null`: model load, text-layer walk) used
 *   to be dropped, so a long silent stretch looked like a dead renderer.
 * - Repeating the same state on every store tick sent redundant IPC.
 *
 * Consecutive identical updates are deduped, reports are serialized so they
 * cannot reorder on the wire, and the latest state is repeated after a
 * keep-alive delay without a new update so silent work still renews the lease.
 */

export type TaskProgressUpdate = {
	/** Overall 0-100 progress, or null for an indeterminate phase. */
	progress?: number | null;
	/** Status text shown on the task row. */
	phase?: string | null;
};

export type TaskProgress = {
	progress: number | null;
	phase: string | null;
};

export type TaskProgressReport = (
	update: TaskProgress,
) => Promise<unknown> | unknown;

/** Well below the Host's 15 min renderer lease. */
export const TASK_PROGRESS_KEEPALIVE_MS = 5 * 60_000;

export type TaskProgressReporter = {
	/** Send a state change; consecutive identical states are dropped. */
	update: (update: TaskProgressUpdate) => void;
	/** Stop the keep-alive and wait for queued reports. Call from `finally`. */
	dispose: () => Promise<void>;
};

export function createTaskProgressReporter(
	report: TaskProgressReport,
	options?: {
		/** Status text for the first keep-alive before any update arrives. */
		initialPhase?: string | null;
		keepAliveMs?: number;
		/** Keep-alive stops once the job is aborted. */
		signal?: AbortSignal;
	},
): TaskProgressReporter {
	const keepAliveMs = options?.keepAliveMs ?? TASK_PROGRESS_KEEPALIVE_MS;
	let lastProgress: number | null = null;
	let lastPhase: string | null = options?.initialPhase?.trim() || null;
	let lastKey: string | null = null;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let chain: Promise<unknown> = Promise.resolve();
	let disposed = false;

	const armKeepAlive = () => {
		if (timer) clearTimeout(timer);
		timer = setTimeout(() => {
			timer = null;
			if (disposed || options?.signal?.aborted) return;
			send();
		}, keepAliveMs);
	};

	const send = () => {
		const progress = lastProgress;
		const phase = lastPhase;
		chain = chain
			.then(() => report({ progress, phase }))
			.catch(() => undefined);
		armKeepAlive();
	};

	const update = (next: TaskProgressUpdate) => {
		if (disposed) return;
		const progress = typeof next.progress === "number" ? next.progress : null;
		const phase = next.phase?.trim() || lastPhase;
		const key = `${progress ?? "null"}\u0000${phase ?? ""}`;
		if (key === lastKey) return;
		lastKey = key;
		lastProgress = progress;
		lastPhase = phase;
		send();
	};

	armKeepAlive();

	return {
		update,
		dispose: async () => {
			disposed = true;
			if (timer) clearTimeout(timer);
			timer = null;
			await chain;
		},
	};
}
