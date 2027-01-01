import { afterEach, describe, expect, it, vi } from "vitest";
import {
	BackgroundTaskCancelledError,
	getBackgroundTasksSnapshot,
} from "@/lib/jobs/background-tasks";

const globalWithWindow = globalThis as typeof globalThis & {
	window?: { setTimeout: typeof setTimeout };
};
globalWithWindow.window = { setTimeout };

type FakeListener = (e: {
	event: string;
	id: number;
	payload: unknown;
}) => void;

const mocks = vi.hoisted(() => {
	type CommandSpy = ReturnType<typeof vi.fn>;
	type FakeListener = (e: {
		event: string;
		id: number;
		payload: unknown;
	}) => void;
	const commandSpies = new Map<string, CommandSpy>();
	const eventBindings = new Map<
		string,
		{ listeners: FakeListener[]; unlistens: CommandSpy[] }
	>();
	const bindingFor = (name: string) => {
		let binding = eventBindings.get(name);
		if (!binding) {
			binding = { listeners: [], unlistens: [] };
			eventBindings.set(name, binding);
		}
		return binding;
	};
	return {
		tauri: true,
		vaultPath: "/vault",
		restore: vi.fn(async () => ({ activeAttachments: [] as unknown[] })),
		switchVault: () => {},
		commandSpies,
		eventBindings,
		commandSpy: (name: string): CommandSpy => {
			let spy = commandSpies.get(name);
			if (!spy) {
				spy = vi.fn(async () => ({
					status: "ok",
					data: { ok: true, data: null },
				}));
				commandSpies.set(name, spy);
			}
			return spy;
		},
		bindingFor,
		emit: (name: string, payload: unknown) => {
			for (const listener of [...bindingFor(name).listeners]) {
				listener({ event: name, id: 1, payload });
			}
		},
	};
});

// Renderer jobs are offered to every window; these tests run as the winner.
mocks.commandSpy("jobRendererClaim").mockResolvedValue({
	status: "ok",
	data: { ok: true, data: { params: null } },
});

vi.mock("@/lib/platform/tauri", () => ({
	isTauri: () => mocks.tauri,
}));

vi.mock("@/lib/platform/ipc", () => ({
	callCommand: vi.fn(
		async (
			fn: () => Promise<{
				status: string;
				error?: { message?: string } | string;
				data: unknown;
			}>,
		) => {
			const res = await fn();
			if (res.status === "error") {
				const msg =
					typeof res.error === "string" ? res.error : res.error?.message;
				throw new Error(msg ?? "ipc error");
			}
			const inner = res.data as { ok?: boolean; data?: unknown } | null;
			if (inner && typeof inner === "object" && "ok" in inner) {
				if (!inner.ok) throw new Error("host error");
				return inner.data;
			}
			return res.data;
		},
	),
}));

vi.mock("@tauri-apps/api/webviewWindow", () => ({
	getCurrentWebviewWindow: () => ({ label: "main" }),
}));

vi.mock("@/generated/bindings", () => ({
	commands: new Proxy({} as Record<string, unknown>, {
		get: (_target, prop) =>
			typeof prop === "string" ? mocks.commandSpy(prop) : undefined,
	}),
	events: new Proxy({} as Record<string, unknown>, {
		get: (_target, prop) => {
			if (typeof prop !== "string") return undefined;
			const binding = mocks.bindingFor(prop);
			const listen = (cb: FakeListener) => {
				const unlisten = vi.fn(() => {
					const idx = binding.listeners.indexOf(cb);
					if (idx >= 0) binding.listeners.splice(idx, 1);
				});
				binding.listeners.push(cb);
				binding.unlistens.push(unlisten);
				return Promise.resolve(unlisten);
			};
			return Object.assign(() => ({ listen }), { listen });
		},
	}),
}));

vi.mock("@/lib/vault/store", () => ({
	getVaultPath: () => mocks.vaultPath,
	vaultStore: {
		subscribe: (
			fn: (
				next: { vaultPath: string },
				previous: { vaultPath: string },
			) => void,
		) => {
			mocks.switchVault = () => {
				const previous = mocks.vaultPath;
				mocks.vaultPath = "/another";
				fn({ vaultPath: mocks.vaultPath }, { vaultPath: previous });
			};
			return () => {};
		},
	},
}));
vi.mock("@/lib/paper/import/connector", () => ({
	connectorGetStatus: mocks.restore,
}));
vi.mock("@/lib/system/notifications", () => ({ notifySystem: vi.fn() }));
vi.mock("@/lib/platform/window-label", () => ({
	currentWindowLabel: () => "main",
}));

const handlers = vi.hoisted(() => ({
	lookup: vi.fn(async () => undefined),
	lookupBatch: vi.fn(async () => undefined),
	skill: vi.fn(async () => undefined),
	localPdf: vi.fn(async () => undefined),
	plaza: vi.fn(async () => undefined),
	coolNotes: vi.fn(async () => undefined),
}));

vi.mock("@/lib/paper/import-actions", () => ({
	runLookupImportJob: handlers.lookup,
	runLookupBatchImportJob: handlers.lookupBatch,
	runSkillImportJob: handlers.skill,
}));
vi.mock("@/lib/workspace/papers/local-pdf-import", () => ({
	runLocalPdfImportJob: handlers.localPdf,
}));

vi.mock("@/lib/plaza/import", () => ({
	runPlazaImportJob: handlers.plaza,
}));

vi.mock("@/lib/workspace/papers/coolpapers", () => ({
	runCoolNotesImportJob: handlers.coolNotes,
}));

import {
	startJobCenterExecutorListener,
	stopJobCenterExecutorListener,
} from "@/lib/jobs/job-center";
import { startConnectorProgressRelay } from "@/lib/paper/import/connector-tasks";
import { registerImportTaskExecutor } from "@/lib/workspace/papers/import-tasks";

const flush = () => new Promise((r) => setTimeout(r, 0));

function offer(jobId: string, kind: string, params: unknown) {
	mocks.commandSpy("jobRendererClaim").mockResolvedValueOnce({
		status: "ok",
		data: { ok: true, data: { params } },
	});
	mocks.emit("jobOffer", {
		jobId,
		kind,
		vaultPath: "/vault",
		paperPath: "papers",
		force: false,
		params: null,
	});
}

function reportCalls(jobId: string) {
	return mocks
		.commandSpy("jobReport")
		.mock.calls.map(
			([args]) => args as { jobId: string } & Record<string, unknown>,
		)
		.filter((args) => args.jobId === jobId);
}

describe("import job executor", () => {
	afterEach(async () => {
		stopJobCenterExecutorListener();
		vi.clearAllMocks();
		await flush();
		for (const binding of mocks.eventBindings.values()) {
			binding.listeners.length = 0;
			binding.unlistens.length = 0;
		}
	});

	it("dispatches by params.mode and reports success once", async () => {
		registerImportTaskExecutor();
		startJobCenterExecutorListener();
		await flush();

		offer("job-import-plaza", "import", { mode: "plaza", id: "abc" });
		await flush();

		expect(handlers.plaza).toHaveBeenCalledTimes(1);
		expect(handlers.lookup).not.toHaveBeenCalled();
		const ctx = handlers.plaza.mock.calls[0]?.[0];
		expect(ctx.jobId).toBe("job-import-plaza");
		expect(ctx.paperPath).toBe("papers");
		expect(reportCalls("job-import-plaza")).toEqual([
			{
				jobId: "job-import-plaza",
				instance: expect.any(String),
				progress: 100,
				phase: null,
				error: null,
				state: "succeeded",
				params: null,
				result: null,
			},
		]);
	});

	it("dispatches lookupBatch (chat-review checklist) to the batch executor", async () => {
		registerImportTaskExecutor();
		startJobCenterExecutorListener();
		await flush();

		offer("job-import-chat", "import", {
			mode: "lookupBatch",
			texts: ["arXiv:2603.29080", "https://doi.org/10.1038/nature12373"],
		});
		await flush();

		expect(handlers.lookupBatch).toHaveBeenCalledTimes(1);
		expect(handlers.lookup).not.toHaveBeenCalled();
		const ctx = handlers.lookupBatch.mock.calls[0]?.[0];
		expect(ctx.jobId).toBe("job-import-chat");
		expect(reportCalls("job-import-chat")).toEqual([
			{
				jobId: "job-import-chat",
				instance: expect.any(String),
				progress: 100,
				phase: null,
				error: null,
				state: "succeeded",
				params: null,
				result: null,
			},
		]);
	});

	it("reports a throwing handler as failed with its message", async () => {
		handlers.lookup.mockRejectedValueOnce(new Error("translator offline"));
		registerImportTaskExecutor();
		startJobCenterExecutorListener();
		await flush();

		offer("job-import-lookup", "import", { mode: "lookup", text: "10.1/x" });
		await flush();

		expect(reportCalls("job-import-lookup")).toEqual([
			{
				jobId: "job-import-lookup",
				instance: expect.any(String),
				progress: null,
				phase: null,
				error: "translator offline",
				state: "failed",
				params: null,
				result: null,
			},
		]);
	});

	it("reports cancellation without an error", async () => {
		handlers.localPdf.mockRejectedValueOnce(new BackgroundTaskCancelledError());
		registerImportTaskExecutor();
		startJobCenterExecutorListener();
		await flush();

		offer("job-import-pdf", "import", { mode: "localPdf" });
		await flush();

		expect(reportCalls("job-import-pdf")).toEqual([
			{
				jobId: "job-import-pdf",
				instance: expect.any(String),
				progress: null,
				phase: null,
				error: null,
				state: "cancelled",
				params: null,
				result: null,
			},
		]);
	});

	it("fails an offer whose params carry no known mode", async () => {
		registerImportTaskExecutor();
		startJobCenterExecutorListener();
		await flush();

		offer("job-import-unknown", "import", { mode: "mystery" });
		await flush();

		const [report] = reportCalls("job-import-unknown");
		expect(report?.state).toBe("failed");
		expect(String(report?.error)).toContain("unknown import mode");
	});
});

describe("Connector attachment projection", () => {
	let dispose: () => void;
	afterEach(async () => {
		dispose();
		await flush();
		mocks.vaultPath = "/vault";
		vi.clearAllMocks();
	});

	const event = {
		key: "attempt1",
		sessionId: "s",
		vaultPath: "/vault",
		windowLabel: "main",
		title: "Paper",
		path: "papers/a",
		status: "running",
		progress: null,
		detail: "Saving browser PDF",
		error: null,
	};
	const rows = () => getBackgroundTasksSnapshot().tasks;

	it("projects Host work without a second job or another claim", async () => {
		dispose = startConnectorProgressRelay();
		await flush();
		mocks.emit("connectorProgress", event);
		expect(rows()).toMatchObject([
			{ kind: "connectorSync", status: "running", title: "Paper" },
		]);
		mocks.emit("connectorProgress", {
			...event,
			path: "papers/final/a",
			status: "completed",
		});
		mocks.emit("connectorProgress", event);
		mocks.emit("connectorProgress", { ...event, key: "attempt2" });
		expect(rows()).toMatchObject([
			{ status: "completed" },
			{ status: "running" },
		]);
		expect(mocks.commandSpy("jobRendererClaim")).not.toHaveBeenCalled();
		expect(mocks.commandSpy("jobReport")).not.toHaveBeenCalled();
	});

	it("shows terminal failure when the writer started before the window opened", async () => {
		dispose = startConnectorProgressRelay();
		await flush();
		mocks.emit("connectorProgress", {
			...event,
			status: "failed",
			error: "move failed",
		});
		expect(rows()).toMatchObject([{ status: "failed", error: "move failed" }]);
	});

	it("filters foreign events and removes rows on vault switch", async () => {
		mocks.restore.mockResolvedValueOnce({ activeAttachments: [event] });
		dispose = startConnectorProgressRelay();
		await flush();
		expect(rows()).toMatchObject([{ status: "running" }]);
		mocks.switchVault();
		mocks.emit("connectorProgress", { ...event, status: "completed" });
		expect(rows()).toEqual([]);
	});

	it("keeps the live terminal when an older startup snapshot arrives", async () => {
		mocks.restore.mockResolvedValueOnce({ activeAttachments: [event] });
		dispose = startConnectorProgressRelay();
		mocks.emit("connectorProgress", { ...event, status: "completed" });
		await flush();
		expect(rows()).toMatchObject([{ status: "completed" }]);
	});
});
