import { beforeEach, describe, expect, it, vi } from "vitest";
import { emit, emitScoped } from "@/lib/lifecycle/bus";
import { noteCommittedLibraryList } from "@/lib/lifecycle/refresh-wave";
import { registerLifecycleHandlers } from "@/lib/lifecycle/register";

const mocks = vi.hoisted(() => {
	type CommandSpy = ReturnType<typeof vi.fn>;
	const commandSpies = new Map<string, CommandSpy>();
	return {
		/** Plain `ApiResult<T>` envelope, as returned by non-typedError commands. */
		commandSpy: (name: string): CommandSpy => {
			let spy = commandSpies.get(name);
			if (!spy) {
				spy = vi.fn(async () => ({
					ok: true,
					data: name === "vaultHold" ? 7 : null,
				}));
				commandSpies.set(name, spy);
			}
			return spy;
		},
		// Faithful to the real helper: invoke the bound command and unwrap.
		callApi: vi.fn(
			async (fn: () => Promise<{ ok: boolean; data?: unknown }>) => {
				const res = await fn();
				if (!res.ok) throw new Error("host error");
				return res.data;
			},
		),
		callApiResult: vi.fn(async () => undefined),
		callResult: vi.fn(async () => undefined),
		clearLibraryVaultState: vi.fn(),
		maybeShowPaperBackfill: vi.fn(),
		dismissPaperBackfill: vi.fn(),
		clearWikiVaultState: vi.fn(),
		clearAgentVaultState: vi.fn(),
		clearAnnotationsVaultState: vi.fn(),
		clearLayoutVaultState: vi.fn(),
		clearUiVaultState: vi.fn(),
		/** False: the switch came from the reading workspace, so Agent mode drops. */
		rebaseAgentWindowForVaultSwitch: vi.fn(() => false),
		closeZenWorkspace: vi.fn(),
		refreshTree: vi.fn(async () => undefined),
		refreshLibrary: vi.fn(async () => undefined),
		seedVaultSkills: vi.fn(),
		scheduleTreeRefresh: vi.fn(),
		getVaultPath: vi.fn(() => "/vault-a"),
	};
});

vi.mock("@/lib/core/ipc", () => ({
	callApi: mocks.callApi,
	callApiResult: mocks.callApiResult,
	callResult: mocks.callResult,
}));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
	getCurrentWebviewWindow: () => ({ label: "main" }),
}));
vi.mock("@/lib/core/bindings", () => ({
	commands: new Proxy({} as Record<string, unknown>, {
		get: (_target, prop) =>
			typeof prop === "string" ? mocks.commandSpy(prop) : undefined,
	}),
	events: new Proxy({} as Record<string, unknown>, {
		get: () => {
			const listen = vi.fn(async () => vi.fn());
			return Object.assign(() => ({ listen }), { listen });
		},
	}),
}));
vi.mock("@/lib/core/tauri", () => ({ isTauri: () => true }));
vi.mock("@/lib/core/logger", () => ({
	logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/lib/agent/agent-session-store", () => ({
	clearAgentVaultState: mocks.clearAgentVaultState,
}));
vi.mock("@/lib/agent/agent-window", () => ({
	rebaseAgentWindowForVaultSwitch: mocks.rebaseAgentWindowForVaultSwitch,
}));
vi.mock("@/lib/agent/zen-store", () => ({
	closeZenWorkspace: mocks.closeZenWorkspace,
}));
vi.mock("@/lib/lifecycle/refresh-wave", () => ({
	noteCommittedLibraryList: vi.fn(),
	noteCommittedPaths: vi.fn(),
	noteCommittedRename: vi.fn(),
	registerExternalLibraryReconciler: vi.fn(),
}));
vi.mock("@/lib/paper/backfill", () => ({
	maybeShowPaperBackfill: mocks.maybeShowPaperBackfill,
	dismissPaperBackfill: mocks.dismissPaperBackfill,
}));
vi.mock("@/lib/paper/custom-properties-store", () => ({
	loadCustomProperties: vi.fn(),
}));
vi.mock("@/lib/paper/library-store", () => ({
	clearLibraryVaultState: mocks.clearLibraryVaultState,
	refreshLibrary: mocks.refreshLibrary,
	scheduleLibraryRefresh: vi.fn(),
}));
vi.mock("@/lib/pdf/annotations-store", () => ({
	clearAnnotationsVaultState: mocks.clearAnnotationsVaultState,
}));
vi.mock("@/lib/pdf/layout/store", () => ({
	clearLayoutVaultState: mocks.clearLayoutVaultState,
}));
vi.mock("@/lib/shell/feature-window", () => ({
	isFeatureViewType: (v: unknown) => v === "agent",
}));
vi.mock("@/lib/shell/ui-store", () => ({
	clearUiVaultState: mocks.clearUiVaultState,
	setFeaturePoppedOut: vi.fn(),
	setSettingsOpenState: vi.fn(),
}));
vi.mock("@/lib/vault/actions", () => ({
	seedVaultSkills: mocks.seedVaultSkills,
}));
vi.mock("@/lib/vault/path", () => ({
	joinVaultPath: (a: string, b: string) => `${a}/${b}`,
}));
vi.mock("@/lib/vault/remote/remote-vault", () => ({
	isRemoteVaultHandle: (p: string) => p.startsWith("remote:"),
}));
vi.mock("@/lib/vault/store", () => ({
	getVaultPath: mocks.getVaultPath,
	currentVaultSession: () => ({
		vaultPath: mocks.getVaultPath(),
		isActive: () => true,
		onDispose: () => () => {},
	}),
	refreshTree: mocks.refreshTree,
	scheduleTreeRefresh: mocks.scheduleTreeRefresh,
}));
vi.mock("@/lib/wiki/store", () => ({
	clearWikiVaultState: mocks.clearWikiVaultState,
	rebuildWikiAndNotify: vi.fn(async () => undefined),
}));

async function drain(): Promise<void> {
	for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0));
}

const clears = [
	mocks.clearLibraryVaultState,
	mocks.clearWikiVaultState,
	mocks.clearAgentVaultState,
	mocks.clearAnnotationsVaultState,
	mocks.clearLayoutVaultState,
	mocks.clearUiVaultState,
];

describe("vault:opened scope", () => {
	let unregister: () => void;

	beforeEach(async () => {
		unregister?.();
		await drain();
		vi.clearAllMocks();
		unregister = registerLifecycleHandlers();
	});

	it("sets up the vault without clearing anything yet", async () => {
		const release = emitScoped("vault:opened", {
			vaultId: "/vault-a",
			timestamp: 1,
		});
		await drain();

		expect(mocks.refreshTree).toHaveBeenCalledWith("/vault-a");
		expect(mocks.maybeShowPaperBackfill).toHaveBeenCalledWith("/vault-a");
		expect(mocks.seedVaultSkills).toHaveBeenCalledWith("/vault-a");
		// The window registers its hold in setup; the Host only releases when
		// the last holder lets go (see `vault_session::VaultHolders`).
		expect(mocks.commandSpy("vaultHold")).toHaveBeenCalledWith("/vault-a");
		for (const clear of clears) expect(clear).not.toHaveBeenCalled();
		expect(mocks.commandSpy("vaultRelease")).not.toHaveBeenCalled();

		release();
		await drain();
	});

	it("clears every vault-scoped store and releases the Host catalog", async () => {
		const release = emitScoped("vault:opened", {
			vaultId: "/vault-a",
			timestamp: 1,
		});
		await drain();
		release();
		await drain();

		for (const clear of clears) expect(clear).toHaveBeenCalledTimes(1);
		expect(mocks.clearUiVaultState).toHaveBeenCalledWith({
			keepAgentWindow: false,
		});
		expect(mocks.closeZenWorkspace).toHaveBeenCalledTimes(1);
		expect(mocks.dismissPaperBackfill).toHaveBeenCalledWith("/vault-a");
		expect(mocks.commandSpy("vaultRelease")).toHaveBeenCalledWith(
			"/vault-a",
			7,
		);
		expect(mocks.callApi).toHaveBeenCalledWith(expect.any(Function), {
			fallback: "vault release failed",
		});
	});

	it("keeps the Agent window when the switch came from its greeting", async () => {
		mocks.rebaseAgentWindowForVaultSwitch.mockReturnValueOnce(true);
		const release = emitScoped("vault:opened", {
			vaultId: "/vault-a",
			timestamp: 1,
		});
		await drain();
		release();
		await drain();

		for (const clear of clears) expect(clear).toHaveBeenCalledTimes(1);
		expect(mocks.clearUiVaultState).toHaveBeenCalledWith({
			keepAgentWindow: true,
		});
		// The rebase already replaced the old conversations.
		expect(mocks.closeZenWorkspace).not.toHaveBeenCalled();
		expect(mocks.commandSpy("vaultRelease")).toHaveBeenCalledWith(
			"/vault-a",
			7,
		);
	});

	it("skips the Host hold and release for remote vaults, which have no local catalog", async () => {
		mocks.getVaultPath.mockReturnValueOnce("remote:abc");
		const release = emitScoped("vault:opened", {
			vaultId: "remote:abc",
			timestamp: 1,
		});
		await drain();
		release();
		await drain();

		for (const clear of clears) expect(clear).toHaveBeenCalledTimes(1);
		expect(mocks.maybeShowPaperBackfill).not.toHaveBeenCalled();
		expect(mocks.commandSpy("vaultHold")).not.toHaveBeenCalled();
		expect(mocks.commandSpy("vaultRelease")).not.toHaveBeenCalled();
	});

	it("refreshes paper capability flags when deferred assets finish", async () => {
		await emit("paper:assets-ready", {
			vaultId: "/vault-a",
			paperId: "2401.00001",
			path: "papers/nested/2401.00001",
			timestamp: 1,
		});
		expect(mocks.scheduleTreeRefresh).toHaveBeenCalledWith([
			"/vault-a/papers/nested/2401.00001",
		]);
		expect(noteCommittedLibraryList).toHaveBeenCalledTimes(1);
	});

	it("ignores assets that finish after switching vaults", async () => {
		await emit("paper:assets-ready", {
			vaultId: "/vault-b",
			paperId: "2401.00001",
			path: "papers/2401.00001",
			timestamp: 1,
		});
		expect(mocks.scheduleTreeRefresh).not.toHaveBeenCalled();
		expect(noteCommittedLibraryList).not.toHaveBeenCalled();
	});
});
