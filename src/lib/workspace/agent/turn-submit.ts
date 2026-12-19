/**
 * Headless Agent turn preparation, prompt assembly, dispatch, follow-up queue,
 * steering, and external turn request helpers (pure TS, zero React imports).
 */

import type { TFunction } from "i18next";
import { formatLocaleTimestamp } from "@/i18n";
import {
	type AgentListResponse,
	type AgentModeChoice,
	type AgentPlanEvent,
	type AgentResultPayload,
	type AgentStreamEvent,
	type AgentToolEvent,
	agentTemplateById,
	cancelAgentRun,
	ensureCatalogAgent,
	isChatOnlyAgentTemplate,
	loadModelPref,
	loadReasoningEffortPref,
	markModelPicked,
	type PromptImage,
	runOnce,
	steerAgentRun,
	takeModelPickForce,
} from "@/lib/agent";
import { agentRolesStore } from "@/lib/agent/agent-roles";
import type {
	AgentSessionRecord,
	AgentSessionStoreApi,
	AgentTurnRequest,
} from "@/lib/agent/agent-session-store";
import {
	planAnnotationRefs,
	visualDraftsForTurn,
} from "@/lib/agent/annotation-prompt";
import {
	type AgentOption,
	buildLocalTranscriptPrompt,
	type ChatLine,
	type ChatSessionHistoryItem,
	errorChatLine,
	errorText,
	type PendingSessionEvent,
	type PendingTerminalEvent,
	shouldAttachLocalTranscript,
	upsertChatSessionTurn,
} from "@/lib/agent/chat-state";
import {
	extractMentionPaths,
	extractSelectionTokens,
	extractSkillIds,
	stripInlineTokens,
	transcriptMarkup,
} from "@/lib/agent/composer-inline-tokens";
import type { AgentComposerState } from "@/lib/agent/composer-state";
import { sidebarContextRequest } from "@/lib/agent/context-request";
import { nextLineId } from "@/lib/agent/ids";
import {
	isPlazaMentionPath,
	parseNeedFulltextIds,
	plazaMentionPathForArxivId,
} from "@/lib/agent/plaza-mention";
import { preparePlazaScratch } from "@/lib/agent/plaza-scratch";
import type {
	MutableBox,
	StateSetter,
} from "@/lib/agent/runtime/session-controller";
import {
	consumeSelections,
	currentSelections,
	type SelectionContext,
} from "@/lib/agent/selection-store";
import type { SessionPaperRef } from "@/lib/agent/session-meta-store";
import {
	type AcpCommand,
	matchAcpCommandText,
} from "@/lib/agent/slash-commands";
import { appendInjectedSteer } from "@/lib/agent/steering";
import { persistSessionTurnMarkups } from "@/lib/agent/turn-markup-persistence";
import {
	takeVisualDrafts,
	type VisualDraft,
	visualDraftSessionKey,
	visualDraftsForSession,
} from "@/lib/agent/visual-context-store";
import type { PaperMetadata } from "@/lib/paper";
import {
	bindVisualTracesForTurn,
	isVisualTraceHistoryId,
	visualTraceHistoryId,
} from "@/lib/pdf/agent-trace";
import { bindAskThreadsForTurn } from "@/lib/pdf/ask";
import { notifyError } from "@/lib/platform/notify";
import { isTauri } from "@/lib/platform/tauri";
import { loadSettings } from "@/lib/settings";
import { assembleTurnPrompt } from "@/lib/workspace/agent/turn-prompt";

/** Follow-up prompts waiting until the active run finishes. */
export type QueuedPrompt = {
	id: string;
	text: string;
	workflow?: string;
	/** Vault paths frozen when the user queued the message. */
	contextPaths: string[];
	/** Skill ids frozen when the user queued the message. */
	skillIds: string[];
	/** Selection chips frozen when the user queued the message. */
	selections: SelectionContext[];
	/** Visual source drafts frozen when the user queued the message. */
	visualDrafts: VisualDraft[];
	/** Composer image attachments frozen when the user queued the message. */
	images?: PromptImage[];
};

export type SendOptions = {
	baseLines?: ChatLine[];
	workflow?: string;
	/** Frozen context from a waitlisted follow-up (else live composer). */
	contextPaths?: string[];
	skillIds?: string[];
	/** Frozen selection chips from a waitlisted follow-up (else live store). */
	selections?: SelectionContext[];
	/** Frozen visual source drafts (else live store). */
	visualDrafts?: VisualDraft[];
	/** Composer image attachments (paste / file pick), frozen or live. */
	images?: PromptImage[];
	/**
	 * Explicit pin binding for follow-ups (pin modal continue). Preferred
	 * over reading sessionHistoryRef which may lag store upserts.
	 */
	visualTraceId?: string;
	paperAbsPath?: string;
	/**
	 * Start a brand-new product + ACP session (Cmd+Enter new pin).
	 * Ignores the Agent panel's currently open conversation / provider id
	 * so we never inherit sidebar transcript or session/load into a new mark.
	 */
	forceNewSession?: boolean;
	/** When true, do not wipe the live composer (already cleared on enqueue). */
	fromQueue?: boolean;
	/**
	 * Force this agent for the turn (e.g. visual pin continue bound to mark
	 * session). Overrides the switcher selection so setState races cannot
	 * send with the wrong provider.
	 */
	agentId?: string;
	/** Optional model for forced agentId; else loadModelPref(agentId). */
	modelId?: string;
};

/** Request-shaping context for a turn: agent / model / effort / fast selection. */
export type AgentTurnConfig = {
	selected: AgentOption | undefined;
	registry: AgentListResponse | null;
	refresh: () => Promise<void>;
	modelId: string | null;
	collaborationModeId: string | null;
	collaborationOptions: AgentModeChoice[];
	reasoningEffort: string | null;
	fastAvailable: boolean;
	fastEnabled: boolean;
	acpCommandsByAgent: Record<string, AcpCommand[]>;
};

export type AgentSendRefs = {
	activeConversationRef: MutableBox<string | null>;
	activeTabRef: MutableBox<string>;
	knownSessionIdsRef: MutableBox<Set<string>>;
	pendingPaperRefBySessionRef: MutableBox<Map<string, SessionPaperRef>>;
	pendingSessionEventsRef: MutableBox<Map<string, PendingSessionEvent[]>>;
	pendingSubmissionSessionIdRef: MutableBox<string | null>;
	pendingTerminalEventsRef: MutableBox<Map<string, PendingTerminalEvent>>;
	selectedAgentIdRef: MutableBox<string | null>;
	sessionContextGenRef: MutableBox<number>;
	sessionHistoryRef: MutableBox<ChatSessionHistoryItem[]>;
	submissionGenRef: MutableBox<number>;
	submittingRef: MutableBox<boolean>;
	switchingRef: MutableBox<boolean>;
	vaultPathRef: MutableBox<string | null>;
};

export type VisualTraceBinding = {
	continueVisualTraceId: string | undefined;
	continuePaperAbs: string | undefined;
	boundVisualTraceId: string | undefined;
	boundPaperAbs: string | undefined;
};

export type ResolvedResumeTarget = {
	activeHistory: ChatSessionHistoryItem | undefined;
	providerContinueId: string | null;
	resumeAllowed: boolean;
	priorLines: ChatLine[];
};

export type RuntimeReplaySink = {
	applyStreamEvent: (ev: AgentStreamEvent) => void;
	applyToolEvent: (ev: AgentToolEvent) => void;
	applyPlanEvent: (ev: AgentPlanEvent) => void;
	completeSession: (ev: AgentResultPayload) => void;
	failSession: (sessionId: string, error: string) => void;
	flushStreamBuffer: (sessionId: string) => void;
};

/**
 * Resolve where this turn continues (read-only): the continuing history row,
 * durable provider session id to resume, and the transcript to build on.
 */
export function resolveResumeTarget(args: {
	options: SendOptions | undefined;
	forceNewSession: boolean;
	sessionHistory: ChatSessionHistoryItem[];
	activeTabId: string;
	activeConversationId: string | null;
	lines: ChatLine[];
}): ResolvedResumeTarget {
	const {
		options,
		forceNewSession,
		sessionHistory,
		activeTabId,
		activeConversationId,
		lines,
	} = args;
	const activeHistory = forceNewSession
		? undefined
		: sessionHistory.find((item) => item.id === activeTabId);
	const sameAgent =
		!activeHistory ||
		!options?.agentId ||
		activeHistory.agentId === options.agentId;
	const providerContinueId =
		forceNewSession || !sameAgent
			? null
			: activeConversationId?.trim() ||
				activeHistory?.providerSessionId?.trim() ||
				null;
	const resumeAllowed =
		sameAgent &&
		Boolean(providerContinueId) &&
		activeHistory?.resumeable !== false;
	const priorLines = forceNewSession
		? (options?.baseLines ?? [])
		: (options?.baseLines ?? lines);
	return { activeHistory, providerContinueId, resumeAllowed, priorLines };
}

/**
 * Scratch full text for @-mentioned plaza papers: the host downloads +
 * converts them outside the vault so the agent never imports papers
 * just to read them. Best-effort; falls back to abstract-only context.
 */
export async function preparePlazaScratchFor(
	resolvedContextPaths: string[],
	isAcpCommand: boolean,
): Promise<Map<string, string>> {
	const plazaContextPaths = resolvedContextPaths.filter((path) =>
		isPlazaMentionPath(path),
	);
	if (plazaContextPaths.length === 0 || isAcpCommand) {
		return new Map<string, string>();
	}
	return preparePlazaScratch(plazaContextPaths);
}

/**
 * Workflow suggestions act on the focused paper / mentioned paths so
 * “Summarize” targets the open paper even without an explicit @mention.
 * Plaza mentions are virtual refs, never workflow filesystem targets.
 */
export function resolveWorkflowTarget(
	resolvedContextPaths: string[],
	workflow: string | undefined,
	selectedVaultPath: string | null,
): string | undefined {
	const workflowVaultTarget = resolvedContextPaths.find(
		(path) => !isPlazaMentionPath(path),
	);
	return workflow
		? (workflowVaultTarget ?? selectedVaultPath ?? undefined)
		: workflowVaultTarget;
}

/**
 * Pin binding for a session opened from a visual mark. Composer reference
 * crops are not a pin: they must not become this session's mark id.
 */
export function resolveVisualTraceBinding(
	activeHistory: ChatSessionHistoryItem | undefined,
	options: SendOptions | undefined,
): VisualTraceBinding {
	const historyVisualTraceId =
		activeHistory && "visualTraceId" in activeHistory
			? (activeHistory as { visualTraceId?: string }).visualTraceId
			: undefined;
	const historyPaperAbs =
		activeHistory && "paperAbsPath" in activeHistory
			? (activeHistory as { paperAbsPath?: string }).paperAbsPath
			: undefined;
	const continueVisualTraceId =
		options?.visualTraceId?.trim() || historyVisualTraceId?.trim() || undefined;
	const continuePaperAbs =
		options?.paperAbsPath?.trim() || historyPaperAbs?.trim() || undefined;
	return {
		continueVisualTraceId,
		continuePaperAbs,
		boundVisualTraceId: continueVisualTraceId,
		boundPaperAbs: continuePaperAbs,
	};
}

/** Replay events the runtime parked while the submission was in flight. */
export function replayDeferredEvents(
	sessionId: string,
	pendingSessionEvents: PendingSessionEvent[],
	pendingTerminal: PendingTerminalEvent | undefined,
	runtime: RuntimeReplaySink,
): boolean {
	for (const pendingEvent of pendingSessionEvents) {
		if (pendingEvent.kind === "stream") {
			runtime.applyStreamEvent(pendingEvent.event);
		} else if (pendingEvent.kind === "tool") {
			runtime.applyToolEvent(pendingEvent.event);
		} else {
			runtime.applyPlanEvent(pendingEvent.event);
		}
	}
	if (pendingTerminal?.kind === "completed") {
		runtime.completeSession(pendingTerminal.event);
	} else if (pendingTerminal?.kind === "failed") {
		runtime.failSession(sessionId, pendingTerminal.error);
	}
	return pendingTerminal?.kind !== "failed";
}

/** Extract `NEED_FULLTEXT <id>…` plaza paths from the last assistant line. */
export function extractNeedFulltextPaths(lines: ChatLine[]): string[] | null {
	const last = lines[lines.length - 1];
	if (last?.kind !== "agent") return null;
	const replyText = last.parts
		.filter(
			(part): part is { type: "text"; id: string; text: string } =>
				part.type === "text",
		)
		.map((part) => part.text)
		.join("\n");
	const ids = parseNeedFulltextIds(replyText);
	if (!ids) return null;
	const paths = ids
		.map((id) => plazaMentionPathForArxivId(id))
		.filter((path): path is string => Boolean(path));
	return paths.length > 0 ? paths : null;
}

/**
 * Freeze live composer inputs into a follow-up queue item.
 * Returns null when there is nothing submittable or a switch is in progress.
 */
export function buildQueuedPromptItem(args: {
	textRaw: string;
	workflow?: string;
	images?: PromptImage[];
	identity: { scopeKey: string | null; sessionId: string };
	snap: AgentComposerState;
	selectedVaultPath: string | null;
	switching: boolean;
}): QueuedPrompt | null {
	const {
		textRaw,
		workflow,
		images,
		identity,
		snap,
		selectedVaultPath,
		switching,
	} = args;
	const text = stripInlineTokens(textRaw).trim();
	const draftSessionKey = visualDraftSessionKey(
		identity.scopeKey,
		identity.sessionId,
	);
	const referencedVisualDrafts = visualDraftsForTurn(
		planAnnotationRefs(textRaw),
		visualDraftsForSession(draftSessionKey),
	);
	const attached = (images ?? []).filter((img) => img.data.trim().length);
	const hasInlineContext =
		snap.mentionedPaths.length > 0 ||
		snap.selectedSkillIds.length > 0 ||
		(snap.includeSelectedFile && Boolean(selectedVaultPath));
	if (
		(!text &&
			!referencedVisualDrafts.length &&
			!attached.length &&
			!hasInlineContext) ||
		switching
	) {
		return null;
	}
	const paths = [
		...(snap.includeSelectedFile && selectedVaultPath
			? [selectedVaultPath]
			: []),
		...snap.mentionedPaths,
	];
	const frozenVisualDrafts = takeVisualDrafts(
		referencedVisualDrafts.map((draft) => draft.id),
		draftSessionKey,
	);
	const inlineSelections = extractSelectionTokens(textRaw);
	return {
		id: nextLineId("queue"),
		// Keep reference tokens so a later send can put [Annotation N]
		// back where the block sat. The queue row shows the stripped text.
		text: textRaw,
		workflow,
		contextPaths: paths,
		skillIds: [...snap.selectedSkillIds],
		selections:
			inlineSelections.length > 0 ? inlineSelections : consumeSelections(),
		visualDrafts: frozenVisualDrafts,
		...(attached.length ? { images: attached } : {}),
	};
}

export type ExecuteSendTurnContext = {
	refs: AgentSendRefs;
	t: TFunction<"agent", undefined>;
	i18nLanguage: string;
	vaultPath: string | null;
	lines: ChatLine[];
	activeTabIsRunning: boolean;
	selectedVaultPath: string | null;
	selectedPaperMeta: PaperMetadata | null;
	contextPaths: string[];
	turnConfig: AgentTurnConfig;
	runtime: RuntimeReplaySink;
	composerIdentity: () => { scopeKey: string | null; sessionId: string };
	snapshotComposerState: () => AgentComposerState;
	completeComposerSubmission: (
		sessionId: string,
		submittedState: AgentComposerState,
	) => void;
	setLines: (update: ChatLine[] | ((prev: ChatLine[]) => ChatLine[])) => void;
	setSessionHistory: (
		update:
			| AgentSessionRecord[]
			| ((prev: AgentSessionRecord[]) => AgentSessionRecord[]),
	) => void;
	setActiveTabId: (id: string) => void;
	setSubmittingFlag: (value: boolean) => void;
	setSelectedAgentId: StateSetter<string | null>;
};

async function resolveTurnAgentAndModel(
	ctx: ExecuteSendTurnContext,
	options: SendOptions | undefined,
	forceNewSession: boolean,
): Promise<{
	agentId: string;
	modelId: string | undefined;
	preferredEffort: string | null;
} | null> {
	const { refs, turnConfig, setSelectedAgentId, setLines, t } = ctx;
	const { selected, registry, refresh, modelId } = turnConfig;
	const activeHistoryForAgent = forceNewSession
		? undefined
		: refs.sessionHistoryRef.current.find(
				(item) => item.id === refs.activeTabRef.current,
			);
	let agentId =
		options?.agentId?.trim() ||
		(activeHistoryForAgent?.providerSessionId && activeHistoryForAgent.agentId
			? activeHistoryForAgent.agentId
			: null) ||
		selected?.id ||
		registry?.defaultId ||
		null;
	if (!agentId && selected?.templateId) {
		try {
			const agent = await ensureCatalogAgent(selected.templateId, true);
			agentId = agent.id;
			setSelectedAgentId(agentId);
			await refresh();
		} catch (e) {
			setLines((p) => [...p, errorChatLine(errorText(e))]);
			return null;
		}
	}

	if (!agentId) {
		setLines((p) => [
			...p,
			{
				id: nextLineId("sys"),
				kind: "system",
				text: t("messages.noAgent"),
			},
		]);
		return null;
	}
	// Keep switcher/ref in sync when the turn forces another agent.
	if (agentId !== refs.selectedAgentIdRef.current) {
		refs.selectedAgentIdRef.current = agentId;
		setSelectedAgentId(agentId);
	}
	return {
		agentId,
		modelId:
			options?.modelId?.trim() ||
			(agentId === selected?.id ? modelId : null) ||
			loadModelPref(agentId) ||
			undefined,
		preferredEffort: loadReasoningEffortPref(agentId),
	};
}

async function dispatchTurnRunOnce(
	ctx: ExecuteSendTurnContext,
	turn: {
		agentId: string;
		resumeSessionId: string | undefined;
		prompt: string;
		isAcpCommand: boolean;
		images: PromptImage[] | undefined;
		workflow: string | undefined;
		workflowTarget: string | undefined;
		modelId: string | undefined;
		preferredEffort: string | null;
		skillIds: string[];
		context: ReturnType<typeof sidebarContextRequest>;
		resumeTranscript?: string;
	},
) {
	const { refs, vaultPath, turnConfig } = ctx;
	const {
		selected,
		collaborationModeId,
		collaborationOptions,
		reasoningEffort,
		fastAvailable,
		fastEnabled,
	} = turnConfig;
	// The explicit pick is a one-shot. Re-arm it when dispatch fails so a
	// retried turn still forces the set instead of deduping against the
	// adapter's possibly-wrong current (#1087).
	const forceModel = takeModelPickForce(turn.agentId, turn.modelId);
	const settings = loadSettings();
	const roleState = agentRolesStore.getState();
	const activeRoleKey = refs.activeTabRef.current || "draft";
	const activeRoleId =
		roleState.activeRoleBySession[activeRoleKey] ??
		roleState.activeRoleBySession.draft ??
		null;
	const activeRole = activeRoleId
		? roleState.roles.find((r) => r.id === activeRoleId)
		: null;
	const mergedPersonalPrompt = [
		settings.agentPersonalPrompt?.trim(),
		activeRole?.instructions?.trim(),
	]
		.filter(Boolean)
		.join("\n\n");
	try {
		return await runOnce({
			agentId: turn.agentId,
			sessionId: turn.resumeSessionId,
			prompt: turn.prompt,
			isAcpCommand: turn.isAcpCommand,
			images: turn.images,
			vaultPath: vaultPath ?? undefined,
			workflow: turn.workflow ?? "free",
			target: turn.workflowTarget,
			modelId: turn.modelId,
			forceModel,
			collaborationModeId:
				collaborationModeId &&
				collaborationOptions.some((mode) => mode.id === collaborationModeId)
					? collaborationModeId
					: undefined,
			reasoningEffort:
				turn.preferredEffort === null
					? undefined
					: turn.agentId === selected?.id
						? (reasoningEffort ?? turn.preferredEffort)
						: turn.preferredEffort,
			preferHighestReasoningEffort: turn.preferredEffort === null,
			fastMode: fastAvailable ? fastEnabled : undefined,
			skillIds: turn.skillIds,
			permissionMode: settings.agentPermissionMode,
			personalPrompt: mergedPersonalPrompt || undefined,
			context: turn.context ?? undefined,
			resumeTranscript: turn.resumeTranscript,
		});
	} catch (error) {
		if (forceModel && turn.modelId) {
			markModelPicked(turn.agentId, turn.modelId);
		}
		throw error;
	}
}

function publishAcceptedTurn(
	ctx: ExecuteSendTurnContext,
	turn: {
		sessionId: string;
		agentId: string;
		activeHistory: ChatSessionHistoryItem | undefined;
		historyTitle: string | undefined;
		binding: VisualTraceBinding;
		sessionStartLines: ChatLine[];
		submittedComposerState: AgentComposerState;
	},
): void {
	const {
		refs,
		t,
		i18nLanguage,
		turnConfig,
		completeComposerSubmission,
		setActiveTabId,
		setSessionHistory,
		setLines,
	} = ctx;
	const agentLine: ChatLine = {
		id: nextLineId("agent"),
		kind: "agent",
		parts: [],
		streaming: true,
	};
	// Clone so history entry and active view never share array/object identity
	// (prevents cross-session stream updates mutating the wrong transcript).
	const pendingLines: ChatLine[] = [...turn.sessionStartLines, agentLine];
	const historyLines: ChatLine[] = pendingLines.map((line) => {
		if (line.kind === "agent") {
			return { ...line, parts: [...line.parts] };
		}
		return { ...line };
	});
	completeComposerSubmission(turn.sessionId, turn.submittedComposerState);
	// Runtime session id is the stream correlation key; durable continue
	// uses providerSessionId set on agent:completed (via session/load|resume).
	refs.activeTabRef.current = turn.sessionId;
	setActiveTabId(turn.sessionId);
	refs.knownSessionIdsRef.current.add(turn.sessionId);
	const nextHistoryItem: ChatSessionHistoryItem = {
		id: turn.sessionId,
		agentId: turn.agentId,
		source: "local",
		title: turn.activeHistory?.title || turn.historyTitle || t("defaultName"),
		agentName: turnConfig.selected?.name ?? t("defaultName"),
		startedAt:
			turn.activeHistory?.startedAt ||
			formatLocaleTimestamp(new Date(), i18nLanguage),
		updatedAt: new Date().toISOString(),
		lines: historyLines,
		status: "running",
		// Carry over pin session provider id until completed event.
		providerSessionId: turn.activeHistory?.providerSessionId ?? null,
		resumeable: true,
		...(turn.binding.boundVisualTraceId
			? { visualTraceId: turn.binding.boundVisualTraceId }
			: {}),
		...(turn.binding.boundPaperAbs
			? { paperAbsPath: turn.binding.boundPaperAbs }
			: {}),
	};
	setSessionHistory((prev) =>
		upsertChatSessionTurn(
			prev.filter(
				(item) =>
					!(
						turn.activeHistory &&
						isVisualTraceHistoryId(turn.activeHistory.id) &&
						item.id === turn.activeHistory.id
					) &&
					!(
						turn.binding.boundVisualTraceId &&
						"visualTraceId" in item &&
						(item as { visualTraceId?: string }).visualTraceId ===
							turn.binding.boundVisualTraceId &&
						item.id !== turn.sessionId
					),
			),
			nextHistoryItem,
			turn.activeHistory,
		),
	);
	setLines(pendingLines);
}

/**
 * Full headless turn submission pipeline:
 * resolve agent → resume target → prompt assembly → runOnce → bind artifacts
 * → commit history → replay deferred events.
 */
export async function executeSendTurn(
	ctx: ExecuteSendTurnContext,
	textRaw: string,
	options?: SendOptions,
): Promise<boolean> {
	const {
		refs,
		t,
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
		setLines,
		setSubmittingFlag,
	} = ctx;

	// ACP body is plain text. `markup` keeps the chips for the user bubble.
	const text = stripInlineTokens(textRaw).trim();
	const markup = transcriptMarkup(textRaw);
	const identity = composerIdentity();
	const draftSessionKey = visualDraftSessionKey(
		identity.scopeKey,
		identity.sessionId,
	);
	const annotationRefs = planAnnotationRefs(textRaw);
	const resolvedVisualDrafts =
		options?.visualDrafts ??
		visualDraftsForTurn(
			annotationRefs,
			visualDraftsForSession(draftSessionKey),
		);
	const hasVisualDrafts = resolvedVisualDrafts.length > 0;
	const attachedImages = (options?.images ?? []).filter(
		(img) => img.data.trim().length > 0,
	);
	const hasAttachedImages = attachedImages.length > 0;
	const fromQueue = options?.fromQueue === true;
	const snap = snapshotComposerState();
	const hasInlineContext =
		snap.mentionedPaths.length > 0 ||
		snap.selectedSkillIds.length > 0 ||
		(snap.includeSelectedFile && Boolean(selectedVaultPath));
	if (
		(!text && !hasVisualDrafts && !hasAttachedImages && !hasInlineContext) ||
		activeTabIsRunning ||
		refs.switchingRef.current ||
		refs.submittingRef.current
	) {
		return false;
	}
	const submittedComposerState: AgentComposerState = fromQueue
		? {
				text: textRaw,
				mentionedPaths: [],
				selectedSkillIds: options?.skillIds ?? [],
				includeSelectedFile: snap.includeSelectedFile,
			}
		: {
				...snap,
				text: textRaw,
			};
	// Chips live in the draft. Union them with the composer snapshot so an
	// edit-resend still hands the file / skill to the agent after the
	// composer has been cleared.
	const resolvedContextPaths = [
		...new Set([
			...(options?.contextPaths ?? contextPaths),
			...extractMentionPaths(textRaw),
		]),
	];
	const inlineSelections = extractSelectionTokens(textRaw);
	const storeSelections = currentSelections();
	const resolvedSelections =
		options?.selections ??
		(inlineSelections.length > 0 ? inlineSelections : storeSelections);
	const resolvedSkillIds = [
		...new Set([
			...(options?.skillIds ?? submittedComposerState.selectedSkillIds),
			...extractSkillIds(textRaw),
		]),
	];
	const submissionGeneration = ++refs.submissionGenRef.current;
	const sessionContextGeneration = refs.sessionContextGenRef.current;
	const requestVaultPath = vaultPath;
	setSubmittingFlag(true);
	try {
		if (!isTauri()) {
			setLines((p) => [...p, errorChatLine(t("messages.desktopOnly"))]);
			return false;
		}

		const forceNewSession = options?.forceNewSession === true;
		const agent = await resolveTurnAgentAndModel(ctx, options, forceNewSession);
		if (!agent) return false;

		const acpCommand = matchAcpCommandText(
			turnConfig.acpCommandsByAgent[agent.agentId] ?? [],
			text,
		);
		const isAcpCommand = acpCommand !== null;
		const turnText = acpCommand?.text ?? text;
		if (forceNewSession) {
			// Drop any panel-level continue target before resolving resume.
			refs.activeConversationRef.current = null;
		}
		const target = resolveResumeTarget({
			options,
			forceNewSession,
			sessionHistory: refs.sessionHistoryRef.current,
			activeTabId: refs.activeTabRef.current,
			activeConversationId: refs.activeConversationRef.current,
			lines,
		});
		// Chat-only built-in agents (e.g. the Zhihu agent) cannot read Vault
		// files; injecting the read-instruction block would leak local paths to
		// a third-party service, so drop the auto-added context entirely and
		// send only public paper metadata instead.
		const chatOnly = isChatOnlyAgentTemplate(
			agentTemplateById(turnConfig.registry, agent.agentId),
		);
		const turnContextPaths = chatOnly ? [] : resolvedContextPaths;
		const turnPaper = chatOnly ? (selectedPaperMeta ?? null) : null;
		const plazaScratchByPath = await preparePlazaScratchFor(
			turnContextPaths,
			isAcpCommand,
		);
		const { prompt, images, visualAnnotations, historyTitle } =
			assembleTurnPrompt({
				text: isAcpCommand ? turnText : textRaw,
				contextPaths: turnContextPaths,
				paper: turnPaper,
				visualDrafts: resolvedVisualDrafts,
				attachedImages,
				isAcpCommand,
				plazaScratchByPath,
				t,
			});
		const attachTranscript =
			!isAcpCommand &&
			shouldAttachLocalTranscript({
				resumeAllowed: target.resumeAllowed,
				historyStatus: target.activeHistory?.status,
			});
		const priorTranscript = isAcpCommand
			? ""
			: buildLocalTranscriptPrompt(target.priorLines);
		const promptWithHistory =
			attachTranscript && priorTranscript
				? `${priorTranscript}\n\n${prompt}`
				: prompt;
		// Resume is decided before the host sees the context fingerprint.
		// Hold the transcript aside so a refused resume can still show it.
		const resumeTranscript =
			!attachTranscript && priorTranscript ? priorTranscript : undefined;
		const workflow = isAcpCommand ? undefined : options?.workflow;
		const userLine: ChatLine = {
			id: nextLineId("user"),
			kind: "user",
			text: turnText,
			...(markup ? { markup } : {}),
			...(visualAnnotations?.length ? { visualAnnotations } : {}),
			...(resolvedSelections.length
				? {
						selections: resolvedSelections.map((selection) =>
							structuredClone(selection),
						),
					}
				: {}),
			...(attachedImages.length ? { images: attachedImages } : {}),
		};
		const sessionStartLines = [...target.priorLines, userLine];
		setLines(sessionStartLines);
		// Terminal/stream events are correlated by the fresh Agentero runtime
		// id, not the provider id used to resume ACP. Keep this empty until the
		// host accepts the request, then bind it to accepted.sessionId below.
		refs.pendingSubmissionSessionIdRef.current = null;
		const accepted = await dispatchTurnRunOnce(ctx, {
			agentId: agent.agentId,
			resumeSessionId: target.resumeAllowed
				? (target.providerContinueId ?? undefined)
				: undefined,
			prompt: promptWithHistory,
			isAcpCommand,
			images,
			workflow,
			workflowTarget: resolveWorkflowTarget(
				turnContextPaths,
				workflow,
				selectedVaultPath,
			),
			modelId: agent.modelId,
			preferredEffort: agent.preferredEffort,
			skillIds: resolvedSkillIds,
			context: isAcpCommand
				? null
				: sidebarContextRequest({
						contextPaths: turnContextPaths,
						selections: resolvedSelections,
						selectionAnnotations: new Map(
							annotationRefs.flatMap((ref) =>
								ref.kind === "selection"
									? [[ref.selection.id, ref.n] as const]
									: [],
							),
						),
					}),
			resumeTranscript,
		});
		if (
			sessionContextGeneration !== refs.sessionContextGenRef.current ||
			requestVaultPath !== refs.vaultPathRef.current
		) {
			refs.pendingTerminalEventsRef.current.delete(accepted.sessionId);
			refs.pendingSessionEventsRef.current.delete(accepted.sessionId);
			refs.pendingPaperRefBySessionRef.current.delete(accepted.sessionId);
			void cancelAgentRun(accepted.sessionId).catch(() => undefined);
			return false;
		}
		refs.knownSessionIdsRef.current.add(accepted.sessionId);
		refs.pendingSubmissionSessionIdRef.current = accepted.sessionId;
		const binding = resolveVisualTraceBinding(target.activeHistory, options);
		if (
			!binding.continueVisualTraceId &&
			selectedPaperMeta?.id &&
			requestVaultPath
		) {
			refs.pendingPaperRefBySessionRef.current.set(accepted.sessionId, {
				id: selectedPaperMeta.id,
				path: selectedPaperMeta.path || selectedVaultPath || "",
				vaultPath: requestVaultPath,
				addedAt: Date.now(),
			});
		}
		// Reference crops stay in the prompt. Only a session opened from a
		// visual mark patches that mark when the turn completes.
		await bindVisualTracesForTurn({
			runtimeSessionId: accepted.sessionId,
			messageId: accepted.messageId,
			agentId: agent.agentId,
			userText: text,
			continueVisualTraceId: binding.continueVisualTraceId,
			continuePaperAbs: binding.continuePaperAbs,
		});
		await bindAskThreadsForTurn({
			runtimeSessionId: accepted.sessionId,
			userText: text,
			selections: resolvedSelections,
			isAcpCommand,
		});
		// A submitted turn consumes its selection chips (queued turns already did).
		if (!options?.selections) consumeSelections();
		if (!options?.visualDrafts) {
			takeVisualDrafts(
				resolvedVisualDrafts.map((draft) => draft.id),
				draftSessionKey,
			);
		}
		const pendingTerminal = refs.pendingTerminalEventsRef.current.get(
			accepted.sessionId,
		);
		refs.pendingTerminalEventsRef.current.delete(accepted.sessionId);
		const pendingSessionEvents =
			refs.pendingSessionEventsRef.current.get(accepted.sessionId) ?? [];
		refs.pendingSessionEventsRef.current.delete(accepted.sessionId);
		publishAcceptedTurn(ctx, {
			sessionId: accepted.sessionId,
			agentId: agent.agentId,
			activeHistory: target.activeHistory,
			historyTitle,
			binding,
			sessionStartLines,
			submittedComposerState,
		});
		persistSessionTurnMarkups(
			agent.agentId,
			target.providerContinueId,
			sessionStartLines,
		);
		return replayDeferredEvents(
			accepted.sessionId,
			pendingSessionEvents,
			pendingTerminal,
			runtime,
		);
	} catch (e) {
		if (
			sessionContextGeneration === refs.sessionContextGenRef.current &&
			requestVaultPath === refs.vaultPathRef.current
		) {
			setLines((p) => [...p, errorChatLine(errorText(e))]);
		}
		return false;
	} finally {
		if (submissionGeneration === refs.submissionGenRef.current) {
			refs.pendingSubmissionSessionIdRef.current = null;
			setSubmittingFlag(false);
		}
	}
}

/** Inject plain text into an active steerable run. */
export async function executeSteerText(args: {
	textRaw: string;
	targetSessionId: string;
	canSteerCurrentRun: boolean;
	switching: boolean;
	submitting: boolean;
	steeringRef: MutableBox<boolean>;
	setSteering: StateSetter<boolean>;
	flushStreamBuffer: (sessionId: string) => void;
	sessionStore: AgentSessionStoreApi;
	t: TFunction<"agent", undefined>;
}): Promise<"injected" | "promptRequired" | "failed" | "skipped"> {
	const {
		textRaw,
		targetSessionId,
		canSteerCurrentRun,
		switching,
		submitting,
		steeringRef,
		setSteering,
		flushStreamBuffer,
		sessionStore,
		t,
	} = args;
	if (
		!canSteerCurrentRun ||
		!targetSessionId ||
		targetSessionId === "draft" ||
		switching ||
		submitting ||
		steeringRef.current ||
		!isTauri()
	) {
		return "skipped";
	}
	const text = stripInlineTokens(textRaw).trim();
	if (!text) return "skipped";
	steeringRef.current = true;
	setSteering(true);
	try {
		const outcome = await steerAgentRun(targetSessionId, text);
		if (outcome === "injected") {
			flushStreamBuffer(targetSessionId);
			sessionStore.getState().updateSessionLines(targetSessionId, (prev) =>
				appendInjectedSteer(prev, {
					id: nextLineId("user"),
					kind: "user",
					text,
				}),
			);
			return "injected";
		}
		if (outcome === "promptRequired") {
			return "promptRequired";
		}
		notifyError(t("composer.steerFailed"));
		return "failed";
	} catch (error) {
		notifyError(errorText(error) || t("composer.steerFailed"));
		return "failed";
	} finally {
		steeringRef.current = false;
		setSteering(false);
	}
}

/**
 * Handle an external turn request (e.g. from the PDF pin modal) by binding/seeding
 * the target session in the store and delegating into `send`.
 */
export async function executeExternalTurnRequest(
	req: AgentTurnRequest,
	args: {
		sessionStore: AgentSessionStoreApi;
		activeConversationRef: MutableBox<string | null>;
		activeTabRef: MutableBox<string>;
		selectedAgentIdRef: MutableBox<string | null>;
		sessionHistoryRef: MutableBox<ChatSessionHistoryItem[]>;
		switchingRef: MutableBox<boolean>;
		submittingRef: MutableBox<boolean>;
		activeTabIsRunning: boolean;
		agentName: string | undefined;
		i18nLanguage: string;
		t: TFunction<"agent", undefined>;
		activateComposerSession: (sessionId: string) => void;
		setActiveTabId: (id: string) => void;
		setLines: (update: ChatLine[] | ((prev: ChatLine[]) => ChatLine[])) => void;
		setHistoryOpen: StateSetter<boolean>;
		setSelectedAgentId: StateSetter<string | null>;
		enqueueMessage: (
			textRaw: string,
			workflow?: string,
			images?: PromptImage[],
		) => boolean;
		send: (text: string, options?: SendOptions) => Promise<boolean>;
	},
): Promise<boolean> {
	const store = args.sessionStore.getState();
	let existing = req.visualTraceId
		? store.findByVisualTraceId(req.visualTraceId)
		: undefined;
	if (!existing && req.providerSessionId) {
		existing = store.findByProviderSessionId(req.providerSessionId);
	}
	// Continue: session/mark agent wins. New: req.agentId (pdfAsk default).
	const boundAgentId =
		req.agentId?.trim() ||
		existing?.agentId?.trim() ||
		args.selectedAgentIdRef.current ||
		null;
	if (boundAgentId && boundAgentId !== args.selectedAgentIdRef.current) {
		args.selectedAgentIdRef.current = boundAgentId;
		args.setSelectedAgentId(boundAgentId);
	}
	// Transcript + resume target must be decided here and passed into
	// send via options — setLines/setActiveTabId are async and send
	// would otherwise inherit the sidebar's open conversation.
	let baseLines: ChatLine[] = [];
	let forceNewSession = false;
	if (existing) {
		const needsBind =
			(req.visualTraceId && existing.visualTraceId !== req.visualTraceId) ||
			(req.paperAbsPath && existing.paperAbsPath !== req.paperAbsPath) ||
			(req.providerSessionId &&
				existing.providerSessionId !== req.providerSessionId);
		const bound = needsBind
			? {
					...existing,
					...(req.visualTraceId ? { visualTraceId: req.visualTraceId } : {}),
					...(req.paperAbsPath ? { paperAbsPath: req.paperAbsPath } : {}),
					...(req.providerSessionId
						? { providerSessionId: req.providerSessionId }
						: {}),
				}
			: existing;
		if (needsBind) {
			store.upsertSession(bound, { activate: true });
		}
		args.activateComposerSession(bound.id);
		args.setActiveTabId(bound.id);
		args.setLines(bound.lines);
		args.activeTabRef.current = bound.id;
		baseLines = bound.lines;
		if (bound.providerSessionId || req.providerSessionId) {
			args.activeConversationRef.current =
				bound.providerSessionId ?? req.providerSessionId ?? null;
		}
	} else if (req.seedLines?.length && req.visualTraceId) {
		const seeded = {
			id: visualTraceHistoryId(req.visualTraceId),
			agentId: boundAgentId || args.selectedAgentIdRef.current || "agent",
			source: "local" as const,
			title: req.title?.trim() || args.t("composer.visualAnnotation"),
			agentName: args.agentName ?? args.t("defaultName"),
			startedAt: formatLocaleTimestamp(new Date(), args.i18nLanguage),
			lines: req.seedLines,
			status: "completed" as const,
			providerSessionId: req.providerSessionId ?? null,
			resumeable: true,
			visualTraceId: req.visualTraceId,
			paperAbsPath: req.paperAbsPath,
		};
		store.upsertSession(seeded, { activate: true });
		args.activateComposerSession(seeded.id);
		args.activeTabRef.current = seeded.id;
		baseLines = req.seedLines;
		if (req.providerSessionId) {
			args.activeConversationRef.current = req.providerSessionId;
		}
	} else {
		// New pin (Cmd+Enter) or external turn without prior session:
		// never inherit the Agent panel's open Codex/Grok conversation.
		forceNewSession = true;
		args.setActiveTabId("draft");
		args.activeTabRef.current = "draft";
		args.setLines([]);
		args.activateComposerSession("draft");
		args.activeConversationRef.current = null;
		baseLines = [];
	}
	args.setHistoryOpen(false);
	// Keep ref in sync before send (upsert may not have flushed React yet).
	args.sessionHistoryRef.current = args.sessionStore.getState().sessions;
	if (
		req.queueIfBusy &&
		(args.activeTabIsRunning ||
			args.switchingRef.current ||
			args.submittingRef.current)
	) {
		return args.enqueueMessage(req.text, undefined, req.images);
	}
	return args.send(req.text, {
		visualDrafts: req.visualDrafts,
		images: req.images,
		fromQueue: true,
		baseLines,
		forceNewSession,
		...(req.visualTraceId ? { visualTraceId: req.visualTraceId } : {}),
		...(req.paperAbsPath ? { paperAbsPath: req.paperAbsPath } : {}),
		...(boundAgentId ? { agentId: boundAgentId } : {}),
		...(req.modelId ? { modelId: req.modelId } : {}),
	});
}
