import type { LayoutAnalysisScope } from "@embedpdf/plugin-layout-analysis";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type LayoutTaskLike,
	runDocumentLayoutAnalysis,
} from "@/lib/pdf/layout/run-analysis";

type ProgressEvent = {
	payload: {
		requestId?: string;
		phase: string;
		extractedPages?: number;
		totalPages?: number;
	};
};

const mocks = vi.hoisted(() => ({
	listeners: [] as Array<(event: ProgressEvent) => void>,
	analyze: vi.fn(),
	cancel: vi.fn().mockResolvedValue(undefined),
	ui: vi.fn(),
	progress: vi.fn(),
	writeSidecar: vi.fn().mockResolvedValue(undefined),
	layout: { backend: "mineru" } as Record<string, unknown>,
}));

vi.mock("@/lib/platform/tauri", () => ({ isTauri: () => true }));
vi.mock("@/generated/bindings", () => ({
	commands: {
		layoutPaperIdentity: async () => ({ ok: true, data: "test-paper" }),
	},
	events: {
		layoutRemoteProgress: {
			listen: vi.fn(async (listener: (event: ProgressEvent) => void) => {
				mocks.listeners.push(listener);
				return vi.fn();
			}),
		},
	},
}));
vi.mock("@/lib/paper", () => ({
	findCanonicalPaperPdfPath: vi.fn().mockResolvedValue("/vault/papers/a/a.pdf"),
	localFileToArrayBuffer: vi
		.fn()
		.mockResolvedValue(new Uint8Array([1, 2, 3]).buffer),
}));
vi.mock("@/lib/pdf/layout/io", () => ({
	readLayoutSidecar: vi.fn().mockResolvedValue(null),
	writeLayoutSidecar: mocks.writeSidecar,
	writeLayoutIndexFromRaw: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/pdf/layout/model", () => ({ ensureLayoutModel: vi.fn() }));
vi.mock("@/lib/pdf/layout/store", () => ({
	setLayoutAnalysisUi: mocks.ui,
	setLayoutDocumentResult: vi.fn(),
}));
vi.mock("@/lib/pdf/layout/paddle", () => ({
	invokeLayoutRemoteAnalyzePdf: mocks.analyze,
	invokeLayoutRemoteCancel: mocks.cancel,
	paddlePageToRegions: vi.fn(() => []),
}));
vi.mock("@/lib/settings/store", () => ({
	loadSettings: () => ({ layout: mocks.layout }),
}));

const tasks: LayoutTaskLike[] = [];
const finish: Array<() => void> = [];

beforeEach(() => {
	vi.clearAllMocks();
	mocks.listeners.length = 0;
	mocks.layout = { backend: "mineru" };
	mocks.analyze.mockImplementation(
		() =>
			new Promise((resolve) => {
				finish.push(() => resolve({ pages: [] }));
			}),
	);
});

afterEach(async () => {
	for (const task of tasks.splice(0)) {
		task.abort({ type: "no-document", message: "cancelled" });
	}
	for (const resolve of finish.splice(0)) resolve();
	await Promise.resolve();
});

it("isolates retries from cancelled and unrelated remote progress", async () => {
	const scope = {} as LayoutAnalysisScope;
	const start = async () => {
		const task = await runDocumentLayoutAnalysis(scope, "same-document", {
			paperAbsPath: "/vault/papers/a",
			totalPages: 12,
			force: true,
			onJobProgress: mocks.progress,
		});
		expect(task).not.toBeNull();
		tasks.push(task as LayoutTaskLike);
		await vi.waitFor(() =>
			expect(mocks.analyze).toHaveBeenCalledTimes(tasks.length),
		);
		return task as LayoutTaskLike;
	};
	const first = await start();
	const firstId = mocks.analyze.mock.calls[0][0].requestId;
	const firstProgress = mocks.listeners[0];
	first.abort({ type: "no-document", message: "cancelled" });
	expect(mocks.cancel).toHaveBeenCalledWith(firstId);

	await start();
	const secondId = mocks.analyze.mock.calls[1][0].requestId;
	const secondProgress = mocks.listeners[1];
	expect(secondId).not.toBe(firstId);
	expect(mocks.analyze.mock.calls[1][0].pdfBase64).toBe(
		mocks.analyze.mock.calls[0][0].pdfBase64,
	);

	mocks.ui.mockClear();
	mocks.progress.mockClear();
	firstProgress({ payload: { requestId: firstId, phase: "pending" } });
	secondProgress({ payload: { requestId: firstId, phase: "pending" } });
	secondProgress({ payload: { phase: "pending" } });
	expect(mocks.ui).not.toHaveBeenCalled();
	expect(mocks.progress).not.toHaveBeenCalled();

	secondProgress({
		payload: {
			requestId: secondId,
			phase: "running",
			extractedPages: 6,
			totalPages: 12,
		},
	});
	expect(mocks.ui).toHaveBeenCalledWith(
		expect.objectContaining({ progress: 50, completed: 6, total: 12 }),
		"same-document",
		"/vault/papers/a",
	);
	// The same progress renews the JobCenter lease, not only the UI.
	expect(mocks.progress).toHaveBeenCalledWith({
		progress: 50,
		phase: "Analyzing layout…",
	});
});

const readyCfg = (apiKey: string) => ({
	apiKey,
	baseUrl: "",
	model: "",
	prompt: "",
	language: "ch",
	isOcr: false,
	selfHosted: false,
});

const waitTask = (task: LayoutTaskLike) =>
	new Promise<void>((resolve, reject) => {
		task.wait(
			() => resolve(),
			(e) =>
				reject(
					new Error(
						String((e.reason as { message?: string })?.message ?? e.reason),
					),
				),
		);
	});

it("switches once on layout_provider_unavailable and stops on non-availability errors or revoked policy", async () => {
	mocks.layout = {
		backend: "paddle",
		parserBackend: "local",
		remoteConcurrency: 1,
		autoFailover: true,
		providerConfigs: { paddle: readyCfg("p"), mineru: readyCfg("m") },
	} as typeof mocks.layout;
	const unavailable = Object.assign(new Error("Paddle job failed: 500"), {
		code: "layout_provider_unavailable",
	});
	const scope = {
		getPageLayout: () => ({ pageSize: { width: 600, height: 800 } }),
		getPageTextRuns: () => ({
			wait: (ok: (v: { runs: never[] }) => void) => ok({ runs: [] }),
		}),
	} as unknown as LayoutAnalysisScope;

	mocks.analyze.mockRejectedValueOnce(unavailable).mockResolvedValueOnce({
		pages: [{ boxes: [], widthPx: 600, heightPx: 800 }],
	});
	const okTask = await runDocumentLayoutAnalysis(scope, "failover-doc", {
		paperAbsPath: "/vault/papers/a",
		totalPages: 1,
		force: true,
	});
	await waitTask(okTask as LayoutTaskLike);
	expect(mocks.analyze.mock.calls.map((c) => c[0].provider)).toEqual([
		"paddle",
		"mineru",
	]);
	expect(mocks.writeSidecar).toHaveBeenCalledWith(
		"/vault/papers/a",
		expect.any(Array),
		"mineru-layout",
		expect.any(Object),
	);

	mocks.analyze.mockReset();
	mocks.analyze.mockRejectedValueOnce(
		Object.assign(new Error("invalid api key"), { code: "message" }),
	);
	const authTask = await runDocumentLayoutAnalysis(scope, "auth-doc", {
		paperAbsPath: "/vault/papers/a",
		totalPages: 1,
		force: true,
	});
	await expect(waitTask(authTask as LayoutTaskLike)).rejects.toThrow(
		"invalid api key",
	);
	expect(mocks.analyze).toHaveBeenCalledTimes(1);

	mocks.analyze.mockReset();
	mocks.analyze.mockImplementationOnce(async () => {
		mocks.layout = {
			...mocks.layout,
			autoFailover: false,
		} as typeof mocks.layout;
		throw unavailable;
	});
	const revokedTask = await runDocumentLayoutAnalysis(scope, "revoked-doc", {
		paperAbsPath: "/vault/papers/a",
		totalPages: 1,
		force: true,
	});
	await expect(waitTask(revokedTask as LayoutTaskLike)).rejects.toThrow("500");
	expect(mocks.analyze).toHaveBeenCalledTimes(1);
});
