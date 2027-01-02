// @vitest-environment happy-dom

import { act, createElement, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePdfMarksIo } from "@/components/viewer/pdf/hooks/use-pdf-marks-io";
import type { PdfVisualSessionTrace } from "@/lib/pdf/agent-trace";
import type { PdfAskThread } from "@/lib/pdf/ask/types";
import type { PdfTranslateRecord } from "@/lib/pdf/translate/types";
import { deferred } from "./helpers/deferred";
import { mountHook } from "./helpers/mount";

const io = vi.hoisted(() => ({
	listAsks: vi.fn(),
	listTranslates: vi.fn(),
	listTraces: vi.fn(),
	localListeners: new Set<(path: string) => void>(),
	vaultListeners: new Set<(payload: { paths: string[] }) => void>(),
}));

vi.mock("@/lib/pdf/ask", () => ({
	listPdfAskThreads: (paper: string) => io.listAsks(paper),
}));

vi.mock("@/lib/pdf/translate", () => ({
	listPdfTranslates: (paper: string) => io.listTranslates(paper),
}));

vi.mock("@/lib/pdf/agent-trace", () => ({
	listPdfVisualTraces: (paper: string) => io.listTraces(paper),
}));

vi.mock("@/lib/pdf/selection/marks-io", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/pdf/selection/marks-io")>()),
	isRecentSelfWrite: () => false,
	subscribeLocalMarkWrites: (listener: (path: string) => void) => {
		io.localListeners.add(listener);
		return () => {
			io.localListeners.delete(listener);
		};
	},
}));

vi.mock("@/lib/vault/file-change-gate", () => ({
	listenVaultFileChangedGated: (
		handler: (payload: { paths: string[] }) => void,
	) => {
		io.vaultListeners.add(handler);
		return () => {
			io.vaultListeners.delete(handler);
		};
	},
}));

function makeAsk(id: string, updatedAt = "2026-01-01T00:00:00Z"): PdfAskThread {
	return {
		version: 1,
		kind: "ask",
		id,
		paperPath: "papers/a",
		createdAt: updatedAt,
		updatedAt,
		status: "open",
		anchor: {
			page: 1,
			rects: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.05 }],
			trigger: "selection",
		},
		messages: [
			{
				id: "m1",
				role: "user",
				content: "question",
				createdAt: updatedAt,
			},
		],
	};
}

function makeTrace(
	id: string,
	dataLen = 10,
	updatedAt = "2026-01-01T00:00:00Z",
): PdfVisualSessionTrace {
	return {
		version: 2,
		kind: "visual",
		id,
		paperPath: "papers/a",
		page: 1,
		rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }],
		comment: "note",
		image: { data: "x".repeat(dataLen), mimeType: "image/png" },
		createdAt: updatedAt,
		updatedAt,
	};
}

function makeTranslate(
	id: string,
	result = "translated",
	updatedAt = "2026-01-01T00:00:00Z",
): PdfTranslateRecord {
	return {
		version: 1,
		kind: "translate",
		id,
		paperPath: "papers/a",
		createdAt: updatedAt,
		updatedAt,
		page: 1,
		rects: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.05 }],
		result,
		pinned: true,
	};
}

describe("usePdfMarksIo", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		io.listAsks.mockReset().mockResolvedValue([]);
		io.listTranslates.mockReset().mockResolvedValue([]);
		io.listTraces.mockReset().mockResolvedValue([]);
		io.localListeners.clear();
		io.vaultListeners.clear();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("ignores stale initial load results after unmount", async () => {
		const asksGate = deferred<PdfAskThread[]>();
		const trsGate = deferred<PdfTranslateRecord[]>();
		const tracesGate = deferred<PdfVisualSessionTrace[]>();
		io.listAsks.mockReturnValue(asksGate.promise);
		io.listTranslates.mockReturnValue(trsGate.promise);
		io.listTraces.mockReturnValue(tracesGate.promise);

		const onAsksChangeRef = { current: vi.fn() };
		const onVisualTracesChangeRef = { current: vi.fn() };
		const h = mountHook(usePdfMarksIo, {
			paperAbsPath: "/vault/papers/a",
			isActive: true,
			onAsksChangeRef,
			onVisualTracesChangeRef,
		});
		await h.render();

		// Reset callback call counts from initial empty mount render.
		onAsksChangeRef.current.mockClear();
		onVisualTracesChangeRef.current.mockClear();

		await h.unmount();

		await act(async () => {
			asksGate.resolve([makeAsk("late-ask")]);
			trsGate.resolve([makeTranslate("late-tr")]);
			tracesGate.resolve([makeTrace("late-trace")]);
			await Promise.resolve();
			await Promise.resolve();
		});

		expect(onAsksChangeRef.current).not.toHaveBeenCalled();
		expect(onVisualTracesChangeRef.current).not.toHaveBeenCalled();
	});

	it("does not re-list marks over IPC on window.focus events", async () => {
		io.listAsks.mockResolvedValue([makeAsk("a1")]);
		io.listTraces.mockResolvedValue([makeTrace("t1", 1024)]);
		io.listTranslates.mockResolvedValue([makeTranslate("r1")]);

		const h = mountHook(usePdfMarksIo, {
			paperAbsPath: "/vault/papers/a",
			isActive: true,
			onAsksChangeRef: { current: undefined },
			onVisualTracesChangeRef: { current: undefined },
		});
		await h.render();

		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});

		expect(io.listAsks).toHaveBeenCalledTimes(1);
		expect(io.listTraces).toHaveBeenCalledTimes(1);
		expect(io.listTranslates).toHaveBeenCalledTimes(1);

		// Simulate repeated window focus switches — zero additional IPC reads!
		await act(async () => {
			window.dispatchEvent(new Event("focus"));
			window.dispatchEvent(new Event("focus"));
			window.dispatchEvent(new Event("focus"));
		});

		expect(io.listAsks).toHaveBeenCalledTimes(1);
		expect(io.listTraces).toHaveBeenCalledTimes(1);
		expect(io.listTranslates).toHaveBeenCalledTimes(1);

		await h.unmount();
	});

	it("refreshes on coalesced watcher events inside marks/ and ignores unrelated paths", async () => {
		io.listAsks.mockResolvedValue([]);
		io.listTraces.mockResolvedValue([]);
		io.listTranslates.mockResolvedValue([]);

		const h = mountHook(usePdfMarksIo, {
			paperAbsPath: "/vault/papers/a",
			isActive: true,
			onAsksChangeRef: { current: undefined },
			onVisualTracesChangeRef: { current: undefined },
		});
		await h.render();

		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});

		// Unrelated path should not trigger refresh
		await act(async () => {
			for (const listener of io.vaultListeners) {
				listener({ paths: ["/vault/papers/other/marks/x.json"] });
			}
			vi.advanceTimersByTime(300);
		});
		expect(io.listAsks).toHaveBeenCalledTimes(1);

		// Burst of two changes inside marks/ coalesces to one refresh
		io.listAsks.mockResolvedValue([makeAsk("new-ask")]);
		await act(async () => {
			for (const listener of io.vaultListeners) {
				listener({ paths: ["/vault/papers/a/marks/1.json"] });
				listener({ paths: ["/vault/papers/a/marks/2.json"] });
			}
			vi.advanceTimersByTime(250);
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(io.listAsks).toHaveBeenCalledTimes(2);
		expect(h.result.current.threads.map((t) => t.id)).toEqual(["new-ask"]);

		await h.unmount();
	});

	it("reuses unchanged marks without stringifying traces and detects equal-length edits", async () => {
		io.listAsks.mockResolvedValue([makeAsk("a1")]);
		io.listTraces.mockResolvedValue([makeTrace("t1", 5000)]);
		io.listTranslates.mockResolvedValue([
			{ ...makeTranslate("r1", "one"), updatedAt: undefined },
		]);
		const h = mountHook(usePdfMarksIo, {
			paperAbsPath: "/vault/papers/a",
			isActive: true,
			onAsksChangeRef: { current: undefined },
			onVisualTracesChangeRef: { current: undefined },
		});
		await h.render();
		const initial = h.result.current;
		const refresh = () =>
			act(async () => {
				for (const listener of io.vaultListeners) {
					listener({ paths: ["/vault/papers/a/marks/r1.json"] });
				}
				vi.advanceTimersByTime(250);
			});
		io.listTraces.mockResolvedValue([makeTrace("t1", 5000)]);
		io.listTranslates.mockResolvedValue([
			{ ...makeTranslate("r1", "one"), updatedAt: undefined },
		]);
		const stringifySpy = vi.spyOn(JSON, "stringify");
		try {
			await refresh();
			expect(stringifySpy).not.toHaveBeenCalled();
			expect(h.result.current.visualTraces).toBe(initial.visualTraces);
			expect(h.result.current.translates).toBe(initial.translates);
			io.listTranslates.mockResolvedValue([
				{ ...makeTranslate("r1", "two"), updatedAt: undefined },
			]);
			await refresh();
			expect(h.result.current.translates[0].result).toBe("two");
			expect(h.result.current.visualTraces).toBe(initial.visualTraces);
		} finally {
			stringifySpy.mockRestore();
			await h.unmount();
		}
	});

	it("loads initial marks cleanly under React StrictMode double-mount", async () => {
		const asksGate1 = deferred<PdfAskThread[]>();
		const asksGate2 = deferred<PdfAskThread[]>();
		let askCall = 0;
		io.listAsks.mockImplementation(() => {
			askCall += 1;
			return askCall === 1 ? asksGate1.promise : asksGate2.promise;
		});
		io.listTranslates.mockResolvedValue([]);
		io.listTraces.mockResolvedValue([]);

		(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);
		let latestThreads: PdfAskThread[] = [];
		function Probe() {
			latestThreads = usePdfMarksIo({
				paperAbsPath: "/vault/papers/a",
				isActive: true,
				onAsksChangeRef: { current: undefined },
				onVisualTracesChangeRef: { current: undefined },
			}).threads;
			return null;
		}

		await act(async () => {
			root.render(createElement(StrictMode, null, createElement(Probe)));
		});

		// StrictMode ran mount -> cleanup (cancelling call 1) -> remount (call 2).
		expect(io.listAsks).toHaveBeenCalledTimes(2);

		await act(async () => {
			asksGate1.resolve([makeAsk("dropped-run-1")]);
			asksGate2.resolve([makeAsk("strict-mode-ok")]);
			await Promise.resolve();
			await Promise.resolve();
		});

		expect(latestThreads.map((t) => t.id)).toEqual(["strict-mode-ok"]);

		await act(async () => {
			root.unmount();
		});
		container.remove();
	});

	it("catches up once when a backgrounded tab becomes active again", async () => {
		io.listAsks.mockResolvedValue([makeAsk("initial")]);
		io.listTraces.mockResolvedValue([]);
		io.listTranslates.mockResolvedValue([]);

		const h = mountHook(usePdfMarksIo, {
			paperAbsPath: "/vault/papers/a",
			isActive: true,
			onAsksChangeRef: { current: undefined },
			onVisualTracesChangeRef: { current: undefined },
		});
		await h.render();

		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(io.listAsks).toHaveBeenCalledTimes(1);

		// Tab goes to background — no refresh.
		await h.render({
			paperAbsPath: "/vault/papers/a",
			isActive: false,
			onAsksChangeRef: { current: undefined },
			onVisualTracesChangeRef: { current: undefined },
		});
		expect(io.listAsks).toHaveBeenCalledTimes(1);

		// External write occurs while backgrounded; tab reactivates — catches up once.
		io.listAsks.mockResolvedValue([makeAsk("initial"), makeAsk("bg-write")]);
		await h.render({
			paperAbsPath: "/vault/papers/a",
			isActive: true,
			onAsksChangeRef: { current: undefined },
			onVisualTracesChangeRef: { current: undefined },
		});
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(io.listAsks).toHaveBeenCalledTimes(2);
		expect(h.result.current.threads.map((t) => t.id)).toEqual([
			"initial",
			"bg-write",
		]);

		await h.unmount();
	});
});
