import { LruCache } from "@/lib/core/lru-cache";

export type KeyedWorkQueueOptions<T> = {
	/** Maximum concurrent executions. Defaults to 1. */
	concurrency?: number;
	/** Optional cooldown (ms) after a failed or empty result before retrying the same key. */
	failureCooldownMs?: number;
	/** Maximum keys tracked in the failure cooldown table. Defaults to 512. */
	maxCooldownEntries?: number;
	/** Return true when a resolved value should trigger failure cooldown. */
	shouldBackOff?: (value: T) => boolean;
};

export type KeyedWorkQueue<T> = {
	/**
	 * Enqueue or join an in-flight job for `key`.
	 * Returns `null` when aborted, in cooldown, or when `run` rejects.
	 * Evicts a queued job (or aborts a running one) as soon as all consumers abort.
	 */
	enqueue(
		key: string,
		run: (signal: AbortSignal) => Promise<T>,
		signal?: AbortSignal,
	): Promise<T | null>;
	/** Drop any recorded failure cooldown for `key`. */
	clearCooldown(key: string): void;
};

type QueuedJob<T> = {
	key: string;
	run: (signal: AbortSignal) => Promise<T>;
	controller: AbortController;
	consumers: Set<(value: T | null) => void>;
};

/**
 * Bounded-concurrency, keyed background work queue with consumer-driven
 * cancellation and optional per-key failure backoff.
 */
export function createKeyedWorkQueue<T>(
	options: KeyedWorkQueueOptions<T> = {},
): KeyedWorkQueue<T> {
	const concurrency = Math.max(1, options.concurrency ?? 1);
	const failureCooldownMs = Math.max(0, options.failureCooldownMs ?? 0);
	const shouldBackOff = options.shouldBackOff;
	const retryAfter = new LruCache<string, number>(
		options.maxCooldownEntries ?? 512,
	);
	const jobs = new Map<string, QueuedJob<T>>();
	const pending = new Set<QueuedJob<T>>();
	let running = 0;

	function drain(): void {
		while (running < concurrency) {
			const next = pending.values().next();
			if (next.done) return;
			const job = next.value;
			pending.delete(job);
			if (job.controller.signal.aborted || job.consumers.size === 0) {
				if (jobs.get(job.key) === job) jobs.delete(job.key);
				continue;
			}
			running += 1;
			void (async () => {
				let ok = false;
				let value: T | null = null;
				try {
					if (job.controller.signal.aborted || job.consumers.size === 0) return;
					value = await job.run(job.controller.signal);
					ok = true;
				} catch {
					ok = false;
					value = null;
				} finally {
					running -= 1;
					if (jobs.get(job.key) === job) jobs.delete(job.key);
					if (!job.controller.signal.aborted) {
						const failed =
							!ok || (shouldBackOff ? shouldBackOff(value as T) : false);
						if (failed && failureCooldownMs > 0) {
							retryAfter.set(job.key, Date.now() + failureCooldownMs);
						}
						const result = ok ? value : null;
						for (const finish of [...job.consumers]) finish(result);
					}
					drain();
				}
			})();
		}
	}

	return {
		clearCooldown(key) {
			retryAfter.delete(key);
		},
		enqueue(key, run, signal) {
			if (signal?.aborted) return Promise.resolve(null);
			if (failureCooldownMs > 0 && (retryAfter.get(key) ?? 0) > Date.now()) {
				return Promise.resolve(null);
			}
			let job = jobs.get(key);
			if (!job) {
				job = {
					key,
					run,
					controller: new AbortController(),
					consumers: new Set(),
				};
				jobs.set(key, job);
				pending.add(job);
			}
			const activeJob = job;
			return new Promise<T | null>((resolve) => {
				let settled = false;
				const finish = (value: T | null) => {
					if (settled) return;
					settled = true;
					activeJob.consumers.delete(finish);
					signal?.removeEventListener("abort", cancel);
					resolve(value);
				};
				const cancel = () => {
					activeJob.consumers.delete(finish);
					if (activeJob.consumers.size === 0) {
						pending.delete(activeJob);
						if (jobs.get(key) === activeJob) jobs.delete(key);
						activeJob.controller.abort();
					}
					finish(null);
				};
				activeJob.consumers.add(finish);
				signal?.addEventListener("abort", cancel, { once: true });
				drain();
			});
		},
	};
}
