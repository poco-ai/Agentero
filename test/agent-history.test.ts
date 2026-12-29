import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mergeSidebarHistorySessions } from "@/components/agent/agent-history";
import {
	deleteHistorySession,
	hydrateSessionTitles,
	mergeImportedSessions,
	renameHistorySessionTitle,
	sanitizeChatLines,
	sessionsNeedingTitleHydration,
} from "@/components/agent/hooks/use-agent-history";
import * as agentApi from "@/lib/agent";
import {
	type AgentSessionRecord,
	agentSessionStore,
} from "@/lib/agent/agent-session-store";
import { ANNOTATION_APPENDIX_LEAD } from "@/lib/agent/annotation-prompt";
import type { AcpSessionInfo } from "@/lib/agent/api";
import {
	encodeMentionToken,
	encodeSkillToken,
} from "@/lib/agent/composer-inline-tokens";
import * as titleCache from "@/lib/agent/history-title-cache";
import {
	isDismissedAcpSession,
	isSessionIdPrefixTitle,
	rememberDismissedAcpSession,
	rememberEmptyAcpSession,
	titleFromLoadedHistory,
} from "@/lib/agent/history-title-cache";
import {
	sessionMetaKey,
	sessionMetaStore,
} from "@/lib/agent/session-meta-store";
import { extractSessionTurnMarkups } from "@/lib/agent/turn-markup-persistence";

vi.mock("@/lib/agent", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/agent")>();
	return {
		...actual,
		loadSession: vi.fn(),
		deleteSession: vi.fn(),
		cancelAgentRun: vi.fn(),
	};
});

function makeRecord(
	opts: Partial<AgentSessionRecord> & { id: string },
): AgentSessionRecord {
	return {
		id: opts.id,
		agentId: opts.agentId ?? "agent-1",
		source: opts.source ?? "external",
		title: opts.title ?? "",
		agentName: opts.agentName ?? "Agent",
		startedAt: opts.startedAt ?? "2026/8/21 19:11:00",
		lines: opts.lines ?? [],
		status: opts.status ?? "completed",
		providerSessionId: opts.providerSessionId ?? null,
		...opts,
	};
}

function makeAcpSession(
	opts: Partial<AcpSessionInfo> & { sessionId: string },
): AcpSessionInfo {
	return {
		sessionId: opts.sessionId,
		cwd: opts.cwd ?? "/vault",
		title: opts.title ?? null,
		updatedAt: opts.updatedAt ?? "2026-08-21T19:11:00Z",
		...opts,
	};
}

describe("sanitizeChatLines", () => {
	it("preserves visualAnnotations and images on user turns", () => {
		const lines = [
			{
				id: "l1",
				kind: "user" as const,
				text: "explain",
				visualAnnotations: [
					{
						id: "v1",
						page: 1,
						comment: "region",
						image: { data: "base64", mimeType: "image/png" },
					},
				],
				images: [{ data: "base64", mimeType: "image/png" }],
			},
		];
		const out = sanitizeChatLines(lines);
		expect(out).toHaveLength(1);
		expect(out[0]?.visualAnnotations).toHaveLength(1);
		expect(out[0]?.visualAnnotations?.[0]?.id).toBe("v1");
		expect(out[0]?.images).toHaveLength(1);
	});

	it("keeps a chip-only user turn and its markup", () => {
		const lines = [
			{
				id: "l1",
				kind: "user" as const,
				text: "",
				markup: encodeMentionToken("notes/论文关系图.md"),
			},
		];
		const out = sanitizeChatLines(lines);
		expect(out).toHaveLength(1);
		expect(out[0]?.kind === "user" && out[0].markup).toContain("{{m:");
	});

	it("drops empty user turns that have no text, visuals, or images", () => {
		const lines = [
			{
				id: "l1",
				kind: "user" as const,
				text: "   ",
			},
		];
		expect(sanitizeChatLines(lines)).toHaveLength(0);
	});

	it("keeps the send-time snapshot after stripping the appendix", () => {
		const prompt = [
			"You are an assistant working inside a Agentero research Vault.",
			"",
			"Annotation 1",
			"Title: Attention",
			"Page: 4",
			"Quoted text:",
			"> scaled dot-product",
			"User comment on this quote only: read this",
			"",
			"User request:",
			"解释 [Annotation 1]",
			"",
			`${ANNOTATION_APPENDIX_LEAD} Address each numbered annotation separately.`,
			"",
			"## Annotation 2",
			"Visual annotation — page 8",
			"User comment: the figure",
		].join("\n");
		const out = sanitizeChatLines([{ id: "l1", kind: "user", text: prompt }]);
		expect(out).toHaveLength(1);
		expect(out[0]?.kind === "user" && out[0].text).toBe("解释 [Annotation 1]");
		expect(out[0]?.kind === "user" && out[0].annotationSnapshots).toEqual([
			expect.objectContaining({
				n: 1,
				quote: "scaled dot-product",
				comment: "read this",
				page: 4,
			}),
			expect.objectContaining({
				n: 2,
				kind: "visual",
				page: 8,
				comment: "the figure",
			}),
		]);
		const again = sanitizeChatLines(out);
		expect(again[0]?.kind === "user" && again[0].text).toBe(
			"解释 [Annotation 1]",
		);
		expect(
			again[0]?.kind === "user" && again[0].annotationSnapshots?.[0]?.quote,
		).toBe("scaled dot-product");
	});

	it("leaves a marker with no appendix unchanged", () => {
		const out = sanitizeChatLines([
			{ id: "l1", kind: "user", text: "请看 [Annotation 3]" },
		]);
		expect(out[0]?.kind === "user" && out[0].text).toBe("请看 [Annotation 3]");
		expect(
			out[0]?.kind === "user" && out[0].annotationSnapshots,
		).toBeUndefined();
	});

	it("keeps user turns that are visual-only", () => {
		const lines = [
			{
				id: "l1",
				kind: "user" as const,
				text: "",
				visualAnnotations: [
					{
						id: "v1",
						page: 1,
						comment: "region",
						image: { data: "base64", mimeType: "image/png" },
					},
				],
			},
		];
		expect(sanitizeChatLines(lines)).toHaveLength(1);
	});

	it("strips slim <agentero_turn> footers and restores chip-only turns on replay", () => {
		const footer =
			"<agentero_turn>AGENTERO_TURN=550e8400-e29b-41d4-a716-446655440000 receipt=660e8400-e29b-41d4-a716-446655440001</agentero_turn>";
		const chipMarkup = encodeMentionToken("notes/paper.md");
		const saved = extractSessionTurnMarkups([
			{ id: "orig-1", kind: "user", text: "", markup: chipMarkup },
		]);

		const replayed = sanitizeChatLines(
			[
				{ id: "r1", kind: "user", text: footer },
				{
					id: "r2",
					kind: "user",
					text: `Follow-up question\n\n${footer}`,
				},
			],
			saved,
		);

		expect(replayed).toHaveLength(2);
		expect(replayed[0]?.kind === "user" && replayed[0].text).toBe("");
		expect(replayed[0]?.kind === "user" && replayed[0].markup).toBe(chipMarkup);
		expect(replayed[1]?.kind === "user" && replayed[1].text).toBe(
			"Follow-up question",
		);
	});
});

describe("isSessionIdPrefixTitle", () => {
	it("matches the historical 8-char slice and leading Kimi-style leftovers", () => {
		expect(isSessionIdPrefixTitle("ses_3a2a", "ses_3a2abcdef")).toBe(true);
		expect(isSessionIdPrefixTitle("ses_3a2", "ses_3a2abcdef")).toBe(true);
		expect(isSessionIdPrefixTitle("ses_3a2abcdef", "ses_3a2abcdef")).toBe(true);
		expect(
			isSessionIdPrefixTitle("Summarize this paper", "ses_3a2abcdef"),
		).toBe(false);
	});
});

describe("titleFromLoadedHistory", () => {
	it("uses the first user turn when present", () => {
		const history = {
			sessionId: "s1",
			lines: [
				{ id: "l1", kind: "agent" as const, text: "hello" },
				{ id: "l2", kind: "user" as const, text: "summarize this paper" },
			],
		};
		expect(titleFromLoadedHistory(history)).toBe("summarize this paper");
	});

	it("falls back to the ACP-provided title when there is no user turn", () => {
		const history = {
			sessionId: "s1",
			title: "ACP title",
			lines: [{ id: "l1", kind: "agent" as const, text: "hello" }],
		};
		expect(titleFromLoadedHistory(history)).toBe("ACP title");
	});

	it("returns empty string when neither user turn nor ACP title exists", () => {
		const history = {
			sessionId: "s1",
			lines: [{ id: "l1", kind: "agent" as const, text: "hello" }],
		};
		expect(titleFromLoadedHistory(history)).toBe("");
	});
});

describe("mergeImportedSessions", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("omits sessions already known to have no transcript", () => {
		const storage = new Map<string, string>();
		vi.stubGlobal("localStorage", {
			getItem: (key: string) => storage.get(key) ?? null,
			setItem: (key: string, value: string) => {
				storage.set(key, value);
			},
			removeItem: (key: string) => {
				storage.delete(key);
			},
		});
		rememberEmptyAcpSession("agent-1", "s1");

		const { sessions } = mergeImportedSessions(
			[],
			[makeAcpSession({ sessionId: "s1", title: "New chat" })],
			"agent-1",
			"Agent",
			"zh-CN",
		);

		expect(sessions).toHaveLength(0);
	});

	it("omits sessions the user deleted, including a local running row", () => {
		const storage = new Map<string, string>();
		vi.stubGlobal("localStorage", {
			getItem: (key: string) => storage.get(key) ?? null,
			setItem: (key: string, value: string) => {
				storage.set(key, value);
			},
			removeItem: (key: string) => {
				storage.delete(key);
			},
		});
		rememberDismissedAcpSession("agent-1", "prov");

		const { sessions } = mergeImportedSessions(
			[
				makeRecord({
					id: "runtime",
					providerSessionId: "prov",
					source: "local",
					status: "running",
					lines: [{ id: "u1", kind: "user" as const, text: "hello" }],
				}),
			],
			[makeAcpSession({ sessionId: "prov", title: "Kept" })],
			"agent-1",
			"Agent",
			"zh-CN",
		);

		expect(sessions).toHaveLength(0);
		expect(isDismissedAcpSession("agent-1", "prov")).toBe(true);
	});

	it("flags untitled external sessions as hydration candidates", () => {
		const prev: AgentSessionRecord[] = [];
		const chatSessions = [makeAcpSession({ sessionId: "s1", title: null })];

		const { sessions, hydrationCandidates } = mergeImportedSessions(
			prev,
			chatSessions,
			"agent-1",
			"Agent",
			"zh-CN",
		);

		expect(sessions).toHaveLength(1);
		// Empty until hydration / open — never seed with the session-id prefix (#484).
		expect(sessions[0].title).toBe("");
		expect(hydrationCandidates).toHaveLength(1);
		expect(hydrationCandidates[0].id).toBe("s1");
	});

	it("does not flag titled external sessions", () => {
		const prev: AgentSessionRecord[] = [];
		const chatSessions = [
			makeAcpSession({ sessionId: "s1", title: "Already named" }),
		];

		const { sessions, hydrationCandidates } = mergeImportedSessions(
			prev,
			chatSessions,
			"agent-1",
			"Agent",
			"zh-CN",
		);

		expect(sessions[0].title).toBe("Already named");
		expect(hydrationCandidates).toHaveLength(0);
	});

	it("derives title from first local user turn when ACP title is empty", () => {
		const prev = [
			makeRecord({
				id: "s1",
				source: "local",
				title: "Local title",
				lines: [
					{
						id: "l1",
						kind: "user" as const,
						text: "local question",
					},
				],
				providerSessionId: "s1",
			}),
		];
		const chatSessions = [makeAcpSession({ sessionId: "s1", title: null })];

		const { sessions, hydrationCandidates } = mergeImportedSessions(
			prev,
			chatSessions,
			"agent-1",
			"Agent",
			"zh-CN",
		);

		expect(sessions[0].title).toBe("local question");
		expect(hydrationCandidates).toHaveLength(0);
	});

	it("drops session-id placeholder titles and flags for hydration", () => {
		const prev = [
			makeRecord({
				id: "s1abcdef",
				source: "local",
				title: "s1abcdef".slice(0, 8),
				lines: [],
				providerSessionId: "s1abcdef",
			}),
		];
		const chatSessions = [
			makeAcpSession({ sessionId: "s1abcdef", title: null }),
		];

		const { sessions, hydrationCandidates } = mergeImportedSessions(
			prev,
			chatSessions,
			"agent-1",
			"Agent",
			"zh-CN",
		);

		expect(sessions[0].title).toBe("");
		expect(hydrationCandidates).toHaveLength(1);
		expect(hydrationCandidates[0].id).toBe("s1abcdef");
	});

	it("keeps a prior human title when there are no lines and ACP title is empty", () => {
		const prev = [
			makeRecord({
				id: "s1",
				source: "external",
				title: "Earlier hydrated title",
				lines: [],
				providerSessionId: "s1",
			}),
		];
		const chatSessions = [makeAcpSession({ sessionId: "s1", title: null })];

		const { sessions, hydrationCandidates } = mergeImportedSessions(
			prev,
			chatSessions,
			"agent-1",
			"Agent",
			"zh-CN",
		);

		expect(sessions[0].title).toBe("Earlier hydrated title");
		expect(hydrationCandidates).toHaveLength(0);
	});

	it("keeps a user-renamed title over a newer ACP title (#710)", () => {
		vi.spyOn(titleCache, "getOverriddenHistoryTitle").mockReturnValue(
			"My rename",
		);
		const prev = [
			makeRecord({
				id: "s1",
				source: "external",
				title: "My rename",
				titleLocked: true,
				lines: [],
				providerSessionId: "s1",
			}),
		];
		const chatSessions = [
			makeAcpSession({ sessionId: "s1", title: "ACP pushed title" }),
		];

		const { sessions, hydrationCandidates } = mergeImportedSessions(
			prev,
			chatSessions,
			"agent-1",
			"Agent",
			"zh-CN",
		);

		expect(sessions[0].title).toBe("My rename");
		expect(sessions[0].titleLocked).toBe(true);
		expect(hydrationCandidates).toHaveLength(0);
		vi.mocked(titleCache.getOverriddenHistoryTitle).mockRestore();
	});

	it("falls back to local title or hydrates when ACP title is a truncated Research context prefix", () => {
		const truncated = "Research context for this turn. Attachments are…";
		const prev = [
			makeRecord({
				id: "s-local",
				source: "local",
				title: "一段话总结 AgentCompass",
				lines: [{ id: "l1", kind: "user", text: "一段话总结 AgentCompass" }],
				providerSessionId: "s-local",
			}),
			makeRecord({
				id: "s-stale",
				source: "external",
				title: truncated,
				lines: [],
				providerSessionId: "s-stale",
			}),
		];
		const chatSessions = [
			makeAcpSession({ sessionId: "s-local", title: truncated }),
			makeAcpSession({ sessionId: "s-stale", title: truncated }),
			makeAcpSession({ sessionId: "s-ext", title: truncated }),
		];

		const { sessions, hydrationCandidates } = mergeImportedSessions(
			prev,
			chatSessions,
			"agent-1",
			"Agent",
			"zh-CN",
		);

		expect(sessions.find((s) => s.id === "s-local")?.title).toBe(
			"一段话总结 AgentCompass",
		);
		expect(sessions.find((s) => s.id === "s-stale")?.title).toBe("");
		expect(sessions.find((s) => s.id === "s-ext")?.title).toBe("");
		expect(hydrationCandidates.map((s) => s.id)).toEqual(["s-stale", "s-ext"]);
	});

	it("preserves running sessions from other agents while dropping their finished rows", () => {
		const prev = [
			makeRecord({
				id: "other-running",
				agentId: "agent-a",
				source: "local",
				title: "Long background task",
				status: "running",
				lines: [{ id: "u1", kind: "user", text: "Long background task" }],
			}),
			makeRecord({
				id: "other-done",
				agentId: "agent-a",
				source: "local",
				title: "Finished task",
				status: "completed",
				lines: [{ id: "u2", kind: "user", text: "Finished task" }],
			}),
		];
		const chatSessions = [
			makeAcpSession({ sessionId: "b-1", title: "Agent B chat" }),
		];

		const { sessions, hydrationCandidates } = mergeImportedSessions(
			prev,
			chatSessions,
			"agent-b",
			"Agent B",
			"zh-CN",
		);

		expect(sessions.map((s) => s.id)).toEqual(["b-1", "other-running"]);
		expect(sessions.find((s) => s.id === "other-running")).toMatchObject({
			agentId: "agent-a",
			status: "running",
			title: "Long background task",
		});
		expect(hydrationCandidates).toHaveLength(0);
	});
});

describe("applyCachedHistoryTitles cross-agent guard", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("does not overwrite titles on preserved sessions belonging to another agent", () => {
		const storage = new Map<string, string>();
		vi.stubGlobal("localStorage", {
			getItem: (key: string) => storage.get(key) ?? null,
			setItem: (key: string, value: string) => {
				storage.set(key, value);
			},
			removeItem: (key: string) => {
				storage.delete(key);
			},
		});
		titleCache.setUserHistoryTitle("agent-b", "shared-id", "Agent B Override");
		titleCache.setCachedHistoryTitle("agent-b", "shared-id", "Agent B Cached");

		const sessions = [
			makeRecord({
				id: "shared-id",
				agentId: "agent-a",
				title: "Agent A Running",
				status: "running",
			}),
			makeRecord({
				id: "shared-id",
				agentId: "agent-b",
				title: "",
				status: "completed",
			}),
		];

		const next = titleCache.applyCachedHistoryTitles("agent-b", sessions);
		expect(next[0]?.title).toBe("Agent A Running");
		expect(next[0]?.titleLocked).toBeUndefined();
		expect(next[1]?.title).toBe("Agent B Override");
		expect(next[1]?.titleLocked).toBe(true);
	});
});

describe("mergeSidebarHistorySessions", () => {
	it("filters local sessions by agentId even when separateHistory is false", () => {
		const localSessions = [
			makeRecord({
				id: "a-run",
				agentId: "agent-a",
				status: "running",
				title: "Background A",
			}),
			makeRecord({
				id: "b-local",
				agentId: "agent-b",
				status: "completed",
				title: "Local B",
			}),
		];

		const merged = mergeSidebarHistorySessions({
			separateHistory: false,
			localSessions,
			listed: [],
			agentId: "agent-b",
		});

		expect(merged.map((item) => item.id)).toEqual(["b-local"]);
	});

	it("deduplicates listed sessions against current agent local sessions when separateHistory is true", () => {
		const localSessions = [
			makeRecord({
				id: "a-run",
				agentId: "agent-a",
				status: "running",
				title: "Background A",
			}),
			makeRecord({
				id: "b-local",
				agentId: "agent-b",
				providerSessionId: "b-prov",
				status: "completed",
				title: "Local B",
			}),
		];
		const listed = [
			makeRecord({
				id: "b-prov",
				agentId: "agent-b",
				providerSessionId: "b-prov",
				title: "Listed duplicate",
			}),
			makeRecord({
				id: "b-ext",
				agentId: "agent-b",
				providerSessionId: "b-ext",
				title: "Listed extra",
			}),
		];

		const merged = mergeSidebarHistorySessions({
			separateHistory: true,
			localSessions,
			listed,
			agentId: "agent-b",
		});

		expect(merged.map((item) => item.id)).toEqual(["b-local", "b-ext"]);
	});
});

describe("sessionsNeedingTitleHydration", () => {
	it("includes empty and id-prefix titles, skips derived local lines", () => {
		const sessions = [
			makeRecord({ id: "a", title: "" }),
			makeRecord({
				id: "ses_abcdxxxx",
				title: "ses_abcd",
				providerSessionId: "ses_abcdxxxx",
			}),
			makeRecord({
				id: "c",
				title: "",
				lines: [{ id: "l1", kind: "user" as const, text: "hello" }],
			}),
			makeRecord({ id: "d", title: "Real title" }),
			makeRecord({ id: "e", title: "", titleLocked: true }),
		];
		const need = sessionsNeedingTitleHydration(sessions, "agent-1");
		expect(need.map((s) => s.id)).toEqual(["a", "ses_abcdxxxx"]);
	});
});

describe("renameHistorySessionTitle", () => {
	it("locks the title in the session store and writes an override (#710)", () => {
		const setUser = vi
			.spyOn(titleCache, "setUserHistoryTitle")
			.mockImplementation(() => {});
		const item = makeRecord({
			id: "s1",
			title: "Old",
			providerSessionId: "prov-1",
		});
		agentSessionStore.setState({ sessions: [item], activeTabId: "s1" });

		expect(renameHistorySessionTitle(item, "  New title  ")).toBe("New title");
		expect(setUser).toHaveBeenCalledWith(
			"agent-1",
			"s1",
			"New title",
			"prov-1",
		);
		const updated = agentSessionStore
			.getState()
			.sessions.find((session) => session.id === "s1");
		expect(updated?.title).toBe("New title");
		expect(updated?.titleLocked).toBe(true);
		setUser.mockRestore();
	});
});

describe("hydrateSessionTitles", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		vi.spyOn(titleCache, "getCachedHistoryTitle").mockReturnValue(null);
		vi.spyOn(titleCache, "setCachedHistoryTitle").mockImplementation(() => {});
	});

	it("loads untitled sessions and updates their titles", async () => {
		const mockedLoadSession = vi.mocked(agentApi.loadSession);
		mockedLoadSession.mockResolvedValue({
			sessionId: "s1",
			lines: [
				{ id: "l1", kind: "user" as const, text: "what is the main claim?" },
			],
		});

		const setSessionHistory = vi.fn();
		const historyGenRef = { current: 1 };
		const items = [makeRecord({ id: "s1", providerSessionId: "s1" })];

		await hydrateSessionTitles(items, {
			generation: 1,
			historyGenRef,
			selectedAgentId: "agent-1",
			vaultPath: "/vault",
			setSessionHistory,
		});

		expect(mockedLoadSession).toHaveBeenCalledWith({
			agentId: "agent-1",
			sessionId: "s1",
			vaultPath: "/vault",
		});

		expect(setSessionHistory).toHaveBeenCalledTimes(1);
		const updater = setSessionHistory.mock.calls[0][0] as (
			prev: AgentSessionRecord[],
		) => AgentSessionRecord[];
		const next = updater(items);
		expect(next[0].title).toBe("what is the main claim?");
		expect(titleCache.setCachedHistoryTitle).toHaveBeenCalledWith(
			"agent-1",
			"s1",
			"what is the main claim?",
		);
	});

	it("uses the title cache and skips session/load", async () => {
		vi.mocked(titleCache.getCachedHistoryTitle).mockReturnValue("cached title");
		const mockedLoadSession = vi.mocked(agentApi.loadSession);
		const setSessionHistory = vi.fn();
		const historyGenRef = { current: 1 };
		const items = [makeRecord({ id: "s1", providerSessionId: "s1" })];

		await hydrateSessionTitles(items, {
			generation: 1,
			historyGenRef,
			selectedAgentId: "agent-1",
			vaultPath: "/vault",
			setSessionHistory,
		});

		expect(mockedLoadSession).not.toHaveBeenCalled();
		const updater = setSessionHistory.mock.calls[0][0] as (
			prev: AgentSessionRecord[],
		) => AgentSessionRecord[];
		expect(updater(items)[0].title).toBe("cached title");
	});

	it("does nothing when generation changes", async () => {
		const mockedLoadSession = vi.mocked(agentApi.loadSession);
		const setSessionHistory = vi.fn();
		const historyGenRef = { current: 2 };

		await hydrateSessionTitles([makeRecord({ id: "s1" })], {
			generation: 1,
			historyGenRef,
			selectedAgentId: "agent-1",
			vaultPath: null,
			setSessionHistory,
		});

		expect(mockedLoadSession).not.toHaveBeenCalled();
		expect(setSessionHistory).not.toHaveBeenCalled();
	});

	it("drops a loaded session that has no transcript", async () => {
		const mockedLoadSession = vi.mocked(agentApi.loadSession);
		mockedLoadSession.mockResolvedValue({
			sessionId: "s1",
			title: "New chat",
			lines: [],
		});
		vi.spyOn(titleCache, "rememberEmptyAcpSession").mockImplementation(
			() => {},
		);

		const setSessionHistory = vi.fn();
		const historyGenRef = { current: 1 };
		const items = [makeRecord({ id: "s1", providerSessionId: "s1" })];

		await hydrateSessionTitles(items, {
			generation: 1,
			historyGenRef,
			selectedAgentId: "agent-1",
			vaultPath: "/vault",
			setSessionHistory,
		});

		expect(titleCache.rememberEmptyAcpSession).toHaveBeenCalledWith(
			"agent-1",
			"s1",
		);
		const updater = setSessionHistory.mock.calls[0][0] as (
			prev: AgentSessionRecord[],
		) => AgentSessionRecord[];
		expect(updater(items)).toEqual([]);
	});

	it("ignores failed loads silently", async () => {
		const mockedLoadSession = vi.mocked(agentApi.loadSession);
		mockedLoadSession.mockRejectedValue(new Error("network"));

		const setSessionHistory = vi.fn();
		const historyGenRef = { current: 1 };

		await hydrateSessionTitles([makeRecord({ id: "s1" })], {
			generation: 1,
			historyGenRef,
			selectedAgentId: "agent-1",
			vaultPath: null,
			setSessionHistory,
		});

		expect(mockedLoadSession).toHaveBeenCalledTimes(1);
		expect(setSessionHistory).not.toHaveBeenCalled();
	});
});

describe("deleteHistorySession", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		agentSessionStore.getState().setSessions([]);
		agentSessionStore.getState().startDraft();
	});

	function stubStorage() {
		const storage = new Map<string, string>();
		vi.stubGlobal("localStorage", {
			getItem: (key: string) => storage.get(key) ?? null,
			setItem: (key: string, value: string) => {
				storage.set(key, value);
			},
			removeItem: (key: string) => {
				storage.delete(key);
			},
		});
	}

	it("cancels a running turn, hides the provider id, and leaves the open draft", async () => {
		stubStorage();
		vi.mocked(agentApi.cancelAgentRun).mockResolvedValue(undefined);
		vi.mocked(agentApi.deleteSession).mockResolvedValue({
			sessionId: "prov",
			deletedOnAgent: false,
			agentError: null,
		});
		agentSessionStore.getState().setSessions([
			makeRecord({
				id: "runtime",
				providerSessionId: "prov",
				status: "running",
			}),
		]);
		agentSessionStore.getState().setActiveTabId("runtime");

		const result = await deleteHistorySession(
			makeRecord({
				id: "runtime",
				providerSessionId: "prov",
				status: "running",
			}),
			"/vault",
		);

		expect(agentApi.cancelAgentRun).toHaveBeenCalledWith("runtime");
		expect(agentApi.deleteSession).toHaveBeenCalledWith({
			agentId: "agent-1",
			sessionId: "prov",
			vaultPath: "/vault",
		});
		expect(result.deletedOnAgent).toBe(false);
		expect(agentSessionStore.getState().sessions).toEqual([]);
		expect(agentSessionStore.getState().activeTabId).toBe("draft");
		expect(isDismissedAcpSession("agent-1", "prov")).toBe(true);
		expect(isDismissedAcpSession("agent-1", "runtime")).toBe(true);
	});
});

describe("saved turn markups on session reload", () => {
	afterEach(() => {
		const key = sessionMetaKey("agent-1", "prov-reload");
		sessionMetaStore.getState().removeSessionMeta(key);
	});

	it("restores @mention chips after envelope stripping and skipped environment turns", () => {
		const markup = `简单介绍  ${encodeMentionToken("papers/xx")} 这个 paper.`;
		const saved = extractSessionTurnMarkups([
			{
				id: "u1",
				kind: "user",
				text: "简单介绍 这个 paper.",
				markup,
			},
		]);
		expect(saved).toHaveLength(1);
		expect(saved[0]).toEqual({
			userIndex: 0,
			plain: "简单介绍 [Source 1] 这个 paper.",
			markup,
		});

		const reloaded = sanitizeChatLines(
			[
				{
					id: "env",
					kind: "user",
					text: "<environment_context>\n  <cwd>/vault</cwd>\n</environment_context>",
				},
				{
					id: "r1",
					kind: "user",
					text: [
						"You are an assistant working inside a Agentero research Vault.",
						"",
						"User request:",
						"简单介绍 [Source 1] 这个 paper.",
					].join("\n"),
				},
			],
			saved,
		);

		expect(reloaded).toHaveLength(1);
		expect(reloaded[0]).toMatchObject({
			id: "r1",
			kind: "user",
			text: "简单介绍 [Source 1] 这个 paper.",
			markup,
		});

		// Legacy pre-fix transcripts (without [Source 1]) still restore saved chips.
		const reloadedLegacy = sanitizeChatLines(
			[
				{
					id: "r-legacy",
					kind: "user",
					text: "You are an assistant working inside a Agentero research Vault.\n\nUser request:\n简单介绍 这个 paper.",
				},
			],
			saved,
		);
		expect(reloadedLegacy).toHaveLength(1);
		expect(reloadedLegacy[0]).toMatchObject({
			id: "r-legacy",
			kind: "user",
			markup,
		});
	});

	it("restores chip-only turns when User request body is empty, but ignores machine turns", () => {
		const markup = encodeMentionToken("papers/xx");
		const saved = extractSessionTurnMarkups([
			{
				id: "u-chip-only",
				kind: "user",
				text: "",
				markup,
			},
		]);
		expect(saved).toEqual([{ userIndex: 0, plain: "[Source 1]", markup }]);

		const reloaded = sanitizeChatLines(
			[
				{
					id: "env",
					kind: "user",
					text: "<environment_context>ok</environment_context>",
				},
				{
					id: "r1",
					kind: "user",
					text: "You are helping with a research vault.\n\nUser request:\n[Source 1]",
				},
			],
			saved,
		);

		expect(reloaded).toHaveLength(1);
		expect(reloaded[0]).toMatchObject({
			id: "r1",
			kind: "user",
			text: "[Source 1]",
			markup,
		});
	});

	it("restores @mention + $skill turns even when reloaded text carries skill activation prefix", () => {
		const markup = `请总结 ${encodeMentionToken("papers/xx")} ${encodeSkillToken("paper-reader")}`;
		const saved = extractSessionTurnMarkups([
			{
				id: "u1",
				kind: "user",
				text: "请总结",
				markup,
			},
		]);

		const reloaded = sanitizeChatLines(
			[
				{
					id: "r1",
					kind: "user",
					text: [
						"You are an assistant working inside a Agentero research Vault.",
						"",
						"User request:",
						"$paper-reader\n\n请总结 [Source 1] [Skill: paper-reader]",
					].join("\n"),
				},
			],
			saved,
		);

		expect(reloaded).toHaveLength(1);
		expect(reloaded[0]?.kind === "user" && reloaded[0].markup).toBe(markup);
	});

	it("persists turnMarkups and remaps @mention tokens when a paper is renamed", () => {
		const key = sessionMetaKey("agent-1", "prov-reload");
		const markup = `Compare ${encodeMentionToken("papers/old-paper")}`;
		sessionMetaStore.getState().addSessionPaper(key, {
			id: "p1",
			path: "papers/old-paper",
			vaultPath: "/vault",
		});
		sessionMetaStore
			.getState()
			.setSessionTurnMarkups(key, [{ userIndex: 0, plain: "Compare", markup }]);

		sessionMetaStore.getState().remapSessionPapers({
			vaultPath: "/vault",
			oldPaperId: "p1",
			newPaperId: "p1",
			oldPath: "papers/old-paper",
			newPath: "papers/new-paper",
			merged: false,
		});

		const updated = sessionMetaStore.getState().entries[key]?.turnMarkups;
		expect(updated?.[0]?.markup).toBe(
			`Compare ${encodeMentionToken("papers/new-paper")}`,
		);
	});
});
