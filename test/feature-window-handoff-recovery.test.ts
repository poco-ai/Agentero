import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	existingWin: null as {
		close: ReturnType<typeof vi.fn>;
		setFocus: ReturnType<typeof vi.fn>;
	} | null,
	featureWindowOpen: vi.fn(),
	handoffResults: [] as boolean[],
	handoffStops: [] as Array<ReturnType<typeof vi.fn>>,
	broadcastCalls: [] as unknown[],
	notifyErrors: [] as string[],
	poppedOutCalls: [] as Array<{ view: string; open: boolean }>,
	savedLayouts: [] as Array<{ label: string; vault: string; layout: unknown }>,
}));

vi.mock("@/lib/platform/tauri", () => ({
	isTauri: () => true,
	isMacOS: () => false,
	isMobileApp: () => false,
	getPlatformOS: () => "other",
}));

vi.mock("@/generated/bindings", () => ({
	commands: {
		featureWindowOpen: (...args: unknown[]) => h.featureWindowOpen(...args),
		windowSetAlwaysOnTop: vi.fn(),
	},
}));

vi.mock("@tauri-apps/api/webviewWindow", () => ({
	WebviewWindow: {
		getByLabel: vi.fn(async () => h.existingWin),
	},
}));

vi.mock("@/lib/platform/notify", () => ({
	notifyError: (msg: string) => h.notifyErrors.push(msg),
}));

vi.mock("@/lib/shell/ui-store", () => ({
	uiStore: { getState: () => ({ agentWindowOpen: false }) },
	setFeaturePoppedOut: (view: string, open: boolean) =>
		h.poppedOutCalls.push({ view, open }),
}));

vi.mock("@/lib/workspace/workspace-broadcast", () => ({
	beginAgentSessionHandoff: vi.fn(async () => {
		const delivered = h.handoffResults.shift() ?? true;
		const stop = vi.fn();
		h.handoffStops.push(stop);
		return {
			delivered: Promise.resolve(delivered),
			stop,
		};
	}),
	broadcastWorkspaceActive: (payload: unknown) =>
		h.broadcastCalls.push(payload),
}));

vi.mock("@/lib/vault/store", () => ({
	getVaultPath: () => "/vault-a",
	vaultLoadGeneration: () => 1,
}));

vi.mock("@/lib/workspace/tabs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/workspace/tabs")>();
	return {
		...actual,
		saveWorkspaceLayout: (label: string, vault: string, layout: unknown) => {
			h.savedLayouts.push({ label, vault, layout });
		},
	};
});

beforeEach(() => {
	h.existingWin = null;
	h.featureWindowOpen.mockReset();
	h.handoffResults = [];
	h.handoffStops = [];
	h.broadcastCalls = [];
	h.notifyErrors = [];
	h.poppedOutCalls = [];
	h.savedLayouts = [];
});

describe("Agent feature-window handoff timeout recovery", () => {
	it("closes the unresponsive popout and recovers so a subsequent open succeeds", async () => {
		const { openFeatureWindow, clearAgentHandoffIncomplete } = await import(
			"@/lib/workspace/feature-window"
		);
		clearAgentHandoffIncomplete();

		const zombieWin = {
			close: vi.fn(async () => {
				h.existingWin = null;
			}),
			setFocus: vi.fn(async () => {}),
		};
		h.featureWindowOpen.mockImplementation(async () => {
			h.existingWin = zombieWin;
			return { status: "ok", data: null };
		});
		// First attempt times out; second attempt succeeds.
		h.handoffResults = [false, true];

		const first = await openFeatureWindow("agent");
		expect(first).toBe(false);
		expect(h.handoffStops[0]).toHaveBeenCalledTimes(1);
		expect(zombieWin.close).toHaveBeenCalledTimes(1);
		expect(h.poppedOutCalls).toEqual([]);

		const second = await openFeatureWindow("agent");
		expect(second).toBe(true);
		expect(h.poppedOutCalls).toContainEqual({ view: "agent", open: true });
		expect(h.broadcastCalls).toHaveLength(1);
	});

	it("recovers on retry even if initial zombie close failed", async () => {
		const { openFeatureWindow, clearAgentHandoffIncomplete } = await import(
			"@/lib/workspace/feature-window"
		);
		clearAgentHandoffIncomplete();

		let closeAttempts = 0;
		const stickyWin = {
			close: vi.fn(async () => {
				closeAttempts += 1;
				if (closeAttempts === 1) throw new Error("busy");
				h.existingWin = null;
			}),
			setFocus: vi.fn(async () => {}),
		};
		h.featureWindowOpen.mockImplementation(async () => {
			h.existingWin = stickyWin;
			return { status: "ok", data: null };
		});
		h.handoffResults = [false, true];

		expect(await openFeatureWindow("agent")).toBe(false);
		expect(stickyWin.close).toHaveBeenCalledTimes(1);
		// Window is still open because first close threw.
		expect(h.existingWin).toBe(stickyWin);

		// Retry closes the stale window and opens cleanly instead of staying wedged.
		expect(await openFeatureWindow("agent")).toBe(true);
		expect(stickyWin.close).toHaveBeenCalledTimes(2);
		expect(h.poppedOutCalls).toContainEqual({ view: "agent", open: true });
	});
});

describe("commitMainPanelRemoval immediate layout flush", () => {
	it("flushes workspace layout synchronously after removing a moved panel", async () => {
		const { registerDockHandle } = await import(
			"@/lib/workspace/dock-registry"
		);
		const { commitMainPanelRemoval } = await import(
			"@/lib/workspace/dock-transfer"
		);
		const { setTabs } = await import("@/lib/workspace/store");
		const { createPlaceholderTab } = await import("@/lib/workspace/tabs");

		const tab = createPlaceholderTab("/vault-a/note.md", "markdown", "tab-1");
		setTabs([tab]);
		const removePanel = vi.fn();
		const snapshotLayout = vi.fn(() => ({ grid: { panels: {} } }));
		registerDockHandle({
			removePanel,
			snapshotLayout,
		} as never);

		try {
			commitMainPanelRemoval("tab-1");
			expect(removePanel).toHaveBeenCalledWith("tab-1");
			expect(snapshotLayout).toHaveBeenCalledTimes(1);
			expect(h.savedLayouts).toHaveLength(1);
			expect(h.savedLayouts[0]?.vault).toBe("/vault-a");
		} finally {
			registerDockHandle(null);
			setTabs([]);
		}
	});
});
