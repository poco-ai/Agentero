// @vitest-environment happy-dom

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import type { TFunction } from "i18next";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSwitcher } from "@/components/agent/agent-switcher";
import { mergeImportedSessions } from "@/components/agent/hooks/use-agent-history";
import { resetSessionContextRefs } from "@/components/agent/hooks/use-agent-panel-context";
import { retainSessionsAcrossAgentSwitch } from "@/components/agent/use-agent-panel";
import {
	type AgentSessionRecord,
	createAgentSessionStore,
	isActiveTabRunning,
} from "@/lib/agent/agent-session-store";
import type { AgentOption } from "@/lib/agent/chat-state";
import { createAgentSessionController } from "@/lib/agent/runtime/session-controller";
import {
	hasPendingCompletion,
	sessionMetaKey,
	sessionMetaStore,
} from "@/lib/agent/session-meta-store";
import { ThinkTagParser } from "@/lib/agent/stream-parse";

vi.mock("@/lib/system/notifications", () => ({
	notifySystem: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/ui/sound", () => ({
	playCue: vi.fn(),
}));

vi.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string) => key,
		i18n: { language: "en" },
	}),
	initReactI18next: { type: "3rdParty", init: () => {} },
}));

function makeSession(
	opts: Partial<AgentSessionRecord> & { id: string },
): AgentSessionRecord {
	return {
		id: opts.id,
		agentId: opts.agentId ?? "agent-a",
		source: opts.source ?? "local",
		title: opts.title ?? "Background task",
		agentName: opts.agentName ?? "Agent A",
		startedAt: opts.startedAt ?? "2026/12/29 01:00:00",
		lines: opts.lines ?? [
			{ id: "u1", kind: "user", text: "Background task" },
			{ id: "a1", kind: "agent", parts: [], streaming: true },
		],
		status: opts.status ?? "running",
		providerSessionId: opts.providerSessionId ?? null,
		...opts,
	};
}

describe("isActiveTabRunning with background turns", () => {
	it("returns true only when the active tab itself is running", () => {
		const store = createAgentSessionStore();
		store.getState().setSessions([
			makeSession({ id: "sess-a", agentId: "agent-a", status: "running" }),
			makeSession({
				id: "sess-done",
				agentId: "agent-a",
				status: "completed",
			}),
		]);

		store.getState().setActiveTabId("sess-a");
		expect(isActiveTabRunning(store.getState())).toBe(true);

		store.getState().startDraft();
		expect(isActiveTabRunning(store.getState())).toBe(false);

		store.getState().setActiveTabId("sess-done");
		expect(isActiveTabRunning(store.getState())).toBe(false);
	});
});

describe("retainSessionsAcrossAgentSwitch", () => {
	it("keeps running background sessions and target-agent sessions while dropping finished other-agent rows", () => {
		const sessions = [
			makeSession({ id: "a-run", agentId: "agent-a", status: "running" }),
			makeSession({ id: "a-done", agentId: "agent-a", status: "completed" }),
			makeSession({ id: "b-done", agentId: "agent-b", status: "completed" }),
		];

		const retained = retainSessionsAcrossAgentSwitch(sessions, "agent-b");
		expect(retained.map((item) => item.id)).toEqual(["a-run", "b-done"]);
	});
});

describe("resetSessionContextRefs", () => {
	it("preserves tracking refs for running background sessions while clearing finished ones", () => {
		const refs = {
			sessionContextGenRef: { current: 1 },
			historyGenRef: { current: 2 },
			historyHydrationGenRef: { current: 3 },
			pendingSubmissionSessionIdRef: { current: "stale-sub" as string | null },
			pendingTerminalEventsRef: {
				current: new Map([
					["sess-run", { kind: "failed" as const, error: "keep" }],
					["sess-done", { kind: "failed" as const, error: "drop" }],
				]),
			},
			pendingSessionEventsRef: {
				current: new Map([
					["sess-run", []],
					["sess-done", []],
				]),
			},
			pendingPaperRefBySessionRef: {
				current: new Map([
					[
						"sess-run",
						{ id: "p1", path: "papers/a", vaultPath: "/v", addedAt: 1 },
					],
					[
						"sess-done",
						{ id: "p2", path: "papers/b", vaultPath: "/v", addedAt: 2 },
					],
				]),
			},
			knownSessionIdsRef: { current: new Set(["sess-run", "sess-done"]) },
			thinkParsersRef: {
				current: new Map([
					["sess-run", new ThinkTagParser()],
					["sess-done", new ThinkTagParser()],
				]),
			},
		};

		resetSessionContextRefs(refs, {
			preserveSessionIds: new Set(["sess-run"]),
		});

		expect(refs.sessionContextGenRef.current).toBe(2);
		expect(refs.historyGenRef.current).toBe(3);
		expect(refs.historyHydrationGenRef.current).toBe(4);
		expect(refs.pendingSubmissionSessionIdRef.current).toBeNull();
		expect([...refs.knownSessionIdsRef.current]).toEqual(["sess-run"]);
		expect([...refs.thinkParsersRef.current.keys()]).toEqual(["sess-run"]);
		expect([...refs.pendingPaperRefBySessionRef.current.keys()]).toEqual([
			"sess-run",
		]);
		expect([...refs.pendingTerminalEventsRef.current.keys()]).toEqual([
			"sess-run",
		]);
		expect([...refs.pendingSessionEventsRef.current.keys()]).toEqual([
			"sess-run",
		]);
	});
});

describe("background session streaming and completion across agent switch", () => {
	const metaKey = sessionMetaKey("agent-a", "prov-a");

	afterEach(() => {
		sessionMetaStore.getState().removeSessionMeta(metaKey);
	});

	it("continues streaming, closes think tags, and finalizes metadata after switching to Agent B", () => {
		const sessionStore = createAgentSessionStore();
		const runningSession = makeSession({
			id: "sess-a",
			agentId: "agent-a",
			status: "running",
		});
		sessionStore.getState().setSessions([runningSession]);
		sessionStore.getState().setActiveTabId("sess-a");

		const refs = {
			activeConversationRef: { current: null as string | null },
			activeTabRef: { current: "sess-a" },
			sessionContextGenRef: { current: 0 },
			historyGenRef: { current: 0 },
			historyHydrationGenRef: { current: 0 },
			knownSessionIdsRef: { current: new Set(["sess-a"]) },
			pendingPaperRefBySessionRef: {
				current: new Map([
					[
						"sess-a",
						{ id: "paper-1", path: "papers/p1", vaultPath: "/v", addedAt: 10 },
					],
				]),
			},
			pendingSessionEventsRef: { current: new Map() },
			pendingSubmissionSessionIdRef: { current: null as string | null },
			pendingTerminalEventsRef: { current: new Map() },
			sessionHistoryRef: { current: sessionStore.getState().sessions },
			submittingRef: { current: false },
			thinkParsersRef: { current: new Map<string, ThinkTagParser>() },
		};
		sessionStore.subscribe(() => {
			refs.sessionHistoryRef.current = sessionStore.getState().sessions;
		});

		const controller = createAgentSessionController(() => ({
			scopeId: null,
			sessionStore,
			refs,
			t: ((key: string) => key) as unknown as TFunction<"agent", undefined>,
			setSessionHistory: sessionStore.getState().setSessions,
			applyModelsEvent: vi.fn(),
			applyEffortEvent: vi.fn(),
			applyFastModeEvent: vi.fn(),
			setUsage: vi.fn(),
			setUsageBySession: vi.fn(),
			setAcpCommandsByAgent: vi.fn(),
			setAgentListenersReady: vi.fn(),
			setToolAskUserRequest: vi.fn(),
			setPhaseBySession: vi.fn(),
			setSteeringReady: vi.fn(),
		}));

		// 1. Agent A streams an opening <think> tag before the user switches away.
		controller.applyStreamEvent({
			sessionId: "sess-a",
			chunk: "<think>step 1 ",
			kind: "message",
		});
		controller.flushAllStreamBuffers();

		// 2. User clicks '+' to enter draft, then switches to Agent B.
		sessionStore.getState().startDraft();
		refs.activeTabRef.current = "draft";
		expect(isActiveTabRunning(sessionStore.getState())).toBe(false);

		const runningIds = new Set(
			sessionStore
				.getState()
				.sessions.filter((item) => item.status === "running")
				.map((item) => item.id),
		);
		resetSessionContextRefs(refs, { preserveSessionIds: runningIds });
		sessionStore
			.getState()
			.setSessions((prev) => retainSessionsAcrossAgentSwitch(prev, "agent-b"));

		// 3. Agent B loads its ACP history; mergeImportedSessions must keep sess-a.
		const merged = mergeImportedSessions(
			sessionStore.getState().sessions,
			[
				{
					sessionId: "b-hist",
					cwd: "/v",
					title: "Agent B history",
					updatedAt: "2026-12-29T00:00:00Z",
				},
			],
			"agent-b",
			"Agent B",
			"en",
		);
		sessionStore.getState().setSessions(merged.sessions);
		expect(sessionStore.getState().sessions.map((s) => s.id)).toEqual([
			"b-hist",
			"sess-a",
		]);

		// 4. Even while Agent B is mid-submit, sess-a events must not be deferred.
		refs.submittingRef.current = true;
		refs.pendingSubmissionSessionIdRef.current = null;
		expect(controller.shouldDeferTerminalEvent("sess-a")).toBe(false);

		controller.applyStreamEvent({
			sessionId: "sess-a",
			chunk: "step 2</think>Final answer",
			kind: "message",
		});
		controller.completeSession({
			sessionId: "sess-a",
			providerSessionId: "prov-a",
			content: "Final answer",
			stopReason: "end_turn",
		});

		const settled = sessionStore
			.getState()
			.sessions.find((item) => item.id === "sess-a");
		expect(settled?.status).toBe("completed");
		expect(settled?.providerSessionId).toBe("prov-a");
		const agentLine = settled?.lines.find((line) => line.kind === "agent");
		expect(agentLine?.kind).toBe("agent");
		if (agentLine?.kind === "agent") {
			expect(agentLine.streaming).toBe(false);
			expect(agentLine.parts).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						type: "reasoning",
						text: "step 1 step 2",
					}),
					expect.objectContaining({
						type: "text",
						text: "Final answer",
					}),
				]),
			);
		}
		const entry = sessionMetaStore.getState().entries[metaKey];
		expect(entry?.papers).toHaveLength(1);
		expect(hasPendingCompletion(entry)).toBe(true);
	});
});

describe("AgentSwitcher disabled state", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
	});

	it("stays enabled on draft even when another session is running, and disables when the active tab is running", async () => {
		const options: AgentOption[] = [
			{
				key: "a",
				id: "agent-a",
				name: "Agent A",
				template: "claude",
				templateId: "claude",
				isDefault: true,
			},
			{
				key: "b",
				id: "agent-b",
				name: "Agent B",
				template: "codex",
				templateId: "codex",
				isDefault: false,
			},
		];
		const store = createAgentSessionStore();
		store
			.getState()
			.setSessions([makeSession({ id: "sess-a", status: "running" })]);

		// Active tab is running -> disabled.
		store.getState().setActiveTabId("sess-a");
		await act(async () => {
			root.render(
				createElement(AgentSwitcher, {
					options,
					selected: options[0],
					selectedAgentId: "agent-a",
					disabled: isActiveTabRunning(store.getState()),
					onSelect: vi.fn(),
				}),
			);
		});
		expect(container.querySelector("button")?.disabled).toBe(true);

		// User clicks '+' -> draft -> enabled even though sess-a is still running.
		store.getState().startDraft();
		await act(async () => {
			root.render(
				createElement(AgentSwitcher, {
					options,
					selected: options[0],
					selectedAgentId: "agent-a",
					disabled: isActiveTabRunning(store.getState()),
					onSelect: vi.fn(),
				}),
			);
		});
		expect(container.querySelector("button")?.disabled).toBe(false);
	});
});
