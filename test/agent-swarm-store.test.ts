import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	resetSwarmStore,
	SWARM_SESSION_LINKS_STORAGE_KEY,
	swarmStore,
} from "@/lib/agent/swarm-store";
import {
	extractPostHeadline,
	isTerminalSwarmStatus,
	isValidSwarmMemberName,
	normalizeSwarmMemberName,
	parsePostSemanticTag,
	parseSwarmSessionId,
	type SwarmMemberSnapshot,
	type SwarmPost,
	type SwarmSnapshot,
	swarmMemberStreamKey,
} from "@/lib/agent/swarm-types";

const apiMocks = vi.hoisted(() => ({
	startSwarm: vi.fn(),
	sendSwarmMessage: vi.fn(),
	listSwarms: vi.fn(),
	getSwarm: vi.fn(),
	killSwarmMember: vi.fn(),
	interruptSwarm: vi.fn(),
	stopSwarm: vi.fn(),
	deleteSwarm: vi.fn(),
	listenSwarmUpdated: vi.fn(),
	listenSwarmPost: vi.fn(),
	listenSwarmStream: vi.fn(),
	listenAgentStreamForSwarm: vi.fn(),
	listenAgentToolForSwarm: vi.fn(),
}));

const tauriMocks = vi.hoisted(() => ({
	isTauri: vi.fn(() => true),
}));

vi.mock("@/lib/agent/swarm-api", () => apiMocks);
vi.mock("@/lib/platform/tauri", () => tauriMocks);

function makeMember(
	overrides: Partial<SwarmMemberSnapshot> = {},
): SwarmMemberSnapshot {
	return {
		name: "coordinator",
		isCoordinator: true,
		agentId: "agent-claude",
		agentName: "Claude Code",
		agentTemplate: "claude-acp",
		modelId: "claude-opus-4",
		roleId: null,
		roleName: null,
		accessMode: "read-write",
		status: "running",
		brief: "Coordinate the swarm.",
		sessionId: "swarm:sw-1:coordinator:1",
		providerSessionId: null,
		turns: 1,
		consecutiveFailures: 0,
		lastError: null,
		inputTokens: 1200,
		outputTokens: 300,
		costUsd: 0.012,
		updatedAt: "2026-12-11T10:00:00Z",
		...overrides,
	};
}

function makePost(overrides: Partial<SwarmPost> = {}): SwarmPost {
	return {
		id: 1,
		from: "user",
		to: ["coordinator"],
		kind: "user",
		content: "Audit the paper citations",
		replyPath: null,
		createdAt: "2026-12-11T10:00:00Z",
		...overrides,
	};
}

function makeSwarm(overrides: Partial<SwarmSnapshot> = {}): SwarmSnapshot {
	return {
		swarmId: "sw-1",
		title: "Citation Audit",
		goal: "Audit all citations in the manuscript",
		vaultPath: "/vault/research",
		status: "running",
		permissionMode: "auto",
		totalTurns: 1,
		maxTurns: 100,
		maxWorkers: 4,
		totalCostUsd: 0.012,
		members: [makeMember()],
		posts: [makePost()],
		summary: null,
		createdAt: "2026-12-11T10:00:00Z",
		updatedAt: "2026-12-11T10:00:05Z",
		...overrides,
	};
}

function installMemoryLocalStorage() {
	const data = new Map<string, string>();
	const storage: Storage = {
		get length() {
			return data.size;
		},
		clear() {
			data.clear();
		},
		getItem(key: string) {
			return data.has(key) ? (data.get(key) ?? null) : null;
		},
		key(index: number) {
			return Array.from(data.keys())[index] ?? null;
		},
		removeItem(key: string) {
			data.delete(key);
		},
		setItem(key: string, value: string) {
			data.set(key, String(value));
		},
	};
	Object.defineProperty(globalThis, "localStorage", {
		value: storage,
		configurable: true,
		writable: true,
	});
	return storage;
}

beforeEach(() => {
	installMemoryLocalStorage();
	resetSwarmStore();
	vi.clearAllMocks();
	tauriMocks.isTauri.mockReturnValue(true);
});

describe("swarm-types helpers", () => {
	it("parses valid swarm session ids and rejects regular sessions", () => {
		expect(parseSwarmSessionId("swarm:sw-42:worker-1:7")).toEqual({
			swarmId: "sw-42",
			memberName: "worker-1",
			turnSeq: "7",
		});
		expect(parseSwarmSessionId("swarm:sw-1:coordinator:12")).toEqual({
			swarmId: "sw-1",
			memberName: "coordinator",
			turnSeq: "12",
		});
		expect(parseSwarmSessionId("regular-session-id")).toBeNull();
		expect(parseSwarmSessionId("swarm:missing-parts")).toBeNull();
		expect(parseSwarmSessionId("")).toBeNull();
		expect(parseSwarmSessionId(null)).toBeNull();
	});

	it("validates and normalizes worker names matching backend rules", () => {
		expect(normalizeSwarmMemberName(" Reviewer 1! ")).toBe("reviewer-1");
		expect(isValidSwarmMemberName("reviewer-1")).toBe(true);
		expect(isValidSwarmMemberName("a_2")).toBe(true);
		expect(isValidSwarmMemberName("coordinator")).toBe(false);
		expect(isValidSwarmMemberName("all")).toBe(false);
		expect(isValidSwarmMemberName("user")).toBe(false);
		expect(isValidSwarmMemberName("-leading-dash")).toBe(false);
		expect(isValidSwarmMemberName("a".repeat(25))).toBe(false);
	});

	it("identifies terminal swarm statuses", () => {
		expect(isTerminalSwarmStatus("done")).toBe(true);
		expect(isTerminalSwarmStatus("stopped")).toBe(true);
		expect(isTerminalSwarmStatus("failed")).toBe(true);
		expect(isTerminalSwarmStatus("budget-exceeded")).toBe(true);
		expect(isTerminalSwarmStatus("running")).toBe(false);
		expect(isTerminalSwarmStatus("waiting")).toBe(false);
		expect(isTerminalSwarmStatus("stalled")).toBe(false);
	});

	it("parses semantic tags from board posts", () => {
		expect(parsePostSemanticTag("[done] Audited all 14 citations.")).toEqual({
			tag: "DONE",
			body: "Audited all 14 citations.",
		});
		expect(parsePostSemanticTag("  [FAIL]: build failed on line 42")).toEqual({
			tag: "FAIL",
			body: "build failed on line 42",
		});
		expect(parsePostSemanticTag("[ask] Should we keep legacy keys?")).toEqual({
			tag: "ASK",
			body: "Should we keep legacy keys?",
		});
		expect(parsePostSemanticTag("[fix] - Patched race condition")).toEqual({
			tag: "FIX",
			body: "Patched race condition",
		});
		expect(parsePostSemanticTag("[info] Scanning section 3")).toEqual({
			tag: "INFO",
			body: "Scanning section 3",
		});
		expect(parsePostSemanticTag("[win]")).toEqual({
			tag: "WIN",
			body: "",
		});
		expect(parsePostSemanticTag("@coordinator [done] All tests green")).toEqual(
			{
				tag: "DONE",
				body: "@coordinator All tests green",
			},
		);
		expect(
			parsePostSemanticTag("Regular post mentioning [done] later"),
		).toEqual({
			tag: null,
			body: "Regular post mentioning [done] later",
		});
		expect(parsePostSemanticTag("[unknown] ignored tag")).toEqual({
			tag: null,
			body: "[unknown] ignored tag",
		});
	});

	it("extracts concise headlines and detects multi-line bodies", () => {
		expect(extractPostHeadline("## Summary headline\nMore details")).toEqual({
			headline: "Summary headline",
			hasMore: true,
		});
		expect(extractPostHeadline("Single short line")).toEqual({
			headline: "Single short line",
			hasMore: false,
		});
		expect(extractPostHeadline("   \n- Bullet headline")).toEqual({
			headline: "Bullet headline",
			hasMore: false,
		});
	});
});

describe("swarmStore state, session links & event reducers", () => {
	it("hydrates swarms sorted newest first and selects the first active swarm", async () => {
		const doneOld = makeSwarm({
			swarmId: "sw-done",
			status: "done",
			updatedAt: "2026-12-11T12:00:00Z",
		});
		const runningOlder = makeSwarm({
			swarmId: "sw-live",
			status: "running",
			updatedAt: "2026-12-11T11:00:00Z",
		});
		apiMocks.listSwarms.mockResolvedValue([runningOlder, doneOld]);

		await swarmStore.getState().hydrate();
		const state = swarmStore.getState();

		expect(state.hydrated).toBe(true);
		expect(state.swarmOrder).toEqual(["sw-done", "sw-live"]);
		expect(state.activeSwarmId).toBe("sw-live");
		expect(state.selectedMemberName).toBe("coordinator");
	});

	it("deduplicates and sorts board posts arriving via agent:swarm-post", () => {
		const initial = makeSwarm({ posts: [makePost({ id: 1 })] });
		swarmStore.getState().applySwarmSnapshot(initial);

		swarmStore.getState().applySwarmPost({
			swarmId: "sw-1",
			post: makePost({
				id: 3,
				from: "worker-1",
				to: ["coordinator"],
				kind: "message",
				content: "Finished check",
				createdAt: "2026-12-11T10:02:00Z",
			}),
		});
		swarmStore.getState().applySwarmPost({
			swarmId: "sw-1",
			post: makePost({
				id: 2,
				from: "coordinator",
				to: ["worker-1"],
				kind: "brief",
				content: "Check section 3",
				createdAt: "2026-12-11T10:01:00Z",
			}),
		});
		swarmStore.getState().applySwarmPost({
			swarmId: "sw-1",
			post: makePost({
				id: 2,
				from: "coordinator",
				to: ["worker-1"],
				kind: "brief",
				content: "Check section 3 (updated)",
				createdAt: "2026-12-11T10:01:05Z",
			}),
		});

		const posts = swarmStore.getState().swarms["sw-1"]?.posts ?? [];
		expect(posts.map((p) => p.id)).toEqual([1, 2, 3]);
		expect(posts[1]?.content).toBe("Check section 3 (updated)");
	});

	it("streams text, reasoning, and tool events per member and resets on new turn sessionId", () => {
		const key = swarmMemberStreamKey("sw-1", "worker-1");

		swarmStore.getState().applyAgentStreamEvent({
			sessionId: "swarm:sw-1:worker-1:1",
			chunk: "Reading paper",
			kind: "message",
		});
		swarmStore.getState().applyAgentStreamEvent({
			sessionId: "swarm:sw-1:worker-1:1",
			delta: " abstract…",
			kind: "message",
		});
		swarmStore.getState().applyAgentStreamEvent({
			sessionId: "swarm:sw-1:worker-1:1",
			chunk: "Checking claim 2",
			kind: "thought",
		});
		swarmStore.getState().applyAgentStreamEvent({
			sessionId: "chat-session-99",
			chunk: "ignored",
			kind: "message",
		});

		swarmStore.getState().applyAgentToolEvent({
			sessionId: "swarm:sw-1:worker-1:1",
			toolCallId: "t-1",
			title: "read_file paper.tex",
			kind: "read",
			status: "in_progress",
		});
		expect(swarmStore.getState().streams[key]?.activeToolTitle).toBe(
			"read_file paper.tex",
		);

		swarmStore.getState().applyAgentToolEvent({
			sessionId: "swarm:sw-1:worker-1:1",
			toolId: "t-1",
			title: "read_file paper.tex",
			status: "completed",
		});

		const turn1 = swarmStore.getState().streams[key];
		expect(turn1?.text).toBe("Reading paper abstract…");
		expect(turn1?.reasoning).toBe("Checking claim 2");
		expect(turn1?.tools).toHaveLength(1);
		expect(turn1?.tools[0]?.status).toBe("completed");
		expect(turn1?.activeToolTitle).toBeNull();

		swarmStore.getState().applySwarmStream({
			swarmId: "sw-1",
			memberName: "worker-1",
			sessionId: "swarm:sw-1:worker-1:2",
			kind: "message",
			delta: "Turn 2 start",
		});
		const turn2 = swarmStore.getState().streams[key];
		expect(turn2?.sessionId).toBe("swarm:sw-1:worker-1:2");
		expect(turn2?.text).toBe("Turn 2 start");
		expect(turn2?.reasoning).toBe("");
		expect(turn2?.tools).toHaveLength(0);
	});

	it("handles start, send, killMember, interrupt, stop, and delete actions", async () => {
		const started = makeSwarm({
			swarmId: "sw-new",
			members: [
				makeMember(),
				makeMember({
					name: "coder",
					isCoordinator: false,
					agentId: "agent-codex",
					agentName: "Codex",
					agentTemplate: "codex-acp",
				}),
			],
		});
		apiMocks.startSwarm.mockResolvedValue(started);

		await swarmStore.getState().startSwarm({
			goal: "Draft related work",
			coordinatorAgentId: "agent-claude",
			allowedAgentIds: ["agent-claude", "agent-codex"],
			rolePresets: [],
		});
		expect(swarmStore.getState().activeSwarmId).toBe("sw-new");

		swarmStore.getState().bindSessionSwarm("session-1", "sw-new");
		swarmStore.getState().openSidePane("sw-new", "overview");
		expect(swarmStore.getState().sidePaneOpen).toBe(true);

		const afterSend = makeSwarm({
			...started,
			posts: [
				makePost({ id: 1 }),
				makePost({ id: 2, to: ["coder"], content: "Focus on table 2" }),
			],
		});
		apiMocks.sendSwarmMessage.mockResolvedValue(afterSend);
		await swarmStore
			.getState()
			.sendMessage("sw-new", "Focus on table 2", "coder");
		expect(swarmStore.getState().swarms["sw-new"]?.posts).toHaveLength(2);

		const afterKill = makeSwarm({
			...afterSend,
			members: [
				makeMember(),
				makeMember({
					name: "coder",
					isCoordinator: false,
					status: "stopped",
				}),
			],
		});
		apiMocks.killSwarmMember.mockResolvedValue(afterKill);
		await swarmStore.getState().killMember("sw-new", "coder");
		expect(
			swarmStore
				.getState()
				.swarms["sw-new"]?.members.find((m) => m.name === "coder")?.status,
		).toBe("stopped");

		const interrupted = makeSwarm({ ...afterKill, status: "waiting" });
		apiMocks.interruptSwarm.mockResolvedValue(interrupted);
		await swarmStore.getState().interruptSwarm("sw-new");
		expect(swarmStore.getState().swarms["sw-new"]?.status).toBe("waiting");

		const stopped = makeSwarm({ ...interrupted, status: "stopped" });
		apiMocks.stopSwarm.mockResolvedValue(stopped);
		await swarmStore.getState().stopSwarm("sw-new");
		expect(swarmStore.getState().swarms["sw-new"]?.status).toBe("stopped");

		swarmStore.getState().applySwarmStream({
			swarmId: "sw-new",
			memberName: "coordinator",
			sessionId: "swarm:sw-new:coordinator:1",
			kind: "message",
			delta: "bye",
		});
		apiMocks.deleteSwarm.mockResolvedValue(true);
		const deleted = await swarmStore.getState().deleteSwarm("sw-new");
		expect(deleted).toBe(true);
		expect(swarmStore.getState().swarms["sw-new"]).toBeUndefined();
		expect(swarmStore.getState().activeSwarmId).toBeNull();
		expect(swarmStore.getState().sidePaneOpen).toBe(false);
		expect(swarmStore.getState().swarmIdBySession["session-1"]).toBeUndefined();
		expect(
			swarmStore.getState().streams[
				swarmMemberStreamKey("sw-new", "coordinator")
			],
		).toBeUndefined();
	});

	it("persists session-to-swarm bindings in storage and manages side-pane state", () => {
		const sw1 = makeSwarm({
			swarmId: "sw-1",
			members: [
				makeMember(),
				makeMember({ name: "coder", isCoordinator: false }),
			],
		});
		const sw2 = makeSwarm({
			swarmId: "sw-2",
			members: [makeMember()],
		});
		swarmStore.getState().applySwarmSnapshot(sw1);
		swarmStore.getState().applySwarmSnapshot(sw2);

		// Session bindings persist under SWARM_SESSION_LINKS_STORAGE_KEY
		swarmStore.getState().bindSessionSwarm("tab-a", "sw-1");
		swarmStore.getState().bindSessionSwarm("provider-a", "sw-1");
		swarmStore.getState().bindSessionSwarm("tab-b", "sw-2");
		expect(swarmStore.getState().swarmIdBySession).toEqual({
			"tab-a": "sw-1",
			"provider-a": "sw-1",
			"tab-b": "sw-2",
		});
		expect(
			JSON.parse(localStorage.getItem(SWARM_SESSION_LINKS_STORAGE_KEY) ?? "{}"),
		).toEqual({
			"tab-a": "sw-1",
			"provider-a": "sw-1",
			"tab-b": "sw-2",
		});

		swarmStore.getState().unbindSessionSwarm("provider-a");
		expect(swarmStore.getState().swarmIdBySession).toEqual({
			"tab-a": "sw-1",
			"tab-b": "sw-2",
		});

		// Reloading store hydrates persisted bindings cleanly
		resetSwarmStore({ includePersistedLinks: true });
		expect(swarmStore.getState().swarmIdBySession).toEqual({
			"tab-a": "sw-1",
			"tab-b": "sw-2",
		});

		// Re-seed snapshots and verify side-pane actions
		swarmStore.getState().applySwarmSnapshot(sw1);
		swarmStore.getState().applySwarmSnapshot(sw2);
		expect(swarmStore.getState().sidePaneOpen).toBe(false);
		expect(swarmStore.getState().sidePaneTab).toBe("overview");

		swarmStore.getState().openSidePane("sw-1", "board");
		expect(swarmStore.getState().sidePaneOpen).toBe(true);
		expect(swarmStore.getState().activeSwarmId).toBe("sw-1");
		expect(swarmStore.getState().sidePaneTab).toBe("board");

		swarmStore.getState().selectMember("coder");
		expect(swarmStore.getState().selectedMemberName).toBe("coder");

		swarmStore.getState().setSidePaneTab("graph");
		expect(swarmStore.getState().sidePaneTab).toBe("graph");

		// Toggling a different swarm keeps the side pane open and switches activeSwarmId
		swarmStore.getState().toggleSidePane("sw-2");
		expect(swarmStore.getState().sidePaneOpen).toBe(true);
		expect(swarmStore.getState().activeSwarmId).toBe("sw-2");
		expect(swarmStore.getState().selectedMemberName).toBe("coordinator");

		// Toggling the same open swarm closes the side pane
		swarmStore.getState().toggleSidePane("sw-2");
		expect(swarmStore.getState().sidePaneOpen).toBe(false);

		// Explicit closeSidePane is idempotent
		swarmStore.getState().openSidePane("sw-1", "members");
		swarmStore.getState().closeSidePane();
		expect(swarmStore.getState().sidePaneOpen).toBe(false);
	});
});
