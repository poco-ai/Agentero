import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type BackgroundTaskIcon,
	backgroundTasksStore,
	updateBackgroundTask,
} from "@/lib/jobs/background-tasks";
import {
	type JobChangedSnapshot,
	projectJobToBackgroundTask,
	reconcileProjectedJobsForVault,
	registerActiveVaultLookup,
	startJobCenterExecutorListener,
	startJobTaskProjection,
	stopJobCenterExecutorListener,
	stopJobTaskProjection,
} from "@/lib/jobs/job-center";
import { initialActiveJobs, subscribeJobs } from "@/lib/jobs/job-store";
import {
	registerTaskExecutor,
	startTaskRuntime,
	type TaskExecutorContext,
} from "@/lib/jobs/tasks";
import { libraryStore } from "@/lib/paper/library-store";
// Side-effect: register catalog title lookup used by JobCenter subjects.
import "@/lib/paper/task-label";

const globalWithWindow = globalThis as typeof globalThis & {
	window?: {
		setTimeout: typeof setTimeout;
		addEventListener: ReturnType<typeof vi.fn>;
		removeEventListener: ReturnType<typeof vi.fn>;
	};
};
globalWithWindow.window = {
	setTimeout,
	addEventListener: vi.fn(),
	removeEventListener: vi.fn(),
};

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
		tauri: false,
		commandSpies,
		eventBindings,
		/** Typed-error envelope (`Result<ApiResult<T>, String>`), as specta wraps. */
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
		/** Fire a wire payload through every captured `events.*` listener. */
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
	// Faithful to the real helper: invoke the bound command and unwrap.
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
			// Typed specta binding: callable for window scope, `listen(cb)` resolves to UnlistenFn.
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

const flush = () => new Promise((r) => setTimeout(r, 0));

function layoutJob(
	overrides: Partial<JobChangedSnapshot> = {},
): JobChangedSnapshot {
	return {
		id: "job-layout-1",
		kind: "layoutAnalyze",
		state: "running",
		vaultPath: "/vault",
		paperPath: "papers/a",
		progress: 40,
		phase: "analyzing",
		...overrides,
	};
}

function importJob(
	overrides: Partial<JobChangedSnapshot> = {},
): JobChangedSnapshot {
	return {
		id: "job-import-1",
		kind: "import",
		state: "running",
		vaultPath: "/vault",
		paperPath: "papers",
		progress: null,
		phase: null,
		params: { mode: "lookup", text: "https://arxiv.org/abs/1706.03762" },
		...overrides,
	};
}

function modelJob(
	overrides: Partial<JobChangedSnapshot> = {},
): JobChangedSnapshot {
	return {
		id: "job-model-1",
		kind: "modelDownload",
		state: "running",
		vaultPath: "",
		paperPath: "",
		progress: null,
		phase: null,
		...overrides,
	};
}

function libraryJob(
	overrides: Partial<JobChangedSnapshot> = {},
): JobChangedSnapshot {
	return {
		id: "job-library-1",
		kind: "libraryIo",
		state: "running",
		vaultPath: "/vault",
		paperPath: "",
		progress: null,
		phase: null,
		params: { op: "export" },
		...overrides,
	};
}

function task(id: string) {
	return backgroundTasksStore.getState().tasks.find((item) => item.id === id);
}

describe("job task projection", () => {
	afterEach(async () => {
		registerActiveVaultLookup(null);
		stopJobTaskProjection();
		stopJobCenterExecutorListener();
		mocks.tauri = false;
		vi.clearAllMocks();
		await flush();
		for (const binding of mocks.eventBindings.values()) {
			binding.listeners.length = 0;
			binding.unlistens.length = 0;
		}
		backgroundTasksStore.setState({ tasks: [], expanded: false });
		libraryStore.setState({ paperMetaByRelPath: new Map() });
	});

	it("mirrors a running layout job into the background-task panel", () => {
		projectJobToBackgroundTask(layoutJob());
		const task = backgroundTasksStore
			.getState()
			.tasks.find((item) => item.id === "job-layout-1");
		expect(task?.kind).toBe("layoutAnalyze");
		expect(task?.status).toBe("running");
		expect(task?.progress).toBe(40);
	});

	it("does not resurrect a cancelled layout job from a late running event", async () => {
		mocks.tauri = true;
		startJobTaskProjection();
		expect(mocks.bindingFor("jobChanged").listeners).toHaveLength(1);

		// Inject `job:changed` wire payloads through the captured typed binding.
		mocks.emit("jobChanged", { job: layoutJob({ state: "running" }) });
		mocks.emit("jobChanged", { job: layoutJob({ state: "cancelled" }) });
		mocks.emit("jobChanged", {
			job: layoutJob({ state: "running", progress: 80, phase: "analyzing" }),
		});

		const task = backgroundTasksStore
			.getState()
			.tasks.find((item) => item.id === "job-layout-1");
		expect(task?.status).toBe("cancelled");
		// The incoming cancellation must not echo a cancel command.
		expect(mocks.commandSpy("jobCancel")).not.toHaveBeenCalled();

		// Stopping disposes the typed binding's pending-safe unlisten.
		stopJobTaskProjection();
		await flush();
		expect(mocks.bindingFor("jobChanged").unlistens[0]).toHaveBeenCalledTimes(
			1,
		);
		expect(mocks.bindingFor("jobChanged").listeners).toHaveLength(0);
	});

	it("does not resurrect a completed layout job from a late running event", () => {
		projectJobToBackgroundTask(layoutJob({ state: "running" }));
		projectJobToBackgroundTask(
			layoutJob({ state: "succeeded", progress: 100 }),
		);
		projectJobToBackgroundTask(
			layoutJob({ state: "running", progress: 55, phase: "analyzing" }),
		);

		const task = backgroundTasksStore
			.getState()
			.tasks.find((item) => item.id === "job-layout-1");
		expect(task?.status).toBe("completed");
	});

	it("drives the facade executor: offer ctx, cancel aborts signal, report injects job id", async () => {
		mocks.tauri = true;
		const contexts: TaskExecutorContext[] = [];
		let resolveAborted: () => void = () => undefined;
		const aborted = new Promise<void>((resolve) => {
			resolveAborted = resolve;
		});
		registerTaskExecutor("layoutAnalyze", async (ctx) => {
			contexts.push(ctx);
			ctx.signal.addEventListener("abort", resolveAborted);
			await aborted;
			await ctx.report({ state: "cancelled" });
		});
		startJobCenterExecutorListener();
		await flush();

		mocks.emit("jobOffer", {
			jobId: "job-exec-1",
			kind: "layoutAnalyze",
			vaultPath: "/vault",
			paperPath: "papers/a",
			force: false,
			params: null,
		});
		await flush();
		expect(contexts[0]?.jobId).toBe("job-exec-1");
		expect(contexts[0]?.signal.aborted).toBe(false);
		// The facade attaches exactly one per-offer cancel listener.
		expect(mocks.bindingFor("jobChanged").listeners).toHaveLength(1);

		mocks.emit("jobChanged", {
			job: layoutJob({
				id: "job-exec-1",
				state: "running",
				phase: "cancelling",
			}),
		});
		await aborted;
		expect(contexts[0]?.signal.aborted).toBe(true);
		expect(mocks.commandSpy("jobReport")).toHaveBeenCalledWith({
			jobId: "job-exec-1",
			instance: expect.any(String),
			progress: null,
			phase: null,
			error: null,
			state: "cancelled",
			params: null,
		});

		// Settling the executor disposes its per-offer listener.
		await flush();
		await flush();
		expect(mocks.bindingFor("jobChanged").listeners).toHaveLength(0);
	});

	it("runs an offered job only in the window that wins the renderer claim", async () => {
		mocks.tauri = true;
		const executor = vi.fn(async () => undefined);
		registerTaskExecutor("layoutAnalyze", executor);
		startJobCenterExecutorListener();
		await flush();

		const offer = (jobId: string, paperPath: string) => ({
			jobId,
			kind: "layoutAnalyze" as const,
			vaultPath: "/vault",
			paperPath,
			force: false,
			params: null,
		});

		// This window wins the claim → the executor runs once.
		mocks.emit("jobOffer", offer("job-claim-win", "papers/a"));
		await flush();
		expect(executor).toHaveBeenCalledTimes(1);
		expect(executor.mock.calls[0]?.[0]).toMatchObject({
			jobId: "job-claim-win",
		});

		// Another window already owns the job → skip it without reporting;
		// `job:changed` still projects the owned job in this window's panel.
		mocks.commandSpy("jobRendererClaim").mockResolvedValueOnce({
			status: "ok",
			data: { ok: true, data: null },
		});
		mocks.emit("jobOffer", offer("job-claim-lose", "papers/b"));
		await flush();
		expect(executor).toHaveBeenCalledTimes(1);
		expect(mocks.commandSpy("jobReport")).not.toHaveBeenCalled();
		mocks
			.commandSpy("jobRendererClaim")
			.mockRejectedValueOnce(new Error("lost reply"))
			.mockRejectedValueOnce(new Error("connection lost"));
		mocks.emit("jobOffer", offer("job-claim-unknown", "papers/c"));
		await flush();
		expect(executor).toHaveBeenCalledTimes(1);
		expect(mocks.commandSpy("jobReport")).toHaveBeenCalledWith(
			expect.objectContaining({
				jobId: "job-claim-unknown",
				instance: expect.any(String),
				state: "failed",
			}),
		);
	});

	it("projects an import job from its params and keeps the reported status text", () => {
		projectJobToBackgroundTask(importJob({ state: "queued", phase: "queued" }));
		expect(task("job-import-1")?.kind).toBe("import");
		expect(task("job-import-1")?.icon).toBe("search");
		expect(task("job-import-1")?.title).toBe("Add paper");
		// Lookup rows no longer surface the raw identifier / URL as detail.
		expect(task("job-import-1")?.detail).toBeUndefined();
		expect(task("job-import-1")?.status).toBe("queued");
		// No numeric progress yet → the ring stays indeterminate.
		expect(task("job-import-1")?.progress).toBeNull();

		projectJobToBackgroundTask(
			importJob({ phase: "Fetching metadata & assets…" }),
		);
		expect(task("job-import-1")?.detail).toBe("Fetching metadata & assets…");

		// Host byte progress owns the bar; a job:changed without progress must
		// not reset it.
		updateBackgroundTask("job-import-1", { progress: 42 });
		projectJobToBackgroundTask(importJob({ phase: "Downloading PDF" }));
		expect(task("job-import-1")?.progress).toBe(42);

		projectJobToBackgroundTask(
			importJob({
				state: "succeeded",
				phase: "Imported 1 PDFs",
				progress: 100,
			}),
		);
		expect(task("job-import-1")?.status).toBe("completed");
		expect(task("job-import-1")?.detail).toBe("Imported 1 PDFs");
	});

	it("maps every import mode onto the panel identity its legacy row had", () => {
		const cases: Array<
			[Record<string, unknown>, BackgroundTaskIcon, string, string | undefined]
		> = [
			[
				{ mode: "lookup", text: "10.1234/xyz" },
				"search",
				"Add paper",
				undefined,
			],
			[
				{ mode: "plaza", id: "abc", title: "A Paper" },
				"search",
				"Import into library",
				"A Paper",
			],
			[
				{ mode: "coolNotes", title: "A Paper" },
				"layout",
				"Fetch Cool Papers notes",
				"A Paper",
			],
			[
				{ mode: "localPdf", firstFile: "a.pdf", entriesCount: 1 },
				"fileUp",
				"Import PDF",
				"a.pdf",
			],
			[{ mode: "skill" }, "fileUp", "Install Skills", undefined],
		];
		for (const [params, icon, title, detail] of cases) {
			backgroundTasksStore.setState({ tasks: [], expanded: false });
			projectJobToBackgroundTask(
				importJob({ id: `job-${icon}-${title}`, params }),
			);
			const row = task(`job-${icon}-${title}`);
			expect(row?.kind).toBe("import");
			expect(row?.icon).toBe(icon);
			expect(row?.title).toBe(title);
			expect(row?.detail).toBe(detail);
		}
	});

	it("shows catalog paper titles instead of papers/<id> on paper-scoped jobs", () => {
		libraryStore.setState({
			paperMetaByRelPath: new Map([
				[
					"papers/a",
					{
						id: "a",
						path: "papers/a",
						title: "Attention Is All You Need",
					} as never,
				],
			]),
		});
		projectJobToBackgroundTask(layoutJob({ phase: "queued" }));
		expect(task("job-layout-1")?.detail).toBe("Attention Is All You Need");

		projectJobToBackgroundTask(layoutJob({ phase: "analyzing" }));
		expect(task("job-layout-1")?.detail).toBe(
			"Attention Is All You Need · analyzing",
		);
	});

	it("shows the extra local PDFs as a count on the import row", () => {
		projectJobToBackgroundTask(
			importJob({
				id: "job-import-many",
				params: {
					mode: "localPdf",
					firstFile: "a.pdf",
					entriesCount: 2,
				},
			}),
		);
		expect(task("job-import-many")?.detail).toBe("a.pdf +1");
	});

	it("projects the model download as the legacy layout-model row", () => {
		projectJobToBackgroundTask(modelJob({ state: "queued", phase: "queued" }));
		expect(task("job-model-1")?.kind).toBe("modelDownload");
		expect(task("job-model-1")?.title).toBe("Download layout model");
		expect(task("job-model-1")?.detail).toBe(
			"ModelScope → HuggingFace · PP-DocLayoutV3",
		);

		projectJobToBackgroundTask(
			modelJob({ state: "succeeded", phase: "modelscope · 130 bytes" }),
		);
		expect(task("job-model-1")?.status).toBe("completed");
		expect(task("job-model-1")?.detail).toBe("modelscope · 130 bytes");
	});

	it("projects the library-scope kinds onto their legacy rows", () => {
		projectJobToBackgroundTask(
			libraryJob({ id: "job-lib-export", params: { op: "export" } }),
		);
		expect(task("job-lib-export")?.kind).toBe("libraryIo");
		expect(task("job-lib-export")?.icon).toBe("package");
		expect(task("job-lib-export")?.title).toBe("Export library");
		expect(task("job-lib-export")?.detail).toBeUndefined();

		projectJobToBackgroundTask(
			libraryJob({ id: "job-lib-import", params: { op: "import" } }),
		);
		expect(task("job-lib-import")?.kind).toBe("libraryIo");
		expect(task("job-lib-import")?.icon).toBe("fileUp");
		expect(task("job-lib-import")?.title).toBe("Import bibliography");

		projectJobToBackgroundTask({
			id: "job-citing-1",
			kind: "citingScan",
			state: "running",
			vaultPath: "/vault",
			paperPath: "",
			progress: null,
			phase: "Reading library metadata…",
		} as JobChangedSnapshot);
		expect(task("job-citing-1")?.kind).toBe("citingScan");
		expect(task("job-citing-1")?.title).toBe("Find papers citing your library");
		expect(task("job-citing-1")?.detail).toBe("Reading library metadata…");
	});

	it("projects a metadata refresh batch with its N/M counter", () => {
		projectJobToBackgroundTask({
			id: "job-refresh-1",
			kind: "metadataRefresh",
			state: "queued",
			vaultPath: "/vault",
			paperPath: "",
			progress: null,
			phase: "queued",
			params: { papersCount: 2 },
		} as JobChangedSnapshot);
		expect(task("job-refresh-1")?.kind).toBe("metadataRefresh");
		expect(task("job-refresh-1")?.title).toBe("Sync publication info");
		expect(task("job-refresh-1")?.detail).toContain("0 / 2");

		projectJobToBackgroundTask({
			id: "job-refresh-1",
			kind: "metadataRefresh",
			state: "running",
			vaultPath: "/vault",
			paperPath: "",
			progress: 50,
			phase: "1 / 2 · 1 updated · 0 failed · 0 not found",
			params: { papersCount: 2 },
		} as JobChangedSnapshot);
		expect(task("job-refresh-1")?.progress).toBe(50);
		expect(task("job-refresh-1")?.detail).toBe(
			"1 / 2 · 1 updated · 0 failed · 0 not found",
		);
	});

	it("recovers initialActiveJobs after a transient jobActiveSnapshot failure", async () => {
		mocks.tauri = true;
		const activeJob = layoutJob({ id: "job-recover-1", state: "running" });
		mocks
			.commandSpy("jobActiveSnapshot")
			.mockRejectedValueOnce(new Error("host busy"))
			.mockResolvedValueOnce({
				status: "ok",
				data: { ok: true, data: { watermark: 0, jobs: [activeJob] } },
			});
		const unsub = subscribeJobs(() => undefined);
		try {
			await flush();
			// Second call retries jobActiveSnapshot instead of staying permanently rejected.
			const jobs = await initialActiveJobs();
			expect(jobs.map((j) => j.id)).toEqual(["job-recover-1"]);
		} finally {
			unsub();
		}
	});

	it("ref-counts startTaskRuntime across overlapping mounts and unmounts", async () => {
		mocks.tauri = true;
		mocks.commandSpy("jobActiveSnapshot").mockResolvedValue({
			status: "ok",
			data: { ok: true, data: { watermark: 0, jobs: [] } },
		});
		const disposeA = startTaskRuntime();
		const disposeB = startTaskRuntime();
		await flush();
		expect(mocks.bindingFor("jobOffer").listeners).toHaveLength(1);
		expect(mocks.bindingFor("jobChanged").listeners).toHaveLength(1);

		// First unmount keeps the runtime active; double-dispose is idempotent.
		disposeA();
		disposeA();
		await flush();
		expect(mocks.bindingFor("jobOffer").listeners).toHaveLength(1);
		expect(mocks.bindingFor("jobChanged").listeners).toHaveLength(1);

		// Final unmount tears down listeners.
		disposeB();
		await flush();
		expect(mocks.bindingFor("jobOffer").listeners).toHaveLength(0);
		expect(mocks.bindingFor("jobChanged").listeners).toHaveLength(0);
	});

	it("drops out-of-order and duplicate job snapshots using monotonic seq", async () => {
		mocks.tauri = true;
		mocks.commandSpy("jobActiveSnapshot").mockResolvedValue({
			status: "ok",
			data: { ok: true, data: { watermark: 0, jobs: [] } },
		});
		const seen: Array<{ seq: number; progress: number | null | undefined }> =
			[];
		const unsub = subscribeJobs((job) => {
			if (job.id === "job-seq-1") {
				seen.push({ seq: job.seq, progress: job.progress });
			}
		});
		try {
			await flush();
			mocks.emit("jobChanged", {
				job: layoutJob({ id: "job-seq-1", seq: 5, progress: 50 }),
			});
			// Stale out-of-order progress tick (seq 3 < 5) and duplicate (seq 5 <= 5) drop.
			mocks.emit("jobChanged", {
				job: layoutJob({ id: "job-seq-1", seq: 3, progress: 20 }),
			});
			mocks.emit("jobChanged", {
				job: layoutJob({ id: "job-seq-1", seq: 5, progress: 50 }),
			});
			// Strictly newer tick advances.
			mocks.emit("jobChanged", {
				job: layoutJob({ id: "job-seq-1", seq: 6, progress: 80 }),
			});
			expect(seen).toEqual([
				{ seq: 5, progress: 50 },
				{ seq: 6, progress: 80 },
			]);
		} finally {
			unsub();
		}
	});

	it("rejects foreign-vault offers before claiming and isolates HUD rows across vault switches", async () => {
		mocks.tauri = true;
		let activeVault: string | null = "/vault-a";
		registerActiveVaultLookup(() => activeVault);

		const executed: string[] = [];
		registerTaskExecutor("layoutAnalyze", async (ctx) => {
			executed.push(ctx.jobId);
		});
		mocks.commandSpy("jobActiveSnapshot").mockResolvedValue({
			status: "ok",
			data: {
				ok: true,
				data: {
					watermark: 2,
					jobs: [
						layoutJob({
							id: "job-vault-b-running",
							vaultId: "/vault-b",
							vaultPath: "/vault-b",
							state: "running",
							seq: 2,
						}),
					],
				},
			},
		});

		startJobCenterExecutorListener();
		startJobTaskProjection();
		await flush();

		// Initial claimRunningJobOffers must not claim Vault B's running job while Vault A is active.
		expect(mocks.commandSpy("jobRendererClaim")).not.toHaveBeenCalled();
		expect(task("job-vault-b-running")).toBeUndefined();

		// Direct offer for Vault B is rejected before claim; offer for Vault A claims and runs.
		mocks.emit("jobOffer", {
			jobId: "job-offer-b",
			kind: "layoutAnalyze",
			vaultPath: "/vault-b",
			paperPath: "papers/b",
			force: false,
			params: null,
		});
		mocks.emit("jobOffer", {
			jobId: "job-offer-a",
			kind: "layoutAnalyze",
			vaultPath: "/vault-a",
			paperPath: "papers/a",
			force: false,
			params: null,
		});
		await flush();
		expect(executed).toEqual(["job-offer-a"]);

		// Project active Vault A job + global modelDownload job.
		mocks.emit("jobChanged", {
			job: layoutJob({
				id: "job-vault-a-active",
				vaultId: "/vault-a",
				vaultPath: "/vault-a",
				state: "running",
				seq: 3,
			}),
		});
		mocks.emit("jobChanged", {
			job: modelJob({
				id: "job-global-model",
				vaultId: "",
				vaultPath: "",
				state: "running",
				seq: 4,
			}),
		});
		expect(task("job-vault-a-active")).toBeDefined();
		expect(task("job-global-model")).toBeDefined();
		expect(task("job-vault-b-running")).toBeUndefined();

		// Vault switch clears Vault A rows, preserves global modelDownload, and projects Vault B active jobs.
		reconcileProjectedJobsForVault(null);
		expect(task("job-vault-a-active")).toBeUndefined();
		expect(task("job-global-model")).toBeDefined();

		activeVault = "/vault-b";
		reconcileProjectedJobsForVault("/vault-b");
		expect(task("job-vault-a-active")).toBeUndefined();
		expect(task("job-global-model")).toBeDefined();
		expect(task("job-vault-b-running")).toBeDefined();
	});

	it("skips HUD projection, progress listener, and running-offer recovery in popout mode", async () => {
		mocks.tauri = true;
		mocks.commandSpy("jobActiveSnapshot").mockResolvedValue({
			status: "ok",
			data: {
				ok: true,
				data: {
					watermark: 0,
					jobs: [layoutJob({ id: "job-popout-skip", state: "running" })],
				},
			},
		});
		const dispose = startTaskRuntime({
			projectHud: false,
			claimExisting: false,
		});
		try {
			await flush();
			expect(mocks.bindingFor("jobOffer").listeners).toHaveLength(1);
			expect(mocks.bindingFor("jobChanged").listeners).toHaveLength(0);
			expect(mocks.bindingFor("jobProgress").listeners).toHaveLength(0);
			expect(mocks.commandSpy("jobRendererClaim")).not.toHaveBeenCalled();
		} finally {
			dispose();
		}
	});
});
