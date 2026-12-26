import { afterEach, describe, expect, it, vi } from "vitest";
import { createKeyedWorkQueue } from "@/lib/core/keyed-work-queue";
import { createLinkedAbortController } from "@/lib/lifecycle/scope";
import { createVisiblePageCountScanner } from "@/lib/pdf/page-count";

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe("createLinkedAbortController", () => {
	it("aborts when any parent aborts, handles already-aborted parents, and detaches on dispose", () => {
		const parentA = new AbortController();
		const parentB = new AbortController();
		const linked = createLinkedAbortController(parentA.signal, parentB.signal);
		expect(linked.signal.aborted).toBe(false);
		parentB.abort();
		expect(linked.signal.aborted).toBe(true);

		const already = createLinkedAbortController(parentB.signal);
		expect(already.signal.aborted).toBe(true);

		const parentC = new AbortController();
		const detached = createLinkedAbortController(parentC.signal);
		detached.dispose();
		parentC.abort();
		expect(detached.signal.aborted).toBe(false);
	});
});

describe("createKeyedWorkQueue", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("coalesces concurrent consumers, bounds concurrency, and evicts abandoned queued jobs", async () => {
		const queue = createKeyedWorkQueue<string>({ concurrency: 1 });
		const started: string[] = [];
		const gateA = deferred<string>();
		const gateB = deferred<string>();
		const gateC = deferred<string>();

		const c1 = new AbortController();
		const c2 = new AbortController();
		const pA1 = queue.enqueue(
			"a",
			async () => {
				started.push("a");
				return gateA.promise;
			},
			c1.signal,
		);
		const pA2 = queue.enqueue(
			"a",
			async () => {
				started.push("a-duplicate");
				return "dup";
			},
			c2.signal,
		);

		const bCtrl = new AbortController();
		const pB = queue.enqueue(
			"b",
			async () => {
				started.push("b");
				return gateB.promise;
			},
			bCtrl.signal,
		);
		const pC = queue.enqueue("c", async () => {
			started.push("c");
			return gateC.promise;
		});

		// Wait one microtask for job "a" to start.
		await Promise.resolve();
		expect(started).toEqual(["a"]);

		// Aborting one of two consumers keeps "a" running for the second.
		c1.abort();
		expect(await pA1).toBeNull();

		// Aborting queued job "b" evicts it before it ever starts.
		bCtrl.abort();
		expect(await pB).toBeNull();

		gateA.resolve("done-a");
		expect(await pA2).toBe("done-a");

		// "c" runs immediately after "a", completely skipping evicted "b".
		await vi.waitFor(() => expect(started).toEqual(["a", "c"]));
		gateC.resolve("done-c");
		expect(await pC).toBe("done-c");
	});

	it("backs off per key after failure without penalizing aborts and recovers from sync throws", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
		const queue = createKeyedWorkQueue<string | null>({
			concurrency: 1,
			failureCooldownMs: 5_000,
			shouldBackOff: (v) => v === null,
		});
		let runs = 0;

		// Sync throw releases concurrency slot and triggers cooldown.
		const failed = await queue.enqueue("bad", () => {
			runs += 1;
			throw new Error("boom");
		});
		expect(failed).toBeNull();
		expect(runs).toBe(1);

		// Within cooldown: skipped immediately.
		expect(
			await queue.enqueue("bad", async () => {
				runs += 1;
				return "ok";
			}),
		).toBeNull();
		expect(runs).toBe(1);

		// After cooldown expires: retried cleanly.
		vi.advanceTimersByTime(5_001);
		expect(
			await queue.enqueue("bad", async () => {
				runs += 1;
				return "recovered";
			}),
		).toBe("recovered");
		expect(runs).toBe(2);

		// Aborted run does NOT enter cooldown.
		const abortCtrl = new AbortController();
		const gate = deferred<string>();
		const abortedPromise = queue.enqueue(
			"cancelable",
			async (signal) => {
				runs += 1;
				signal.addEventListener("abort", () =>
					gate.reject(new Error("aborted")),
				);
				return gate.promise;
			},
			abortCtrl.signal,
		);
		await Promise.resolve();
		abortCtrl.abort();
		expect(await abortedPromise).toBeNull();

		expect(
			await queue.enqueue("cancelable", async () => {
				runs += 1;
				return "immediate-retry";
			}),
		).toBe("immediate-retry");
	});
});

describe("createVisiblePageCountScanner", () => {
	it("serializes probes, cancels off-screen rows without restarting visible ones, and aborts on session dispose", async () => {
		const session = new AbortController();
		const started: string[] = [];
		const gates = new Map<string, ReturnType<typeof deferred<number | null>>>();
		const results: Array<[string, number | null]> = [];

		const scanner = createVisiblePageCountScanner({
			vaultPath: "/vault",
			sessionSignal: session.signal,
			onResult: (key, count) => results.push([key, count]),
			probe: async (absPath, signal) => {
				const key = absPath.replace(/^\/vault\//, "");
				started.push(key);
				const g = deferred<number | null>();
				gates.set(key, g);
				signal?.addEventListener("abort", () => g.resolve(null), {
					once: true,
				});
				return g.promise;
			},
		});

		scanner.sync(new Set(["papers/a", "papers/b", "papers/c"]));
		await Promise.resolve();
		expect(started).toEqual(["papers/a"]);

		// Scroll past "papers/b" (queued) while keeping "papers/a" visible and adding "papers/d".
		scanner.sync(new Set(["papers/a", "papers/c", "papers/d"]));
		gates.get("papers/a")?.resolve(12);
		await vi.waitFor(() => expect(started).toEqual(["papers/a", "papers/c"]));
		expect(results).toEqual([["papers/a", 12]]);

		// Vault switch aborts in-flight "papers/c" and prevents "papers/d" from starting.
		session.abort();
		await Promise.resolve();
		await Promise.resolve();
		expect(started).toEqual(["papers/a", "papers/c"]);
		expect(results).toEqual([["papers/a", 12]]);
		scanner.dispose();
	});
});
