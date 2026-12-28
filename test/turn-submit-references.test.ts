import type { TFunction } from "i18next";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	encodeCommandToken,
	encodeMentionToken,
	encodeSelectionToken,
	encodeSkillToken,
	encodeVisualToken,
} from "@/lib/agent/composer-inline-tokens";
import {
	extractLeadingSlashCommand,
	formatSwarmInput,
	matchAcpCommandDraft,
} from "@/lib/agent/prompt-references";
import type { SelectionContext } from "@/lib/agent/selection-store";
import { mapAcpCommands } from "@/lib/agent/slash-commands";

const runOnceMock = vi.fn();

vi.mock("@/lib/agent", () => ({
	cancelAgentRun: vi.fn(),
	ensureCatalogAgent: vi.fn(),
	loadModelPref: vi.fn(() => null),
	loadReasoningEffortPref: vi.fn(() => null),
	markModelPicked: vi.fn(),
	runOnce: (...args: unknown[]) => runOnceMock(...args),
	steerAgentRun: vi.fn(),
	takeModelPickForce: vi.fn(() => false),
}));

vi.mock("@/lib/platform/tauri", () => ({
	isTauri: () => true,
}));

vi.mock("@/lib/agent/plaza-scratch", () => ({
	preparePlazaScratch: vi.fn(async () => new Map()),
}));

vi.mock("@/lib/pdf/agent-trace", () => ({
	bindVisualTracesForTurn: vi.fn(async () => undefined),
	isVisualTraceHistoryId: () => false,
	visualTraceHistoryId: (id: string) => `vt:${id}`,
}));

vi.mock("@/lib/pdf/ask", () => ({
	bindAskThreadsForTurn: vi.fn(async () => undefined),
}));

import {
	applyQueuedPromptEdit,
	buildQueuedPromptItem,
	type ExecuteSendTurnContext,
	executeSendTurn,
	prepareEditedResendPayload,
	type QueuedPrompt,
	resolveWorkflowTarget,
} from "@/lib/workspace/agent/turn-submit";

const t = ((key: string) => key) as unknown as TFunction<"agent", undefined>;

function makeSendContext(overrides?: {
	selectedVaultPath?: string | null;
	includeSelectedFile?: boolean;
	mentionedPaths?: string[];
	selectedSkillIds?: string[];
	acpCommands?: ReturnType<typeof mapAcpCommands>;
}): ExecuteSendTurnContext {
	const selectedVaultPath = overrides?.selectedVaultPath ?? "notes/example.md";
	const includeSelectedFile = overrides?.includeSelectedFile ?? true;
	const mentionedPaths = overrides?.mentionedPaths ?? [];
	const selectedSkillIds = overrides?.selectedSkillIds ?? [];
	const contextPaths = [
		...(includeSelectedFile && selectedVaultPath ? [selectedVaultPath] : []),
		...mentionedPaths,
	];
	return {
		refs: {
			activeConversationRef: { current: null },
			activeTabRef: { current: "draft" },
			knownSessionIdsRef: { current: new Set() },
			pendingPaperRefBySessionRef: { current: new Map() },
			pendingSessionEventsRef: { current: new Map() },
			pendingSubmissionSessionIdRef: { current: null },
			pendingTerminalEventsRef: { current: new Map() },
			selectedAgentIdRef: { current: "codex" },
			sessionContextGenRef: { current: 1 },
			sessionHistoryRef: { current: [] },
			submissionGenRef: { current: 0 },
			submittingRef: { current: false },
			switchingRef: { current: false },
			vaultPathRef: { current: "/vault" },
		},
		t,
		i18nLanguage: "zh-CN",
		vaultPath: "/vault",
		lines: [],
		activeTabIsRunning: false,
		selectedVaultPath,
		selectedPaperMeta: null,
		contextPaths,
		turnConfig: {
			selected: {
				id: "codex",
				name: "Codex",
				template: "codex-acp",
				command: "codex",
				args: [],
				env: {},
				available: true,
			},
			registry: null,
			refresh: async () => undefined,
			modelId: null,
			reasoningEffort: null,
			fastAvailable: false,
			fastEnabled: false,
			acpCommandsByAgent: {
				codex: overrides?.acpCommands ?? [],
			},
		},
		runtime: {
			applyStreamEvent: vi.fn(),
			applyToolEvent: vi.fn(),
			applyPlanEvent: vi.fn(),
			completeSession: vi.fn(),
			failSession: vi.fn(),
			flushStreamBuffer: vi.fn(),
		},
		composerIdentity: () => ({ scopeKey: "scope", sessionId: "draft" }),
		snapshotComposerState: () => ({
			text: "",
			mentionedPaths,
			selectedSkillIds,
			includeSelectedFile,
		}),
		completeComposerSubmission: vi.fn(),
		setLines: vi.fn(),
		setSessionHistory: vi.fn(),
		setActiveTabId: vi.fn(),
		setSubmittingFlag: vi.fn(),
		setSelectedAgentId: vi.fn(),
	};
}

describe("executeSendTurn inline reference preservation", () => {
	beforeEach(() => {
		runOnceMock.mockReset();
		runOnceMock.mockResolvedValue({
			sessionId: "sess-1",
			messageId: "msg-1",
			agentId: "codex",
		});
	});

	it("preserves explicit @paper reference without letting passive open file hijack target", async () => {
		const ctx = makeSendContext({
			selectedVaultPath: "notes/example.md",
			includeSelectedFile: true,
			mentionedPaths: ["papers/2607.13705"],
		});
		const draft = `阅读 ${encodeMentionToken("papers/2607.13705")}，一句话总结核心方法。`;
		const ok = await executeSendTurn(ctx, draft);
		expect(ok).toBe(true);
		expect(runOnceMock).toHaveBeenCalledTimes(1);
		const req = runOnceMock.mock.calls[0]?.[0];
		expect(req.prompt).toBe("阅读 [Source 1]，一句话总结核心方法。");
		expect(req.target).toBeUndefined();
		expect(req.context?.anchors).toEqual([
			{ kind: "mention", filePath: "papers/2607.13705", source: 1 },
			{ kind: "mention", filePath: "notes/example.md", passive: true },
		]);
	});

	it("produces distinct requests when two inline references are swapped", async () => {
		const paper = encodeMentionToken("papers/paperA");
		const note = encodeMentionToken("notes/noteB.md");

		const ctx1 = makeSendContext({
			selectedVaultPath: "notes/noteB.md",
			includeSelectedFile: true,
			mentionedPaths: ["papers/paperA", "notes/noteB.md"],
		});
		await executeSendTurn(ctx1, `把 ${paper} 的结论写到 ${note}`);

		const ctx2 = makeSendContext({
			selectedVaultPath: "notes/noteB.md",
			includeSelectedFile: true,
			mentionedPaths: ["notes/noteB.md", "papers/paperA"],
		});
		await executeSendTurn(ctx2, `把 ${note} 的结论写到 ${paper}`);

		const req1 = runOnceMock.mock.calls[0]?.[0];
		const req2 = runOnceMock.mock.calls[1]?.[0];
		expect(req1.prompt).toBe("把 [Source 1] 的结论写到 [Source 2]");
		expect(req2.prompt).toBe("把 [Source 1] 的结论写到 [Source 2]");
		expect(req1.context?.anchors).toEqual([
			{ kind: "mention", filePath: "papers/paperA", source: 1 },
			{ kind: "mention", filePath: "notes/noteB.md", source: 2 },
		]);
		expect(req2.context?.anchors).toEqual([
			{ kind: "mention", filePath: "notes/noteB.md", source: 1 },
			{ kind: "mention", filePath: "papers/paperA", source: 2 },
		]);
		expect(req1).not.toEqual(req2);
	});

	it("keeps repeated mentions at every position while attaching each source once", async () => {
		const paper = encodeMentionToken("papers/paperA");
		const ctx = makeSendContext({
			selectedVaultPath: null,
			includeSelectedFile: false,
			mentionedPaths: ["papers/paperA"],
		});
		await executeSendTurn(ctx, `先读 ${paper}，再核对 ${paper} 的实验`);
		const req = runOnceMock.mock.calls[0]?.[0];
		expect(req.prompt).toBe("先读 [Source 1]，再核对 [Source 1] 的实验");
		expect(req.context?.anchors).toEqual([
			{ kind: "mention", filePath: "papers/paperA", source: 1 },
		]);
	});

	it("keeps local skill inline as [Skill: name] while passing skillIds to Host", async () => {
		const ctx = makeSendContext({
			selectedVaultPath: null,
			includeSelectedFile: false,
			mentionedPaths: ["papers/paperA"],
			selectedSkillIds: ["paper-reader"],
		});
		await executeSendTurn(
			ctx,
			`使用 ${encodeSkillToken("paper-reader")} 阅读 ${encodeMentionToken("papers/paperA")}`,
		);
		const req = runOnceMock.mock.calls[0]?.[0];
		expect(req.prompt).toBe("使用 [Skill: paper-reader] 阅读 [Source 1]");
		expect(req.skillIds).toEqual(["paper-reader"]);
		expect(req.context?.anchors).toEqual([
			{ kind: "mention", filePath: "papers/paperA", source: 1 },
		]);
	});

	it("preserves explicit arguments on ACP native commands without leaking passive open file", async () => {
		const commands = mapAcpCommands([
			{ name: "/review", description: "Review file", input: { hint: "path" } },
			{ name: "/compact", description: "Compact context", input: null },
		]);
		const ctx = makeSendContext({
			selectedVaultPath: "notes/open.md",
			includeSelectedFile: true,
			mentionedPaths: ["src/main.ts"],
			acpCommands: commands,
		});
		await executeSendTurn(
			ctx,
			`${encodeCommandToken("/review")} ${encodeMentionToken("src/main.ts")}`,
		);
		const reviewReq = runOnceMock.mock.calls[0]?.[0];
		expect(reviewReq.isAcpCommand).toBe(true);
		expect(reviewReq.prompt).toBe("/review [Source 1]");
		expect(reviewReq.context?.anchors).toEqual([
			{ kind: "mention", filePath: "src/main.ts", source: 1 },
		]);

		const bareCtx = makeSendContext({
			selectedVaultPath: "notes/open.md",
			includeSelectedFile: true,
			acpCommands: commands,
		});
		await executeSendTurn(bareCtx, "/compact");
		const compactReq = runOnceMock.mock.calls[1]?.[0];
		expect(compactReq.isAcpCommand).toBe(true);
		expect(compactReq.prompt).toBe("/compact");
		expect(compactReq.context).toBeUndefined();
	});

	it("sends non-empty prompt for chip-only turn and rejects empty turn with only passive file", async () => {
		const chipCtx = makeSendContext({
			selectedVaultPath: "notes/open.md",
			includeSelectedFile: true,
			mentionedPaths: ["papers/paperA"],
		});
		const chipOk = await executeSendTurn(
			chipCtx,
			encodeMentionToken("papers/paperA"),
		);
		expect(chipOk).toBe(true);
		expect(runOnceMock.mock.calls[0]?.[0].prompt).toBe("[Source 1]");

		const emptyCtx = makeSendContext({
			selectedVaultPath: "notes/open.md",
			includeSelectedFile: true,
			mentionedPaths: [],
		});
		const emptyOk = await executeSendTurn(emptyCtx, "   ");
		expect(emptyOk).toBe(false);
		expect(runOnceMock).toHaveBeenCalledTimes(1);
	});

	it("freezes passiveFilePath on queued prompts separately from explicit mentions", () => {
		const queued = buildQueuedPromptItem({
			textRaw: `阅读 ${encodeMentionToken("papers/paperA")}`,
			identity: { scopeKey: "scope", sessionId: "s1" },
			snap: {
				text: "",
				mentionedPaths: ["papers/paperA"],
				selectedSkillIds: [],
				includeSelectedFile: true,
			},
			selectedVaultPath: "notes/open.md",
			switching: false,
		});
		expect(queued).not.toBeNull();
		expect(queued?.contextPaths).toEqual(["papers/paperA", "notes/open.md"]);
		expect(queued?.passiveFilePath).toBe("notes/open.md");

		const emptyQueued = buildQueuedPromptItem({
			textRaw: "   ",
			identity: { scopeKey: "scope", sessionId: "s1" },
			snap: {
				text: "",
				mentionedPaths: [],
				selectedSkillIds: [],
				includeSelectedFile: true,
			},
			selectedVaultPath: "notes/open.md",
			switching: false,
		});
		expect(emptyQueued).toBeNull();
	});

	it("sets workflow target only when an explicit workflow is requested", () => {
		expect(
			resolveWorkflowTarget(["notes/open.md"], undefined, "notes/open.md"),
		).toBeUndefined();
		expect(
			resolveWorkflowTarget(
				["papers/paperA", "notes/open.md"],
				"summary",
				"notes/open.md",
				["papers/paperA"],
			),
		).toBe("papers/paperA");
		expect(
			resolveWorkflowTarget(["notes/open.md"], "summary", "notes/open.md", []),
		).toBe("notes/open.md");
	});
});

describe("prompt-references command and swarm helpers", () => {
	it("matches ACP commands while keeping trailing inline mention tokens raw", () => {
		const commands = mapAcpCommands([
			{ name: "/review", description: "Review", input: { hint: "file" } },
			{ name: "$deep-research", description: "Deep research", input: null },
		]);
		const m1 = matchAcpCommandDraft(
			commands,
			`/review ${encodeMentionToken("src/a.ts")}`,
		);
		expect(m1?.command.name).toBe("review");
		expect(m1?.rawText).toBe(`/review ${encodeMentionToken("src/a.ts")}`);

		const m2 = matchAcpCommandDraft(
			commands,
			`${encodeCommandToken("/deep-research")} ${encodeMentionToken("papers/a")}`,
		);
		expect(m2?.rawText).toBe(
			`$deep-research ${encodeMentionToken("papers/a")}`,
		);
		expect(matchAcpCommandDraft(commands, "/review{foo}")).toBeNull();
	});

	it("prunes deleted inline mentions, skills, selections, and visuals on queued edit", () => {
		const selA: SelectionContext = {
			id: "sel-a",
			text: "quote A",
			sourcePath: "papers/a/paper.pdf",
			origin: "pdf",
			page: 1,
			pinned: true,
		};
		const looseSel: SelectionContext = {
			id: "sel-loose",
			text: "loose quote",
			sourcePath: "papers/b/paper.pdf",
			origin: "pdf",
			page: 2,
			pinned: true,
		};
		const item: QueuedPrompt = {
			id: "q1",
			text: `读 ${encodeMentionToken("papers/a")} ${encodeSkillToken("paper-reader")} ${encodeSelectionToken(selA)} ${encodeVisualToken("vis-1")}`,
			contextPaths: ["papers/a", "notes/open.md"],
			passiveFilePath: "notes/open.md",
			skillIds: ["paper-reader"],
			selections: [selA, looseSel],
			visualDrafts: [
				{
					id: "vis-1",
					page: 1,
					paperPath: "papers/a",
					rects: [],
					comment: "crop",
					image: { data: "img", mimeType: "image/png" },
				},
			],
		};

		const edited = applyQueuedPromptEdit(
			item,
			`只读 ${encodeMentionToken("notes/b.md")}`,
		);
		expect(edited.contextPaths).toEqual(["notes/b.md", "notes/open.md"]);
		expect(edited.passiveFilePath).toBe("notes/open.md");
		expect(edited.skillIds).toEqual([]);
		expect(edited.selections).toEqual([looseSel]);
		expect(edited.visualDrafts).toEqual([]);
	});

	it("isolates edited resends from live composer drafts and drops deleted inline chips", async () => {
		const selA: SelectionContext = {
			id: "sel-a",
			text: "quote A",
			sourcePath: "papers/a/paper.pdf",
			origin: "pdf",
			page: 1,
			pinned: true,
		};
		const origMarkup = `看 ${encodeMentionToken("papers/a")} ${encodeSelectionToken(selA)} ${encodeVisualToken("vis-1")}`;
		const prepared = prepareEditedResendPayload({
			original: {
				id: "u1",
				kind: "user",
				text: "看",
				markup: origMarkup,
				selections: [selA],
				visualAnnotations: [
					{
						id: "vis-1",
						page: 1,
						paperPath: "papers/a",
						comment: "crop",
						image: { data: "img", mimeType: "image/png" },
					},
				],
			},
			editingText: `改看 ${encodeMentionToken("papers/a")}`,
			editingStartedWithMarkup: true,
		});
		expect(prepared.contextPaths).toEqual(["papers/a"]);
		expect(prepared.skillIds).toEqual([]);
		expect(prepared.selections).toEqual([]);
		expect(prepared.visualDrafts).toEqual([]);
		expect(prepared.images).toBeUndefined();

		// Passing prepared options into executeSendTurn must NOT inherit unrelated live composer chips.
		runOnceMock.mockReset();
		runOnceMock.mockResolvedValue({
			sessionId: "sess-edit",
			messageId: "msg-edit",
			agentId: "codex",
		});
		const ctxWithLiveDraft = makeSendContext({
			selectedVaultPath: "notes/unrelated-open.md",
			includeSelectedFile: true,
			mentionedPaths: ["notes/unrelated-draft.md"],
			selectedSkillIds: ["unrelated-skill"],
		});
		await executeSendTurn(ctxWithLiveDraft, prepared.payload, {
			contextPaths: prepared.contextPaths,
			passiveFilePath: null,
			skillIds: prepared.skillIds,
			selections: prepared.selections,
			visualDrafts: prepared.visualDrafts,
			...(prepared.images ? { images: prepared.images } : {}),
		});
		const req = runOnceMock.mock.calls[0]?.[0];
		expect(req.prompt).toBe("改看 [Source 1]");
		expect(req.skillIds).toEqual([]);
		expect(req.context?.anchors).toEqual([
			{ kind: "mention", filePath: "papers/a", source: 1 },
		]);
	});

	it("extracts leading /fork and /swarm commands while preserving inline chips", () => {
		const fork = extractLeadingSlashCommand(
			`/fork ${encodeMentionToken("papers/a")} 换个角度`,
			"fork",
		);
		expect(fork).toEqual({
			matched: true,
			restRaw: `${encodeMentionToken("papers/a")} 换个角度`,
		});

		const swarm = extractLeadingSlashCommand(
			`${encodeCommandToken("/swarm")} 对比 ${encodeMentionToken("papers/a")} 和 ${encodeMentionToken("notes/b.md")}`,
			"swarm",
		);
		expect(swarm).toEqual({
			matched: true,
			restRaw: `对比 ${encodeMentionToken("papers/a")} 和 ${encodeMentionToken("notes/b.md")}`,
		});

		expect(extractLeadingSlashCommand("/forked text", "fork")).toEqual({
			matched: false,
		});
	});

	it("formats swarm goals and follow-ups with explicit inline vault paths and skill markers", () => {
		const formatted = formatSwarmInput(
			`使用 ${encodeSkillToken("paper-reader")} 对比 ${encodeMentionToken("papers/a")} 和 ${encodeMentionToken("notes/b.md")}`,
			t,
		);
		expect(formatted).toBe(
			"使用 [Skill: paper-reader] 对比 `papers/a` 和 `notes/b.md`",
		);
	});
});
