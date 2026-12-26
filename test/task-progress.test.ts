import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createTaskProgressReporter,
	TASK_PROGRESS_KEEPALIVE_MS,
} from "@/lib/jobs/task-progress";

describe("task progress reporter", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("dedupes consecutive identical updates but keeps indeterminate phases", async () => {
		const report = vi.fn();
		const reporter = createTaskProgressReporter(report);
		reporter.update({ progress: null, phase: "Preparing model…" });
		reporter.update({ progress: null, phase: "Preparing model…" });
		reporter.update({ progress: 10, phase: "Analyzing layout…" });
		reporter.update({ progress: 10, phase: "Analyzing layout…" });
		await reporter.dispose();
		expect(report.mock.calls.map(([update]) => update)).toEqual([
			{ progress: null, phase: "Preparing model…" },
			{ progress: 10, phase: "Analyzing layout…" },
		]);
	});

	it("repeats the latest state after a silent keep-alive interval", async () => {
		vi.useFakeTimers();
		const report = vi.fn();
		const reporter = createTaskProgressReporter(report, {
			initialPhase: "Analyzing layout…",
			keepAliveMs: 1000,
		});
		reporter.update({ progress: 42, phase: "Analyzing layout…" });
		await Promise.resolve();
		expect(report).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(999);
		expect(report).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(report).toHaveBeenCalledTimes(2);
		expect(report).toHaveBeenLastCalledWith({
			progress: 42,
			phase: "Analyzing layout…",
		});

		// A fresh update restarts the silence window.
		reporter.update({ progress: 43, phase: "Analyzing layout…" });
		await vi.advanceTimersByTimeAsync(999);
		expect(report).toHaveBeenCalledTimes(3);
		await reporter.dispose();
	});

	it("stops the keep-alive on dispose and on abort", async () => {
		vi.useFakeTimers();
		const report = vi.fn();
		const controller = new AbortController();
		const reporter = createTaskProgressReporter(report, {
			keepAliveMs: 1000,
			signal: controller.signal,
		});
		controller.abort();
		await vi.advanceTimersByTimeAsync(5000);
		expect(report).not.toHaveBeenCalled();
		await reporter.dispose();
		await vi.advanceTimersByTimeAsync(5000);
		expect(report).not.toHaveBeenCalled();
	});

	it("serializes reports so slow IPC cannot reorder progress", async () => {
		const calls: number[] = [];
		let releaseFirst: () => void = () => undefined;
		const firstReport = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const report = vi.fn((update: { progress: number | null }) => {
			calls.push(update.progress ?? -1);
			return calls.length === 1 ? firstReport : Promise.resolve();
		});
		const reporter = createTaskProgressReporter(report);
		reporter.update({ progress: 1 });
		reporter.update({ progress: 2 });
		await Promise.resolve();
		expect(calls).toEqual([1]);
		releaseFirst();
		await reporter.dispose();
		expect(calls).toEqual([1, 2]);
	});

	it("uses a keep-alive well inside the Host's 15 minute lease", () => {
		expect(TASK_PROGRESS_KEEPALIVE_MS).toBeLessThan(15 * 60_000);
	});
});
