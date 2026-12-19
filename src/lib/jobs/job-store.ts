/** One Host job stream per WebView. Local activities and byte progress belong
 * to the task panel and never enter this store. */
import {
	commands,
	events,
	type JobSnapshot,
	type JobState,
} from "@/generated/bindings";
import { errorText } from "@/lib/core/error";
import { callCommand } from "@/lib/platform/ipc";
import { logger } from "@/lib/platform/logger";
import { isTauri } from "@/lib/platform/tauri";

type Listener = (job: JobSnapshot, source: "live" | "snapshot") => void;
const listeners = new Set<Listener>();
const active = new Map<string, JobSnapshot>();
const finished = new Map<string, JobSnapshot>();
const MAX_FINISHED = 256;

export function isTerminalJobState(state: JobState): boolean {
	return (
		state === "succeeded" ||
		state === "cancelled" ||
		state === "failed" ||
		state === "skipped"
	);
}

export function activeJobs(): JobSnapshot[] {
	return [...active.values()];
}

function deliver(listener: Listener, ...args: Parameters<Listener>): void {
	try {
		listener(...args);
	} catch (error) {
		logger.warn("job observer failed", { error: errorText(error) });
	}
}

function accept(job: JobSnapshot, source: "live" | "snapshot"): void {
	const previous = active.get(job.id);
	if (finished.has(job.id)) return;
	const prevSeq = typeof previous?.seq === "number" ? previous.seq : 0;
	const nextSeq = typeof job.seq === "number" ? job.seq : 0;
	// Monotonic wire revision: drop stale or duplicate snapshots once both carry
	// positive revisions. Synthetic/test fixtures with seq === 0 fall back below.
	if (previous && prevSeq > 0 && nextSeq > 0 && nextSeq <= prevSeq) {
		return;
	}
	if (isTerminalJobState(job.state)) {
		// An observed active job may settle before the initial list returns.
		// Deliver that transition once even if its live event was missed.
		// Pure history must neither trigger notifications nor evict live jobs.
		if (active.delete(job.id)) source = "live";
		if (source === "live") finished.set(job.id, job);
		if (finished.size > MAX_FINISHED) {
			const oldest = finished.keys().next().value;
			if (oldest !== undefined) finished.delete(oldest);
		}
	} else {
		// Fallback ordering guard when snapshots omit positive wire revisions
		// (e.g. unit tests mocking JobSnapshot without `seq`).
		if (
			previous &&
			(prevSeq === 0 || nextSeq === 0) &&
			((previous.phase === "cancelling" && job.phase !== "cancelling") ||
				(source === "snapshot" &&
					previous.state === job.state &&
					job.phase !== "cancelling") ||
				(job.state === "queued" && previous.state === "running"))
		)
			return;
		active.set(job.id, job);
	}
	for (const listener of [...listeners]) {
		if (listeners.has(listener)) deliver(listener, job, source);
	}
}

function listJobs(jobId?: string) {
	return callCommand(
		() => commands.jobList(jobId ? { jobId } : { activeOnly: true }),
		{
			fallback: "job list failed",
		},
	);
}

export async function refreshJob(id: string) {
	const jobs = await listJobs(id);
	const job = jobs.find((item) => item.id === id);
	if (job) accept(job, "snapshot");
	return job;
}

function observe() {
	let stopped = false;
	let failed = false;
	let unlisten: (() => void) | undefined;
	const ready = (async () => {
		const off = await events.jobChanged.listen(({ payload }) => {
			if (!stopped) accept(payload.job, "live");
		});
		if (stopped) off();
		else unlisten = off;
	})();
	void ready.catch(() => {
		failed = true;
	});
	let initialPromise: Promise<void> | null = null;
	const ensureInitial = (): Promise<void> => {
		if (initialPromise) return initialPromise;
		const run = ready
			.then(async () => {
				if (stopped) return;
				const before = new Set(active.keys());
				const jobs = await listJobs();
				for (const job of jobs ?? []) {
					if (stopped) return;
					before.delete(job.id);
					accept(job, "snapshot");
				}
				// The initial active-only query can race a missed terminal update.
				for (const id of before) {
					if (stopped) return;
					if (active.has(id)) await refreshJob(id);
				}
			})
			.catch((error) => {
				// Clear so a transient `jobList` failure does not leave
				// `observation.initial` permanently rejected once Host recovers.
				if (initialPromise === run) initialPromise = null;
				throw error;
			});
		initialPromise = run;
		return run;
	};
	void ensureInitial().catch((error) => {
		if (!stopped)
			logger.warn("job observation failed", { error: errorText(error) });
	});
	return {
		ready,
		get initial() {
			return ensureInitial();
		},
		get failed() {
			return failed;
		},
		stop() {
			stopped = true;
			unlisten?.();
		},
	};
}

let observation: ReturnType<typeof observe> | undefined;

/** Late subscribers see active work, never a replay of old completion toasts. */
export function subscribeJobs(listener: Listener): () => void {
	if (!isTauri()) return () => {};
	if (!observation || observation.failed) observation = observe();
	const subscription: Listener = (job, source) => listener(job, source);
	listeners.add(subscription);
	for (const job of active.values()) deliver(subscription, job, "snapshot");
	return () => {
		if (!listeners.delete(subscription) || listeners.size) return;
		observation?.stop();
		observation = undefined;
		active.clear();
		finished.clear();
	};
}

export function subscribeLiveJobs(
	listener: (job: JobSnapshot) => void,
): () => void {
	return subscribeJobs((job, source) => {
		if (source === "live") listener(job);
	});
}

/** Subscribe before waiting, and keep that subscription until disposal. */
export function jobsReady(): Promise<void> {
	return observation?.ready ?? Promise.reject(new Error("No job observer"));
}

/** Offer recovery needs the listening barrier and the initial active list. */
export async function initialActiveJobs(): Promise<JobSnapshot[]> {
	if (!observation) throw new Error("No job observer");
	await observation.initial;
	return activeJobs();
}

export function jobSnapshot(id: string) {
	return active.get(id) ?? finished.get(id);
}

/** Cancelling observation never cancels the Host job. */
export function waitForTerminal(
	job: JobSnapshot,
	signal?: AbortSignal,
): Promise<JobSnapshot> {
	if (signal?.aborted) return Promise.reject(signal.reason);
	if (isTerminalJobState(job.state)) return Promise.resolve(job);
	if (!isTauri()) return Promise.reject(new Error("Host jobs require Tauri"));
	const cached = finished.get(job.id);
	if (cached) return Promise.resolve(cached);
	return new Promise<JobSnapshot>((resolve, reject) => {
		let done = false;
		let stop: (() => void) | undefined;
		stop = subscribeJobs((next) => {
			if (next.id === job.id && isTerminalJobState(next.state)) settle(next);
		});
		if (done) return stop();
		function abort() {
			settle(null, signal?.reason);
		}
		function settle(next: JobSnapshot | null, error?: unknown) {
			if (done) return;
			done = true;
			signal?.removeEventListener("abort", abort);
			stop?.();
			if (next) resolve(next);
			else reject(error);
		}
		signal?.addEventListener("abort", abort, { once: true });
		void (async () => {
			const stream = observation;
			if (!stream) throw new Error("No job observer");
			await stream.ready;
			if (done || active.has(job.id)) return;
			// A failed initial list does not break a healthy live subscription.
			await stream.initial.catch(() => {});
			if (done || active.has(job.id)) return;
			// An observer may already have been running when this caller
			// enqueued the job, or have evicted its terminal snapshot.
			const jobs = await listJobs(job.id);
			if (done) return;
			const next = jobs.find((item) => item.id === job.id);
			if (!next) throw new Error("Job no longer available");
			accept(next, "snapshot");
		})().catch((error) => settle(null, error));
	});
}
