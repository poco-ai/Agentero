// @vitest-environment happy-dom

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { act, createElement } from "react";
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
	steeringUiAction,
} from "@/lib/agent/steering";

const steerAgentRunMock = vi.fn();
const notifyErrorMock = vi.fn();

vi.mock("@/lib/agent", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/agent")>();
	return {
		...actual,
		steerAgentRun: (...args: unknown[]) => steerAgentRunMock(...args),
	};
});

vi.mock("@/lib/core/notify", () => ({
	notifyError: (...args: unknown[]) => notifyErrorMock(...args),
}));

vi.mock("@/lib/core/tauri", () => ({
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
import { TooltipProvider } from "@/components/ui/tooltip";
import {
	AgentSessionScopeContext,
	createAgentSessionStore,
} from "@/lib/agent/agent-session-store";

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

	it("maps steering outcomes to UI actions", () => {
		expect(steeringUiAction("injected")).toBe("append-injected");
		expect(steeringUiAction("promptRequired")).toBe("queue");
		expect(steeringUiAction("failed")).toBe("keep-draft");
	});

	it("appends an injected user line while keeping the streaming assistant line targetable", () => {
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
		expect(updated[2]).toEqual({
			id: "u-2",
			kind: "user",
			text: "Adjust direction",
		});
		expect(findLastStreamingAgentIndex(updated)).toBe(1);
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
					collaborationModeId: null,
					collaborationOptions: [],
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
					isChatOwnedSession: () => true,
					phaseBySession: {},
					steeringReady: new Set(["run-1"]),
				},
			});
			latestApi = api;
			return createElement(ComposerQueue, {
				messageQueue: api.messageQueue,
				onRemoveQueuedMessage: api.removeQueuedMessage,
				canSteer: api.canSteerCurrentRun,
				steering: api.steering,
				onSteerQueued: (id) => void api.steerQueued(id),
			});
		}

		await act(async () => {
			root.render(
				createElement(
					AgentSessionScopeContext.Provider,
					{ value: { store, scopeId: "zen:slot-1" } },
					createElement(Harness),
				),
			);
		});

		expect(latestApi?.canSteerCurrentRun).toBe(true);

		// 1. injected -> appends user line (no new assistant line) and clears draft.
		steerAgentRunMock.mockResolvedValueOnce("injected");
		let ok = false;
		await act(async () => {
			ok = (await latestApi?.steerComposer("Steer now")) ?? false;
		});
		expect(ok).toBe(true);
		expect(composerText).toBe("");
		const afterInjected = store.getState().sessions[0]?.lines ?? [];
		expect(afterInjected).toHaveLength(3);
		expect(afterInjected[2]).toMatchObject({ kind: "user", text: "Steer now" });
		expect(findLastStreamingAgentIndex(afterInjected)).toBe(1);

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
});
