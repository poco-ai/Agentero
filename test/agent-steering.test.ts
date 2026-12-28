// @vitest-environment happy-dom

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueuedPrompt } from "@/components/agent/types";
import {
	encodeCommandToken,
	encodeMentionToken,
	encodeSelectionToken,
	encodeSkillToken,
	encodeVisualToken,
} from "@/lib/agent/composer-inline-tokens";
import {
	appendInjectedSteer,
	canSteerComposerText,
	canSteerRun,
	findLastStreamingAgentIndex,
	isQueuedPromptSteerable,
} from "@/lib/agent/steering";

const steerAgentRunMock = vi.fn();
const notifyErrorMock = vi.fn();
const notifyWarningMock = vi.fn();

vi.mock("@/lib/agent", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/agent")>();
	const noopListen = () => Promise.resolve(() => {});
	return {
		...actual,
		steerAgentRun: (...args: unknown[]) => steerAgentRunMock(...args),
		listenAgentStream: noopListen,
		listenAgentTool: noopListen,
		listenAgentPlan: noopListen,
		listenAgentUsage: noopListen,
		listenAgentCommands: noopListen,
		listenAgentSessionInfo: noopListen,
		listenAgentModels: noopListen,
		listenAgentEffort: noopListen,
		listenAgentFastMode: noopListen,
		listenAgentCompleted: noopListen,
		listenAgentFailed: noopListen,
		listenAgentStatus: noopListen,
	};
});

vi.mock("@/lib/platform/notify", () => ({
	notifyError: (...args: unknown[]) => notifyErrorMock(...args),
	notifyWarning: (...args: unknown[]) => notifyWarningMock(...args),
}));

vi.mock("@/lib/platform/tauri", () => ({
	isTauri: () => true,
}));

vi.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string) => key,
		i18n: { language: "en" },
	}),
	initReactI18next: { type: "3rdParty", init: () => {} },
}));

import { ComposerSteerControl } from "@/components/agent/composer/composer-attachments";
import { ComposerQueue } from "@/components/agent/composer/composer-queue";
import { PromptInput } from "@/components/agent/composer/prompt-input";
import {
	type AgentSend,
	useAgentSend,
} from "@/components/agent/hooks/use-agent-send";
import {
	type AgentSessionRuntime,
	useAgentSessionRuntime,
} from "@/components/agent/hooks/use-agent-session-runtime";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AgentSessionScopeContext } from "@/hooks/use-agent-scope";
import { createAgentSessionStore } from "@/lib/agent/agent-session-store";

function queuedPrompt(overrides: Partial<QueuedPrompt> = {}): QueuedPrompt {
	return {
		id: "q-1",
		text: "Focus on section 3",
		contextPaths: [],
		skillIds: [],
		selections: [],
		visualDrafts: [],
		...overrides,
	};
}

describe("ACP steering helpers", () => {
	it("requires running turn, steering capability, and live ready gate", () => {
		expect(canSteerRun(true, { supportsSteering: true }, true)).toBe(true);
		expect(canSteerRun(false, { supportsSteering: true }, true)).toBe(false);
		expect(canSteerRun(true, { supportsSteering: false }, true)).toBe(false);
		expect(canSteerRun(true, undefined, true)).toBe(false);
		expect(canSteerRun(true, { supportsSteering: true }, false)).toBe(false);
	});

	it("allows plain text and rejects unsupported composer context or commands", () => {
		const base = {
			hasMentionedPaths: false,
			hasSelectedSkills: false,
			hasVisualDrafts: false,
			hasAttachments: false,
			isAcpCommand: false,
		};

		expect(canSteerComposerText("Check the second proof", base)).toBe(true);
		expect(canSteerComposerText("   ", base)).toBe(false);
		expect(canSteerComposerText("/fork", base)).toBe(false);
		expect(canSteerComposerText("/fork follow up", base)).toBe(false);
		expect(canSteerComposerText("/swarm", base)).toBe(false);
		expect(canSteerComposerText("/swarm split this task", base)).toBe(false);
		expect(canSteerComposerText(encodeCommandToken("/swarm"), base)).toBe(
			false,
		);
		expect(
			canSteerComposerText("/summarize", { ...base, isAcpCommand: true }),
		).toBe(false);
		expect(
			canSteerComposerText("hello", { ...base, hasMentionedPaths: true }),
		).toBe(false);
		expect(
			canSteerComposerText("hello", { ...base, hasSelectedSkills: true }),
		).toBe(false);
		expect(
			canSteerComposerText("hello", { ...base, hasVisualDrafts: true }),
		).toBe(false);
		expect(
			canSteerComposerText("hello", { ...base, hasAttachments: true }),
		).toBe(false);
		expect(
			canSteerComposerText(`see ${encodeMentionToken("notes/a.md")}`, base),
		).toBe(false);
		expect(
			canSteerComposerText(`run ${encodeSkillToken("paper-reader")}`, base),
		).toBe(false);
		expect(
			canSteerComposerText(
				`check ${encodeSelectionToken({
					id: "sel-1",
					origin: "pdf",
					sourcePath: "papers/a/paper.pdf",
					sourceTitle: "Paper",
					text: "quote",
				})}`,
				base,
			),
		).toBe(false);
	});

	it("allows queued prompts carrying only passive open-file context", () => {
		const passive = "papers/a/paper.pdf";
		expect(
			isQueuedPromptSteerable(queuedPrompt({ contextPaths: [passive] }), {
				passiveFilePath: passive,
			}),
		).toBe(true);
		expect(
			isQueuedPromptSteerable(
				queuedPrompt({ contextPaths: [passive, "notes/b.md"] }),
				{ passiveFilePath: passive },
			),
		).toBe(false);
		expect(
			isQueuedPromptSteerable(
				queuedPrompt({
					text: `check ${encodeVisualToken("vis-1")}`,
					visualDrafts: [{} as QueuedPrompt["visualDrafts"][number]],
				}),
			),
		).toBe(false);
		expect(
			isQueuedPromptSteerable(
				queuedPrompt({ text: encodeCommandToken("review") }),
				{
					slashCommands: [
						{
							name: "review",
							description: "Review",
							trigger: "/review",
							insert: "/review",
						},
					],
				},
			),
		).toBe(false);
	});

	it("inserts an injected user line before an empty streaming assistant line", () => {
		const initial = [
			{ id: "u-1", kind: "user" as const, text: "First prompt" },
			{ id: "a-1", kind: "agent" as const, parts: [], streaming: true },
		];
		const updated = appendInjectedSteer(initial, {
			id: "u-2",
			kind: "user",
			text: "Adjust direction",
		});
		expect(updated).toHaveLength(3);
		expect(updated.filter((line) => line.kind === "agent")).toHaveLength(1);
		expect(updated[1]).toEqual({
			id: "u-2",
			kind: "user",
			text: "Adjust direction",
		});
		expect(updated[2]).toEqual({
			id: "a-1",
			kind: "agent",
			parts: [],
			streaming: true,
		});
		expect(findLastStreamingAgentIndex(updated)).toBe(2);
	});

	it("freezes a non-empty streaming assistant line and opens a steered continuation beneath the injected user line", () => {
		const initial = [
			{ id: "u-1", kind: "user" as const, text: "First prompt" },
			{
				id: "a-1",
				kind: "agent" as const,
				parts: [{ type: "text" as const, id: "p-1", text: "Pre-steer" }],
				streaming: true,
			},
		];
		const updated = appendInjectedSteer(initial, {
			id: "u-2",
			kind: "user",
			text: "Pivot now",
		});
		expect(updated).toHaveLength(4);
		expect(updated[1]).toMatchObject({
			id: "a-1",
			kind: "agent",
			streaming: false,
		});
		expect(updated[2]).toEqual({
			id: "u-2",
			kind: "user",
			text: "Pivot now",
		});
		expect(updated[3]).toMatchObject({
			kind: "agent",
			parts: [],
			streaming: true,
			steeredContinuation: true,
		});
		expect(updated[3]?.id).toMatch(/^agent-/);
		expect(findLastStreamingAgentIndex(updated)).toBe(3);
	});
});

describe("ACP steering UI and send flow", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		steerAgentRunMock.mockReset();
		notifyErrorMock.mockReset();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(async () => {
		await act(async () => {
			root.unmount();
		});
		container.remove();
	});

	it("hides steer button when capability is absent and shows it when supported", async () => {
		const renderControl = async (canSteerRunProp: boolean) => {
			await act(async () => {
				root.render(
					createElement(
						TooltipProvider,
						null,
						createElement(
							PromptInput,
							{ onSubmit: vi.fn() },
							createElement(ComposerSteerControl, {
								canSteerRun: canSteerRunProp,
								composerText: "Narrow scope",
								hasMentionedPaths: false,
								hasSelectedSkills: false,
								hasVisualDrafts: false,
								isAcpCommand: false,
								steering: false,
								onSteer: vi.fn(),
							}),
						),
					),
				);
			});
		};

		await renderControl(false);
		expect(
			container.querySelector('button[aria-label="composer.steerNow"]'),
		).toBeNull();

		await renderControl(true);
		expect(
			container.querySelector('button[aria-label="composer.steerNow"]'),
		).not.toBeNull();
	});

	it("handles injected, promptRequired fallback, and failed draft preservation in useAgentSend", async () => {
		const store = createAgentSessionStore();
		store.setState({
			sessions: [
				{
					id: "run-1",
					agentId: "codex",
					source: "local",
					title: "Session",
					agentName: "Codex",
					startedAt: "",
					lines: [
						{ id: "u-1", kind: "user", text: "Start" },
						{ id: "a-1", kind: "agent", parts: [], streaming: true },
					],
					status: "running",
				},
			],
			activeTabId: "run-1",
		});

		let composerText = "Steer now";
		const setComposerText = vi.fn(
			(updater: string | ((prev: string) => string)) => {
				composerText =
					typeof updater === "function" ? updater(composerText) : updater;
			},
		);

		let latestApi: AgentSend | null = null;
		function Harness() {
			const api = useAgentSend({
				refs: {
					activeConversationRef: { current: null },
					activeTabRef: { current: "run-1" },
					knownSessionIdsRef: { current: new Set(["run-1"]) },
					pendingPaperRefBySessionRef: { current: new Map() },
					pendingSessionEventsRef: { current: new Map() },
					pendingSubmissionSessionIdRef: { current: null },
					pendingTerminalEventsRef: { current: new Map() },
					promptHistoryAppliedRef: { current: null },
					promptHistoryDraftRef: { current: "" },
					promptHistoryIndexRef: { current: null },
					selectedAgentIdRef: { current: "codex" },
					sessionContextGenRef: { current: 0 },
					sessionHistoryRef: { current: store.getState().sessions },
					submissionGenRef: { current: 0 },
					submittingRef: { current: false },
					switchingRef: { current: false },
					vaultPathRef: { current: "/vault" },
				},
				t: ((key: string) => key) as never,
				i18nLanguage: "en",
				vaultPath: "/vault",
				lines: store.getState().sessions[0]?.lines ?? [],
				submitting: false,
				switching: false,
				steeringReady: new Set(["run-1"]),
				setSubmittingFlag: vi.fn(),
				setHistoryOpen: vi.fn(),
				setSelectedAgentId: vi.fn(),
				selectedVaultPath: null,
				selectedPaperMeta: null,
				contextPaths: [],
				composer: {
					composerIdentity: () => ({ scopeKey: "k", sessionId: "run-1" }),
					snapshot: () => ({
						text: composerText,
						mentionedPaths: [],
						selectedSkillIds: [],
						includeSelectedFile: false,
					}),
					completeSubmission: vi.fn(),
					setText: setComposerText as never,
					setMentionedPaths: vi.fn(),
					setSelectedSkillIds: vi.fn(),
					activateSession: vi.fn(),
				},
				turnConfig: {
					selected: {
						key: "codex",
						id: "codex",
						name: "Codex",
						template: "codex-acp",
						isDefault: true,
						installed: true,
						available: true,
					},
					registry: {
						enabled: true,
						defaultId: "codex",
						agents: [
							{
								id: "codex",
								name: "Codex",
								template: "codex-acp",
								command: "codex-acp",
								args: [],
								env: {},
								available: true,
								supportsSteering: true,
							},
						],
					},
					refresh: vi.fn(),
					modelId: null,
					reasoningEffort: null,
					fastAvailable: false,
					fastEnabled: false,
					acpCommandsByAgent: {},
				},
				runtime: {
					toolAskUserRequest: null,
					setToolAskUserRequest: vi.fn(),
					applyStreamEvent: vi.fn(),
					applyToolEvent: vi.fn(),
					applyPlanEvent: vi.fn(),
					completeSession: vi.fn(),
					failSession: vi.fn(),
					flushStreamBuffer: vi.fn(),
					isChatOwnedSession: () => true,
					phaseBySession: {},
					steeringReady: new Set(["run-1"]),
				},
			});
			latestApi = api;
			return createElement(ComposerQueue, {
				messageQueue: api.messageQueue,
				onRemoveQueuedMessage: api.removeQueuedMessage,
				onUpdateQueuedMessage: api.updateQueuedMessage,
				canSteer: api.canSteerCurrentRun,
				steering: api.steering,
				onSteerQueued: (id) => void api.steerQueued(id),
			});
		}

		await act(async () => {
			root.render(
				createElement(
					TooltipProvider,
					null,
					createElement(
						AgentSessionScopeContext.Provider,
						{ value: { store, scopeId: "zen:slot-1" } },
						createElement(Harness),
					),
				),
			);
		});

		expect(latestApi?.canSteerCurrentRun).toBe(true);

		// 1. injected -> inserts user line before empty assistant placeholder and clears draft.
		steerAgentRunMock.mockResolvedValueOnce("injected");
		let ok = false;
		await act(async () => {
			ok = (await latestApi?.steerComposer("Steer now")) ?? false;
		});
		expect(ok).toBe(true);
		expect(composerText).toBe("");
		const afterInjected = store.getState().sessions[0]?.lines ?? [];
		expect(afterInjected).toHaveLength(3);
		expect(afterInjected[1]).toMatchObject({ kind: "user", text: "Steer now" });
		expect(findLastStreamingAgentIndex(afterInjected)).toBe(2);

		// 2. promptRequired -> falls back to queue without error toast.
		composerText = "Wait until idle";
		steerAgentRunMock.mockResolvedValueOnce("promptRequired");
		await act(async () => {
			ok = (await latestApi?.steerComposer("Wait until idle")) ?? false;
		});
		expect(ok).toBe(true);
		expect(composerText).toBe("");
		expect(latestApi?.messageQueue).toHaveLength(1);
		expect(latestApi?.messageQueue[0]?.text).toBe("Wait until idle");
		expect(notifyErrorMock).not.toHaveBeenCalled();

		// Steer button rendered on the queued row; promptRequired keeps it queued.
		const queueSteerBtn = container.querySelector(
			'button[aria-label="composer.steerNow"]',
		);
		expect(queueSteerBtn).not.toBeNull();

		// 3. failed -> keeps draft and shows error.
		composerText = "Keep my draft";
		steerAgentRunMock.mockResolvedValueOnce("failed");
		await act(async () => {
			ok = (await latestApi?.steerComposer("Keep my draft")) ?? false;
		});
		expect(ok).toBe(false);
		expect(composerText).toBe("Keep my draft");
		expect(notifyErrorMock).toHaveBeenCalledTimes(1);

		// 4. Steer queued item -> rejected error keeps item in queue, injected removes it.
		steerAgentRunMock.mockRejectedValueOnce(new Error("transport closed"));
		const queuedId = latestApi?.messageQueue[0]?.id ?? "";
		await act(async () => {
			await latestApi?.steerQueued(queuedId);
		});
		expect(latestApi?.messageQueue).toHaveLength(1);
		expect(notifyErrorMock).toHaveBeenCalledWith("transport closed");

		steerAgentRunMock.mockResolvedValueOnce("injected");
		await act(async () => {
			await latestApi?.steerQueued(queuedId);
		});
		expect(latestApi?.messageQueue).toHaveLength(0);
		expect(store.getState().sessions[0]?.lines).toHaveLength(4);
	});

	it("renders clickable full-row queue header toggle, non-interactive rows, 3 row actions without dots, and inline editing", async () => {
		const initialQueue: QueuedPrompt[] = [
			queuedPrompt({ id: "q-1", text: "First queued" }),
			queuedPrompt({ id: "q-2", text: "Second queued" }),
		];
		let latestQueue = initialQueue;

		function QueueHarness() {
			const [queue, setQueue] = useState<QueuedPrompt[]>(initialQueue);
			latestQueue = queue;
			return createElement(ComposerQueue, {
				className: "rounded-2xl",
				messageQueue: queue,
				onRemoveQueuedMessage: (id) =>
					setQueue((prev) => prev.filter((item) => item.id !== id)),
				onUpdateQueuedMessage: (id, text) =>
					setQueue((prev) =>
						prev.map((item) => (item.id === id ? { ...item, text } : item)),
					),
				canSteer: true,
				steering: false,
				onSteerQueued: vi.fn(),
			});
		}

		await act(async () => {
			root.render(
				createElement(TooltipProvider, null, createElement(QueueHarness)),
			);
		});

		// Full header row toggles collapse/expand with subtle hover styling.
		const toggleBtn = container.querySelector<HTMLButtonElement>(
			'button[aria-label="composer.queueToggle"]',
		);
		expect(toggleBtn).not.toBeNull();
		expect(toggleBtn?.textContent).toContain("composer.queueLabel");
		expect(toggleBtn?.textContent).toContain("2");
		expect(toggleBtn?.className).toContain("hover:bg-muted/60");
		expect(container.querySelectorAll("li")).toHaveLength(2);

		await act(async () => {
			toggleBtn?.click();
		});
		expect(container.querySelectorAll("li")).toHaveLength(0);

		await act(async () => {
			toggleBtn?.click();
		});
		expect(container.querySelectorAll("li")).toHaveLength(2);

		// First row is not hover-highlighted, has no dot, and exposes Send now / Edit / Delete with Radix tooltips.
		const firstRow = container.querySelectorAll("li")[0];
		expect(firstRow?.className).not.toContain("hover:bg-");
		const steerBtn = firstRow?.querySelector<HTMLButtonElement>(
			'button[aria-label="composer.steerNow"]',
		);
		expect(steerBtn).not.toBeNull();
		expect(steerBtn?.dataset.slot).toBe("tooltip-trigger");
		expect(steerBtn?.getAttribute("title")).toBeNull();
		const editBtn = firstRow?.querySelector<HTMLButtonElement>(
			'button[aria-label="composer.queueEdit"]',
		);
		expect(editBtn).not.toBeNull();
		expect(editBtn?.dataset.slot).toBe("tooltip-trigger");
		expect(editBtn?.getAttribute("title")).toBeNull();
		const removeBtn = firstRow?.querySelector<HTMLButtonElement>(
			'button[aria-label="composer.queueRemove"]',
		);
		expect(removeBtn).not.toBeNull();
		expect(removeBtn?.dataset.slot).toBe("tooltip-trigger");
		expect(removeBtn?.getAttribute("title")).toBeNull();
		expect(firstRow?.querySelector("span.rounded-full")).toBeNull();

		// Clicking Edit opens an inline input; Enter saves in-place without reordering.
		await act(async () => {
			editBtn?.click();
		});
		const editInput = container.querySelector<HTMLInputElement>(
			'input[aria-label="composer.queueEdit"]',
		);
		expect(editInput).not.toBeNull();
		expect(editInput?.value).toBe("First queued");

		const setNativeValue = Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set;
		await act(async () => {
			setNativeValue?.call(editInput, "First edited");
			editInput?.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => {
			editInput?.dispatchEvent(
				new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
			);
		});
		expect(container.querySelector("input")).toBeNull();
		expect(latestQueue.map((item) => [item.id, item.text])).toEqual([
			["q-1", "First edited"],
			["q-2", "Second queued"],
		]);

		// Escape cancels editing without modifying the queued item.
		const secondRowEdit = container
			.querySelectorAll("li")[1]
			?.querySelector<HTMLButtonElement>(
				'button[aria-label="composer.queueEdit"]',
			);
		await act(async () => {
			secondRowEdit?.click();
		});
		const secondInput = container.querySelector<HTMLInputElement>(
			'input[aria-label="composer.queueEdit"]',
		);
		await act(async () => {
			setNativeValue?.call(secondInput, "Discarded edit");
			secondInput?.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => {
			secondInput?.dispatchEvent(
				new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
			);
		});
		expect(container.querySelector("input")).toBeNull();
		expect(latestQueue.map((item) => [item.id, item.text])).toEqual([
			["q-1", "First edited"],
			["q-2", "Second queued"],
		]);
	});

	it("threads skill/command metadata and mention clicks into queued previews and inline edit", async () => {
		const onOpenMention = vi.fn();
		const markup = `${encodeMentionToken("papers/demo/paper.pdf")} ${encodeSkillToken("paper-html-explainer")} ${encodeCommandToken("/review")} check`;
		const queue: QueuedPrompt[] = [
			queuedPrompt({ id: "q-chip", text: markup }),
		];

		await act(async () => {
			root.render(
				createElement(
					TooltipProvider,
					null,
					createElement(ComposerQueue, {
						messageQueue: queue,
						onRemoveQueuedMessage: vi.fn(),
						onUpdateQueuedMessage: vi.fn(),
						onOpenMention,
						labelForPath: (path) =>
							path === "papers/demo/paper.pdf" ? "Demo Paper" : path,
						skills: [
							{
								id: "paper-html-explainer",
								name: "HTML Explainer",
								description: "Generate an offline HTML walkthrough.",
								path: ".agents/skills/paper-html-explainer/SKILL.md",
								source: "vault",
							},
						],
						slashCommands: [
							{
								id: "acp:review",
								name: "review",
								prefix: "/",
								kind: "command",
								title: "review",
								description: "Review active changes",
							},
						],
					}),
				),
			);
		});

		// Queued preview suppresses duplicate native title attribute on the row wrapper.
		const previewRow = container.querySelector("li");
		expect(previewRow?.querySelector("[title]")).toBeNull();

		const chips = Array.from(
			container.querySelectorAll<HTMLElement>("[data-composer-chip]"),
		);
		expect(chips).toHaveLength(3);
		const [mentionChip, skillChip, commandChip] = chips;

		await act(async () => {
			mentionChip?.click();
		});
		expect(onOpenMention).toHaveBeenCalledWith("papers/demo/paper.pdf");

		await act(async () => {
			skillChip?.focus();
		});
		expect(
			document.body.querySelector('[data-slot="tooltip-content"]')?.textContent,
		).toContain("Generate an offline HTML walkthrough.");

		await act(async () => {
			commandChip?.focus();
		});
		expect(
			document.body.querySelector('[data-slot="tooltip-content"]')?.textContent,
		).toContain("Review active changes");

		// Entering inline edit preserves mention clicks and skill label resolution.
		const editBtn = previewRow?.querySelector<HTMLButtonElement>(
			'button[aria-label="composer.queueEdit"]',
		);
		await act(async () => {
			editBtn?.click();
		});
		const editMentionChip = container.querySelector<HTMLElement>(
			'[data-composer-chip="mention"]',
		);
		const editSkillChip = container.querySelector<HTMLElement>(
			'[data-composer-chip="skill"]',
		);
		expect(editSkillChip?.textContent).toContain("HTML Explainer");
		onOpenMention.mockClear();
		await act(async () => {
			editMentionChip?.click();
		});
		expect(onOpenMention).toHaveBeenCalledWith("papers/demo/paper.pdf");
	});
});

describe("ACP mid-turn steering runtime integration", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		steerAgentRunMock.mockReset();
		notifyErrorMock.mockReset();
		notifyWarningMock.mockReset();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(async () => {
		await act(async () => {
			root.unmount();
		});
		container.remove();
	});

	async function mountRuntimeHarness(
		initialLines: Array<
			| { id: string; kind: "user"; text: string }
			| { id: string; kind: "agent"; parts: []; streaming: true }
		>,
	) {
		const store = createAgentSessionStore();
		store.setState({
			sessions: [
				{
					id: "run-1",
					agentId: "codex",
					source: "local",
					title: "Session",
					agentName: "Codex",
					startedAt: "",
					lines: initialLines,
					status: "running",
				},
			],
			activeTabId: "run-1",
		});

		const sessionHistoryRef = { current: store.getState().sessions };
		store.subscribe((state) => {
			sessionHistoryRef.current = state.sessions;
		});

		let composerText = "";
		const setComposerText = vi.fn(
			(updater: string | ((prev: string) => string)) => {
				composerText =
					typeof updater === "function" ? updater(composerText) : updater;
			},
		);

		const refs = {
			activeConversationRef: { current: null },
			activeTabRef: { current: "run-1" },
			knownSessionIdsRef: { current: new Set(["run-1"]) },
			pendingPaperRefBySessionRef: { current: new Map() },
			pendingSessionEventsRef: { current: new Map() },
			pendingSubmissionSessionIdRef: { current: null },
			pendingTerminalEventsRef: { current: new Map() },
			promptHistoryAppliedRef: { current: null },
			promptHistoryDraftRef: { current: "" },
			promptHistoryIndexRef: { current: null },
			selectedAgentIdRef: { current: "codex" },
			sessionContextGenRef: { current: 0 },
			sessionHistoryRef,
			submissionGenRef: { current: 0 },
			submittingRef: { current: false },
			switchingRef: { current: false },
			thinkParsersRef: { current: new Map() },
			vaultPathRef: { current: "/vault" },
		};

		let runtimeApi: AgentSessionRuntime | null = null;
		let sendApi: AgentSend | null = null;

		function Harness() {
			const runtime = useAgentSessionRuntime({
				refs,
				t: ((key: string) => key) as never,
				setSessionHistory: (updater) => store.getState().setSessions(updater),
				applyModelsEvent: vi.fn(),
				applyEffortEvent: vi.fn(),
				applyFastModeEvent: vi.fn(),
				setUsage: vi.fn(),
				setUsageBySession: vi.fn(),
				setAcpCommandsByAgent: vi.fn(),
				setAgentListenersReady: vi.fn(),
			});
			const send = useAgentSend({
				refs,
				t: ((key: string) => key) as never,
				i18nLanguage: "en",
				vaultPath: "/vault",
				lines: store.getState().sessions[0]?.lines ?? [],
				submitting: false,
				switching: false,
				steeringReady: new Set(["run-1"]),
				setSubmittingFlag: vi.fn(),
				setHistoryOpen: vi.fn(),
				setSelectedAgentId: vi.fn(),
				selectedVaultPath: null,
				selectedPaperMeta: null,
				contextPaths: [],
				composer: {
					composerIdentity: () => ({ scopeKey: "k", sessionId: "run-1" }),
					snapshot: () => ({
						text: composerText,
						mentionedPaths: [],
						selectedSkillIds: [],
						includeSelectedFile: false,
					}),
					completeSubmission: vi.fn(),
					setText: setComposerText as never,
					setMentionedPaths: vi.fn(),
					setSelectedSkillIds: vi.fn(),
					activateSession: vi.fn(),
				},
				turnConfig: {
					selected: {
						key: "codex",
						id: "codex",
						name: "Codex",
						template: "codex-acp",
						isDefault: true,
						installed: true,
						available: true,
					},
					registry: {
						enabled: true,
						defaultId: "codex",
						agents: [
							{
								id: "codex",
								name: "Codex",
								template: "codex-acp",
								command: "codex-acp",
								args: [],
								env: {},
								available: true,
								supportsSteering: true,
							},
						],
					},
					refresh: vi.fn(),
					modelId: null,
					reasoningEffort: null,
					fastAvailable: false,
					fastEnabled: false,
					acpCommandsByAgent: {},
				},
				runtime,
			});
			runtimeApi = runtime;
			sendApi = send;
			return null;
		}

		await act(async () => {
			root.render(
				createElement(
					AgentSessionScopeContext.Provider,
					{ value: { store, scopeId: "zen:runtime-steer" } },
					createElement(Harness),
				),
			);
		});

		if (!runtimeApi || !sendApi) {
			throw new Error("Harness failed to mount runtime or send hook");
		}
		const mountedRuntime = runtimeApi;
		const mountedSend = sendApi;
		return {
			store,
			getRuntime: () => mountedRuntime,
			getSend: () => mountedSend,
			getLines: () => store.getState().sessions[0]?.lines ?? [],
		};
	}

	it("renders post-steer chunks beneath the injected steer without duplicating full-turn result text", async () => {
		const { getRuntime, getSend, getLines } = await mountRuntimeHarness([
			{ id: "u-1", kind: "user", text: "Summarize paper" },
			{ id: "a-1", kind: "agent", parts: [], streaming: true },
		]);

		await act(async () => {
			getRuntime().applyStreamEvent({
				sessionId: "run-1",
				kind: "thought",
				chunk: "Pre-steer thought. ",
			});
			getRuntime().applyStreamEvent({
				sessionId: "run-1",
				kind: "message",
				chunk: "Pre-steer text. ",
			});
		});

		steerAgentRunMock.mockResolvedValueOnce("injected");
		await act(async () => {
			const ok = await getSend().steerComposer("Output 1. then continue.");
			expect(ok).toBe(true);
		});

		// Pre-steer chunks were flushed into a-1, which is now frozen above the user steer.
		const midLines = getLines();
		expect(midLines).toHaveLength(4);
		expect(midLines[1]).toMatchObject({
			id: "a-1",
			kind: "agent",
			streaming: false,
		});
		expect(midLines[2]).toMatchObject({
			kind: "user",
			text: "Output 1. then continue.",
		});
		expect(midLines[3]).toMatchObject({
			kind: "agent",
			parts: [],
			streaming: true,
			steeredContinuation: true,
		});

		await act(async () => {
			getRuntime().applyStreamEvent({
				sessionId: "run-1",
				kind: "message",
				chunk: "1. Summary section",
			});
			getRuntime().flushStreamBuffer("run-1");
		});

		await act(async () => {
			getRuntime().completeSession({
				sessionId: "run-1",
				content: "Pre-steer text. 1. Summary section",
				reasoning: "Pre-steer thought.",
				sources: ["paper.md"],
			});
		});

		const finalLines = getLines();
		expect(finalLines).toHaveLength(4);
		expect(finalLines[1]).toMatchObject({
			id: "a-1",
			kind: "agent",
			streaming: false,
			parts: [
				{ type: "reasoning", text: "Pre-steer thought. " },
				{ type: "text", text: "Pre-steer text. " },
			],
		});
		expect(finalLines[2]).toMatchObject({
			kind: "user",
			text: "Output 1. then continue.",
		});
		expect(finalLines[3]).toMatchObject({
			kind: "agent",
			streaming: false,
			sources: ["paper.md"],
			parts: [{ type: "text", text: "1. Summary section" }],
		});
		expect(
			(finalLines[3] as { steeredContinuation?: boolean }).steeredContinuation,
		).toBeUndefined();
	});

	it("updates pre-steer tools in place, puts new tools in continuation, and closes stale tools", async () => {
		const { getRuntime, getSend, getLines } = await mountRuntimeHarness([
			{ id: "u-1", kind: "user", text: "Inspect repo" },
			{ id: "a-1", kind: "agent", parts: [], streaming: true },
		]);

		await act(async () => {
			getRuntime().applyToolEvent({
				sessionId: "run-1",
				toolCallId: "tool-1",
				title: "Read notes",
				kind: "read",
				status: "running",
			});
			getRuntime().applyToolEvent({
				sessionId: "run-1",
				toolCallId: "tool-stale",
				title: "Long search",
				kind: "search",
				status: "running",
			});
		});

		steerAgentRunMock.mockResolvedValueOnce("injected");
		await act(async () => {
			await getSend().steerComposer("Switch to final output");
		});

		await act(async () => {
			getRuntime().applyToolEvent({
				sessionId: "run-1",
				toolCallId: "tool-1",
				title: "Read notes",
				kind: "read",
				status: "completed",
				output: "done",
			});
			getRuntime().applyToolEvent({
				sessionId: "run-1",
				toolCallId: "tool-2",
				title: "Write answer",
				kind: "edit",
				status: "completed",
				output: "1.",
			});
			getRuntime().applyStreamEvent({
				sessionId: "run-1",
				kind: "message",
				chunk: "1.",
			});
			getRuntime().completeSession({
				sessionId: "run-1",
				content: "1.",
			});
		});

		const finalLines = getLines();
		expect(finalLines).toHaveLength(4);
		const a1 = finalLines[1] as Extract<
			(typeof finalLines)[number],
			{ kind: "agent" }
		>;
		const a2 = finalLines[3] as Extract<
			(typeof finalLines)[number],
			{ kind: "agent" }
		>;
		expect(a1.parts).toEqual([
			expect.objectContaining({
				type: "tool",
				tool: expect.objectContaining({ id: "tool-1", status: "completed" }),
			}),
			expect.objectContaining({
				type: "tool",
				tool: expect.objectContaining({ id: "tool-stale", status: "failed" }),
			}),
		]);
		expect(a2.parts).toEqual([
			expect.objectContaining({
				type: "tool",
				tool: expect.objectContaining({ id: "tool-2", status: "completed" }),
			}),
			expect.objectContaining({ type: "text", text: "1." }),
		]);
	});

	it("drops empty steered continuation and attaches sources/telemetry to preceding agent on immediate completion", async () => {
		const { getRuntime, getSend, getLines } = await mountRuntimeHarness([
			{ id: "u-1", kind: "user", text: "Hello" },
			{ id: "a-1", kind: "agent", parts: [], streaming: true },
		]);

		await act(async () => {
			getRuntime().applyStreamEvent({
				sessionId: "run-1",
				kind: "message",
				chunk: "Initial reply",
			});
			getRuntime().flushStreamBuffer("run-1");
		});

		steerAgentRunMock.mockResolvedValueOnce("injected");
		await act(async () => {
			await getSend().steerComposer("Stop after current thought");
		});

		const telemetry = { durationMs: 1200, modelId: "gpt-5" };
		await act(async () => {
			getRuntime().completeSession({
				sessionId: "run-1",
				content: "Initial reply",
				sources: ["doc.md"],
				telemetry,
			});
		});

		const finalLines = getLines();
		expect(finalLines).toHaveLength(3);
		expect(finalLines[1]).toMatchObject({
			id: "a-1",
			kind: "agent",
			streaming: false,
			sources: ["doc.md"],
			telemetry,
			parts: [{ type: "text", text: "Initial reply" }],
		});
		expect(finalLines[2]).toMatchObject({
			kind: "user",
			text: "Stop after current thought",
		});
	});

	it("supports multiple sequential steers within a single running turn", async () => {
		const { getRuntime, getSend, getLines } = await mountRuntimeHarness([
			{ id: "u-1", kind: "user", text: "Start" },
			{ id: "a-1", kind: "agent", parts: [], streaming: true },
		]);

		await act(async () => {
			getRuntime().applyStreamEvent({
				sessionId: "run-1",
				kind: "message",
				chunk: "Part A",
			});
		});

		steerAgentRunMock.mockResolvedValueOnce("injected");
		await act(async () => {
			await getSend().steerComposer("Steer 1");
		});

		await act(async () => {
			getRuntime().applyStreamEvent({
				sessionId: "run-1",
				kind: "message",
				chunk: "Part B",
			});
		});

		steerAgentRunMock.mockResolvedValueOnce("injected");
		await act(async () => {
			await getSend().steerComposer("Steer 2");
		});

		await act(async () => {
			getRuntime().applyStreamEvent({
				sessionId: "run-1",
				kind: "message",
				chunk: "Part C",
			});
			getRuntime().completeSession({
				sessionId: "run-1",
				content: "Part APart BPart C",
			});
		});

		const finalLines = getLines();
		expect(finalLines).toHaveLength(6);
		expect(finalLines.map((line) => line.kind)).toEqual([
			"user",
			"agent",
			"user",
			"agent",
			"user",
			"agent",
		]);
		expect(finalLines[1]).toMatchObject({
			streaming: false,
			parts: [{ type: "text", text: "Part A" }],
		});
		expect(finalLines[2]).toMatchObject({ kind: "user", text: "Steer 1" });
		expect(finalLines[3]).toMatchObject({
			streaming: false,
			parts: [{ type: "text", text: "Part B" }],
		});
		expect(finalLines[4]).toMatchObject({ kind: "user", text: "Steer 2" });
		expect(finalLines[5]).toMatchObject({
			streaming: false,
			parts: [{ type: "text", text: "Part C" }],
		});
	});
});
