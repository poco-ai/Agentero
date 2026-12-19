/**
 * Thin React lifecycle binding over the headless Agent turn submission
 * pipeline (`src/lib/workspace/agent/turn-submit.ts`).
 *
 * Owns the React waitlist state + reactive drain effect, `NEED_FULLTEXT`
 * continuation effect, external turn-bridge registration, and composer
 * cancel / tool-ask callbacks.
 */

import {
	type Dispatch,
	type SetStateAction,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import type {
	AgentPanelRefs,
	AgentPanelT,
} from "@/components/agent/hooks/use-agent-panel-context";
import type { AgentSessionRuntime } from "@/components/agent/hooks/use-agent-session-runtime";
import {
	useAgentSessionStore,
	useAgentSessionStoreApi,
} from "@/hooks/use-agent-scope";
import type { SessionComposerStateApi } from "@/hooks/use-session-composer-state";
import { cancelAgentRun, type PromptImage } from "@/lib/agent";
import {
	type AgentTurnRequest,
	isActiveTabRunning,
} from "@/lib/agent/agent-session-store";
import {
	planAnnotationRefs,
	visualDraftsForTurn,
} from "@/lib/agent/annotation-prompt";
import {
	type AskUserAnswer,
	type AskUserQuestion,
	applyToolToLines,
	type ChatLine,
	errorChatLine,
	errorText,
} from "@/lib/agent/chat-state";
import { stripInlineTokens } from "@/lib/agent/composer-inline-tokens";
import { matchAcpCommandText } from "@/lib/agent/slash-commands";
import {
	canSteerComposerText,
	canSteerRun,
	isQueuedPromptSteerable,
} from "@/lib/agent/steering";
import {
	visualDraftSessionKey,
	visualDraftsForSession,
} from "@/lib/agent/visual-context-store";
import type { PaperMetadata } from "@/lib/paper";
import { isTauri } from "@/lib/platform/tauri";
import {
	type AgentTurnConfig,
	buildQueuedPromptItem,
	executeExternalTurnRequest,
	executeSendTurn,
	executeSteerText,
	extractNeedFulltextPaths,
	type QueuedPrompt,
	type SendOptions,
} from "@/lib/workspace/agent/turn-submit";

export type { AgentTurnConfig, SendOptions };

export type UseAgentSendOptions = {
	refs: Pick<
		AgentPanelRefs,
		| "activeConversationRef"
		| "activeTabRef"
		| "knownSessionIdsRef"
		| "pendingPaperRefBySessionRef"
		| "pendingSessionEventsRef"
		| "pendingSubmissionSessionIdRef"
		| "pendingTerminalEventsRef"
		| "promptHistoryAppliedRef"
		| "promptHistoryDraftRef"
		| "promptHistoryIndexRef"
		| "selectedAgentIdRef"
		| "sessionContextGenRef"
		| "sessionHistoryRef"
		| "submissionGenRef"
		| "submittingRef"
		| "switchingRef"
		| "vaultPathRef"
	>;
	t: AgentPanelT;
	i18nLanguage: string;
	vaultPath: string | null;
	/** Render-time transcript snapshot used as the base for the next turn. */
	lines: ChatLine[];
	submitting: boolean;
	switching: boolean;
	/** Sessions whose active turn accepts mid-turn steering. */
	steeringReady: ReadonlySet<string>;
	/** Sole writer for the submitting flag (ref + render state in lockstep). */
	setSubmittingFlag: (value: boolean) => void;
	setHistoryOpen: Dispatch<SetStateAction<boolean>>;
	setSelectedAgentId: Dispatch<SetStateAction<string | null>>;
	selectedVaultPath: string | null;
	/** Catalog metadata for the focused paper (chat-only agent context). */
	selectedPaperMeta: PaperMetadata | null;
	contextPaths: string[];
	/** Live composer state plus the session-scoped persistence API. */
	composer: SessionComposerStateApi;
	turnConfig: AgentTurnConfig;
	/** Session runtime event appliers + completion handlers. */
	runtime: AgentSessionRuntime;
};

export type AgentSend = {
	send: (text: string, options?: SendOptions) => Promise<boolean>;
	submitComposer: (
		text: string,
		workflow?: string,
		images?: PromptImage[],
	) => Promise<boolean>;
	messageQueue: QueuedPrompt[];
	removeQueuedMessage: (id: string) => void;
	updateQueuedMessage: (id: string, text: string) => void;
	clearMessageQueue: () => void;
	replaceMessageQueue: (next: QueuedPrompt[]) => void;
	cancelCurrentRun: () => Promise<void>;
	canSteerCurrentRun: boolean;
	steering: boolean;
	steerComposer: (text: string, images?: PromptImage[]) => Promise<boolean>;
	/** Send one plain-text queued message into the live turn; keeps it queued if not injected. */
	steerQueued: (id: string) => Promise<void>;
	answerToolAskUser: (input: {
		answer: string;
		toolCallId: string;
		questions: AskUserQuestion[];
		answers: AskUserAnswer[];
	}) => Promise<boolean>;
	recordAskUserAnswers: (input: {
		sessionId: string;
		toolCallId: string | null | undefined;
		questions: AskUserQuestion[];
		answers?: AskUserAnswer[];
		cancelled?: boolean;
	}) => void;
};

export function useAgentSend({
	refs,
	t,
	i18nLanguage,
	vaultPath,
	lines,
	submitting,
	switching,
	steeringReady,
	setSubmittingFlag,
	setHistoryOpen,
	setSelectedAgentId,
	selectedVaultPath,
	selectedPaperMeta,
	contextPaths,
	composer: {
		composerIdentity,
		snapshot: snapshotComposerState,
		completeSubmission: completeComposerSubmission,
		setText: setComposerText,
		setMentionedPaths,
		setSelectedSkillIds,
		activateSession: activateComposerSession,
	},
	turnConfig,
	runtime,
}: UseAgentSendOptions): AgentSend {
	const {
		activeConversationRef,
		activeTabRef,
		promptHistoryAppliedRef,
		promptHistoryDraftRef,
		promptHistoryIndexRef,
		selectedAgentIdRef,
		sessionHistoryRef,
		submittingRef,
		switchingRef,
	} = refs;
	const { selected, registry, acpCommandsByAgent } = turnConfig;
	const { flushStreamBuffer, setToolAskUserRequest } = runtime;

	// Store-direct values (single source of truth for the transcript).
	const sessionStore = useAgentSessionStoreApi();
	const setLines = useAgentSessionStore((s) => s.setLines);
	const setSessionHistory = useAgentSessionStore((s) => s.setSessions);
	const setActiveTabId = useAgentSessionStore((s) => s.setActiveTabId);
	const activeTabId = useAgentSessionStore((s) => s.activeTabId);
	const activeTabIsRunning = useAgentSessionStore(isActiveTabRunning);
	const activeAgentId = useAgentSessionStore(
		(s) =>
			s.sessions.find((session) => session.id === s.activeTabId)?.agentId ??
			null,
	);
	const steeringAgent = registry?.agents.find(
		(agent) => agent.id === (activeAgentId ?? selected?.id),
	);
	const canSteerCurrentRun = canSteerRun(
		activeTabIsRunning,
		steeringAgent,
		activeTabId !== null && steeringReady.has(activeTabId),
	);
	const [steering, setSteering] = useState(false);
	const steeringRef = useRef(false);

	/** Follow-ups typed while the active session is still running. */
	const [messageQueue, setMessageQueue] = useState<QueuedPrompt[]>([]);
	/** Prevents overlapping drain of the follow-up waitlist. */
	const drainInFlightRef = useRef(false);

	const clearMessageQueue = useCallback(() => {
		setMessageQueue([]);
		drainInFlightRef.current = false;
	}, []);

	const replaceMessageQueue = useCallback((next: QueuedPrompt[]) => {
		setMessageQueue(next);
		drainInFlightRef.current = false;
	}, []);

	const send = (textRaw: string, options?: SendOptions): Promise<boolean> =>
		executeSendTurn(
			{
				refs,
				t,
				i18nLanguage,
				vaultPath,
				lines,
				activeTabIsRunning,
				selectedVaultPath,
				selectedPaperMeta,
				contextPaths,
				turnConfig,
				runtime,
				composerIdentity,
				snapshotComposerState,
				completeComposerSubmission,
				setLines,
				setSessionHistory,
				setActiveTabId,
				setSubmittingFlag,
				setSelectedAgentId,
			},
			textRaw,
			options,
		);

	const enqueueMessage = useCallback(
		(textRaw: string, workflow?: string, images?: PromptImage[]): boolean => {
			const snap = snapshotComposerState();
			const item = buildQueuedPromptItem({
				textRaw,
				workflow,
				images,
				identity: composerIdentity(),
				snap,
				selectedVaultPath,
				switching: switchingRef.current,
			});
			if (!item) return false;
			setMessageQueue((prev) => [...prev, item]);
			// Mirror post-submit composer cleanup for the queued turn.
			setComposerText((current) => (current === textRaw ? "" : current));
			setSelectedSkillIds((prev) =>
				prev.filter((id) => !snap.selectedSkillIds.includes(id)),
			);
			setMentionedPaths((prev) =>
				prev.filter((path) => !snap.mentionedPaths.includes(path)),
			);
			return true;
		},
		[
			composerIdentity,
			selectedVaultPath,
			setComposerText,
			setMentionedPaths,
			setSelectedSkillIds,
			snapshotComposerState,
			switchingRef,
		],
	);

	const resetPromptHistoryBrowse = useCallback(() => {
		promptHistoryIndexRef.current = null;
		promptHistoryDraftRef.current = "";
		promptHistoryAppliedRef.current = null;
	}, [promptHistoryAppliedRef, promptHistoryDraftRef, promptHistoryIndexRef]);

	const steerText = (textRaw: string, targetSessionId: string) =>
		executeSteerText({
			textRaw,
			targetSessionId,
			canSteerCurrentRun,
			switching: switchingRef.current,
			submitting: submittingRef.current,
			steeringRef,
			setSteering,
			flushStreamBuffer,
			sessionStore,
			t,
		});

	const steerComposer = async (
		textRaw: string,
		images?: PromptImage[],
	): Promise<boolean> => {
		const targetSessionId = activeTabId;
		if (!targetSessionId || targetSessionId === "draft") return false;
		const agentId = steeringAgent?.id ?? selectedAgentIdRef.current;
		const isAcpCommand =
			matchAcpCommandText(
				acpCommandsByAgent[agentId ?? ""] ?? [],
				stripInlineTokens(textRaw).trim(),
			) !== null;
		const snap = snapshotComposerState();
		const identity = composerIdentity();
		const draftSessionKey = visualDraftSessionKey(
			identity.scopeKey,
			identity.sessionId,
		);
		const visualDrafts = visualDraftsForTurn(
			planAnnotationRefs(textRaw),
			visualDraftsForSession(draftSessionKey),
		);
		if (
			!canSteerComposerText(textRaw, {
				hasMentionedPaths: snap.mentionedPaths.length > 0,
				hasSelectedSkills: snap.selectedSkillIds.length > 0,
				hasVisualDrafts: visualDrafts.length > 0,
				hasAttachments: Boolean(images?.length),
				isAcpCommand,
			})
		) {
			return false;
		}
		resetPromptHistoryBrowse();
		const result = await steerText(textRaw, targetSessionId);
		if (result === "injected") {
			if (activeTabRef.current === targetSessionId) {
				setComposerText((current) => (current === textRaw ? "" : current));
			}
			return true;
		}
		if (result === "promptRequired") {
			if (activeTabRef.current !== targetSessionId) return false;
			return enqueueMessage(textRaw, undefined, images);
		}
		return false;
	};

	const steerQueued = async (id: string): Promise<void> => {
		const head = messageQueue.find((item) => item.id === id);
		const targetSessionId = activeTabId;
		if (
			!head ||
			!targetSessionId ||
			!canSteerCurrentRun ||
			switchingRef.current
		) {
			return;
		}
		const agentId = steeringAgent?.id ?? selectedAgentIdRef.current;
		if (
			!isQueuedPromptSteerable(head, {
				slashCommands: acpCommandsByAgent[agentId ?? ""] ?? [],
				passiveFilePath: selectedVaultPath,
			})
		) {
			return;
		}
		const result = await steerText(head.text, targetSessionId);
		if (result === "injected") {
			setMessageQueue((prev) => prev.filter((item) => item.id !== id));
		}
	};

	/** Submit now, or append to the waitlist when the active run is still open. */
	const submitComposer = async (
		textRaw: string,
		workflow?: string,
		images?: PromptImage[],
	): Promise<boolean> => {
		if (switchingRef.current || submittingRef.current) return false;
		resetPromptHistoryBrowse();
		if (activeTabIsRunning) {
			return enqueueMessage(textRaw, workflow, images);
		}
		return send(textRaw, { workflow, images });
	};

	const answerToolAskUser = async (input: {
		answer: string;
		toolCallId: string;
		questions: AskUserQuestion[];
		answers: AskUserAnswer[];
	}): Promise<boolean> => {
		if (switchingRef.current || submittingRef.current) return false;
		resetPromptHistoryBrowse();
		const text = input.answer.trim();
		if (!text) return false;

		const completedLines = applyToolToLines(lines, {
			id: input.toolCallId,
			status: "completed",
			askUser: { questions: input.questions, answers: input.answers },
		});

		if (!activeTabIsRunning) {
			setLines(completedLines);
			setToolAskUserRequest(null);
			return send(text, { baseLines: completedLines });
		}

		// Queue first so cancel → idle drains it; then free the blocked run.
		const enqueued = enqueueMessage(text);
		if (!enqueued) return false;
		setLines(completedLines);
		setToolAskUserRequest(null);
		const sessionId = activeTabId;
		if (!sessionId || !isTauri()) return true;
		try {
			await cancelAgentRun(sessionId);
		} catch (error) {
			// Leave the queued answer; user can still stop the run manually.
			setLines((prev) => [...prev, errorChatLine(errorText(error))]);
		}
		return true;
	};

	const recordAskUserAnswers = useCallback(
		(input: {
			sessionId: string;
			toolCallId: string | null | undefined;
			questions: AskUserQuestion[];
			answers?: AskUserAnswer[];
			cancelled?: boolean;
		}) => {
			const toolCallId = input.toolCallId?.trim();
			if (!toolCallId) return;
			sessionStore.getState().updateSessionLines(input.sessionId, (prev) =>
				applyToolToLines(prev, {
					id: toolCallId,
					...(input.cancelled ? {} : { status: "completed" }),
					askUser: {
						questions: input.questions,
						answers: input.answers ?? [],
						...(input.cancelled ? { cancelled: true } : {}),
					},
				}),
			);
		},
		[sessionStore],
	);

	const removeQueuedMessage = useCallback((id: string) => {
		setMessageQueue((prev) => prev.filter((item) => item.id !== id));
	}, []);

	const updateQueuedMessage = useCallback((id: string, text: string) => {
		setMessageQueue((prev) =>
			prev.map((item) => (item.id === id ? { ...item, text } : item)),
		);
	}, []);

	const sendRef = useRef(send);
	sendRef.current = send;

	/** NEED_FULLTEXT auto-continuation for plaza-catalog turns. */
	const handledNeedFulltextRef = useRef(new Set<string>());
	useEffect(() => {
		if (activeTabIsRunning || submitting || switching) return;
		if (messageQueue.length > 0) return;
		const paths = extractNeedFulltextPaths(lines);
		if (!paths) return;
		if (!activeTabId || handledNeedFulltextRef.current.has(activeTabId)) {
			return;
		}
		handledNeedFulltextRef.current.add(activeTabId);
		void sendRef.current(t("composer.plazaFulltextFollowup"), {
			contextPaths: paths,
		});
	}, [
		activeTabId,
		activeTabIsRunning,
		lines,
		messageQueue.length,
		submitting,
		switching,
		t,
	]);

	// PDF pin modal submits through the same send pipeline.
	const externalTurnCtxRef = useRef({
		activateComposerSession,
		t,
		i18nLanguage,
		agentName: selected?.name as string | undefined,
		activeTabIsRunning,
		switchingRef,
		submittingRef,
		enqueueMessage,
	});
	externalTurnCtxRef.current = {
		activateComposerSession,
		t,
		i18nLanguage,
		agentName: selected?.name,
		activeTabIsRunning,
		switchingRef,
		submittingRef,
		enqueueMessage,
	};

	useEffect(() => {
		const handler = (req: AgentTurnRequest): Promise<boolean> => {
			const ctx = externalTurnCtxRef.current;
			return executeExternalTurnRequest(req, {
				sessionStore,
				activeConversationRef,
				activeTabRef,
				selectedAgentIdRef,
				sessionHistoryRef,
				switchingRef: ctx.switchingRef,
				submittingRef: ctx.submittingRef,
				activeTabIsRunning: ctx.activeTabIsRunning,
				agentName: ctx.agentName,
				i18nLanguage: ctx.i18nLanguage,
				t: ctx.t,
				activateComposerSession: ctx.activateComposerSession,
				setActiveTabId,
				setLines,
				setHistoryOpen,
				setSelectedAgentId,
				enqueueMessage: ctx.enqueueMessage,
				send: sendRef.current,
			});
		};
		sessionStore.getState().registerSendHandler(handler);
		return () => {
			sessionStore.getState().releaseSendHandler(handler);
		};
	}, [
		setActiveTabId,
		setLines,
		setHistoryOpen,
		setSelectedAgentId,
		activeConversationRef,
		activeTabRef,
		selectedAgentIdRef,
		sessionHistoryRef,
		sessionStore,
	]);

	/** Reactive follow-up waitlist drain. */
	useEffect(() => {
		if (activeTabIsRunning || submitting || switching) return;
		if (messageQueue.length === 0) return;
		if (drainInFlightRef.current) return;

		const head = messageQueue[0];
		if (!head) return;
		drainInFlightRef.current = true;
		setMessageQueue((prev) => prev.filter((item) => item.id !== head.id));

		void (async () => {
			try {
				await sendRef.current(head.text, {
					workflow: head.workflow,
					contextPaths: head.contextPaths,
					skillIds: head.skillIds,
					selections: head.selections,
					visualDrafts: head.visualDrafts,
					images: head.images,
					fromQueue: true,
				});
			} finally {
				drainInFlightRef.current = false;
			}
		})();
	}, [activeTabIsRunning, submitting, switching, messageQueue]);

	const cancelCurrentRun = async () => {
		const sessionId = activeTabIsRunning ? activeTabId : null;
		if (!sessionId || !isTauri()) return;
		try {
			await cancelAgentRun(sessionId);
			setToolAskUserRequest((prev) =>
				prev?.sessionId === sessionId ? null : prev,
			);
		} catch (error) {
			setLines((prev) => [...prev, errorChatLine(errorText(error))]);
		}
	};

	return {
		send,
		submitComposer,
		messageQueue,
		removeQueuedMessage,
		updateQueuedMessage,
		clearMessageQueue,
		replaceMessageQueue,
		cancelCurrentRun,
		canSteerCurrentRun,
		steering,
		steerComposer,
		steerQueued,
		answerToolAskUser,
		recordAskUserAnswers,
	};
}
