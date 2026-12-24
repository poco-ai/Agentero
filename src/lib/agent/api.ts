import type { UnlistenFn } from "@tauri-apps/api/event";
import {
	type AgentPlanEntry,
	type AgentPlanEvent,
	type AgentTurnFileChange,
	commands,
	events,
	type PiProjectTrustStatus,
	type PresentedFile,
	type UpsertAgentRequest_Deserialize,
} from "@/generated/bindings";
import i18n from "@/i18n";
import type { ChatVisualAnnotation, PromptImage } from "@/lib/agent/api-types";
import type { AcpCommand } from "@/lib/agent/slash-commands";
import { callCommand } from "@/lib/platform/ipc";
import { readJsonStorage, writeJsonStorage } from "@/lib/platform/storage";
import { STORAGE_KEYS } from "@/lib/platform/storage-registry";
import {
	listenWindowEventSafe,
	type ScopableTypedEventBinding,
} from "@/lib/platform/tauri-events";
import { loadSettings } from "@/lib/settings";
import type { CatalogAcpStatus, CatalogEntry, ProbeResult } from "./api-types";
import type { ContextRequest } from "./context-request";

export type {
	AcpSessionCapabilities,
	CatalogAcpStatus,
	CatalogEntry,
	ProbeResult,
	PromptImage,
} from "./api-types";
export type { AgentTurnFileChange };

export type AgentTemplate =
	| "opencode"
	| "hermes"
	| "claude-acp"
	| "codex-acp"
	| "cursor-agent"
	| "antigravity-acp"
	| "qodercli"
	| "grok-build"
	| "pi"
	| "dsh"
	| "kimi-code"
	| "zcode"
	| "minimax-code"
	| "mimo-code"
	| "codebuddy"
	| "qoder-cn"
	| "zhihu"
	| "agentero"
	| "custom";

/**
 * Built-in agents that are chat-only: no Vault access, no ACP process. The
 * composer must not inject Vault read-instructions for them (the prompt would
 * otherwise leak local paths to a third-party service).
 */
const CHAT_ONLY_TEMPLATES = new Set<AgentTemplate>(["zhihu"]);

export function isChatOnlyAgentTemplate(
	template: AgentTemplate | string | null | undefined,
): boolean {
	return !!template && CHAT_ONLY_TEMPLATES.has(template as AgentTemplate);
}

/** Template for a registry agent id, for availability / chat-only checks. */
export function agentTemplateById(
	registry: { agents: AgentDescriptor[] } | null | undefined,
	agentId: string | null | undefined,
): AgentTemplate | undefined {
	if (!registry || !agentId) return undefined;
	return registry.agents.find((a) => a.id === agentId)?.template;
}

export type AgentDescriptor = {
	supportsShell?: boolean;
	id: string;
	name: string;
	template: AgentTemplate;
	command: string;
	args: string[];
	env: Record<string, string>;
	available: boolean;
	supportsSteering?: boolean;
	lastError?: string | null;
	lastProbeOk?: boolean | null;
	lastProbeAgentName?: string | null;
	lastProbeError?: string | null;
	lastProbedAt?: string | null;
};

export type AgentListResponse = {
	agents: AgentDescriptor[];
	defaultId: string | null;
	enabled: boolean;
};

export type CatalogScanResponse = {
	entries: CatalogEntry[];
	customAgents: AgentDescriptor[];
	defaultId: string | null;
	enabled: boolean;
	proxyEnabled: boolean;
	proxyUrl: string;
	/** Optional ACP/Codex HTTP User-Agent override (empty = off). */
	userAgent?: string;
	/** Comma-separated Codex model_providers ids for http_headers injection. */
	userAgentProviderIds?: string;
};

export type AcpSessionInfo = {
	sessionId: string;
	cwd: string;
	title?: string | null;
	updatedAt?: string | null;
	parentSessionId?: string | null;
};

export type AcpForkSessionResult = {
	sessionId?: string | null;
	native: boolean;
};

export type AgentCost = {
	amount: number | null;
	currency: string;
};

export type AgentTurnTelemetry = {
	inputTokens?: number | null;
	outputTokens?: number | null;
	thoughtTokens?: number | null;
	cachedReadTokens?: number | null;
	cachedWriteTokens?: number | null;
	totalTokens?: number | null;
	cost?: AgentCost | null;
	elapsedMs?: number | null;
	ttftMs?: number | null;
	toolMs?: number | null;
	llmMs?: number | null;
	tokensPerSecond?: number | null;
	modelId?: string | null;
};

export type AgentSubagentMeta = {
	childSessionId?: string | null;
	agentType?: string | null;
	description?: string | null;
	background?: boolean;
};

export type AcpListSessionsResult = {
	sessions: AcpSessionInfo[];
	nextCursor?: string | null;
	supported: boolean;
};

export type AcpDeleteSessionResult = {
	sessionId: string;
	deletedOnAgent: boolean;
	agentError?: string | null;
};

export type AcpHistoryToolCall = {
	id: string;
	title: string;
	kind: string;
	status: string;
	input?: unknown;
	output?: unknown;
	subagent?: AgentSubagentMeta | null;
};

export type AcpHistoryPart =
	| { type: "reasoning"; text: string }
	| { type: "text"; text: string }
	| { type: "tool"; tool: AcpHistoryToolCall }
	| { type: "plan"; entries: AgentPlanEntry[] };

export type AcpHistoryLine = {
	artifacts?: PresentedFile[];
	changedFiles?: AgentTurnFileChange[];
	id: string;
	kind: "user" | "agent";
	text: string;
	reasoning?: string | null;
	/** Ordered parts for agent lines (reasoning/text/tool/plan). */
	parts?: AcpHistoryPart[];
	sources?: string[];
	/** Visual source snapshots attached to a user turn. */
	visualAnnotations?: ChatVisualAnnotation[];
	/** Multimodal images attached to a user turn. */
	images?: PromptImage[];
};

export type AcpLoadSessionResult = {
	sessionId: string;
	title?: string | null;
	lines: AcpHistoryLine[];
};

export type RunOnceAccepted = {
	sessionId: string;
	messageId: string;
	agentId: string;
};

export type AgentSkill = {
	id: string;
	name: string;
	description: string;
};

export type AgentResultPayload = {
	sessionId: string;
	messageId: string;
	content: string;
	/** ACP agent thought / reasoning text, if the agent emitted thought chunks. */
	reasoning?: string | null;
	sources: string[];
	promptOnly?: boolean;
	artifacts?: PresentedFile[];
	changedFiles?: AgentTurnFileChange[];
	stopReason?: string | null;
	/** Durable ACP provider session id for the next `session/resume`. */
	providerSessionId?: string | null;
	/** Turn-level token, cost, and speed telemetry. */
	telemetry?: AgentTurnTelemetry | null;
};

export type CitationTarget = {
	paperPath: string;
	path: string;
	fragment: string;
	pageIndex: number;
	bbox: { x: number; y: number; w: number; h: number };
	title?: string | null;
	regionId: string;
};

export type AgentStreamKind = "message" | "thought";

export type AgentStreamEvent = {
	sessionId: string;
	chunk: string;
	/** Defaults to message when older backends omit the field. */
	kind?: AgentStreamKind;
};

export type AgentToolEvent = {
	sessionId: string;
	toolCallId: string;
	title?: string | null;
	kind?: string | null;
	/** pending | in_progress | completed | failed */
	status?: string | null;
	input?: unknown;
	output?: unknown;
	full?: boolean;
	subagent?: AgentSubagentMeta | null;
};

export type { AgentPlanEntry, AgentPlanEvent } from "@/generated/bindings";

export type AgentUsageEvent = {
	sessionId: string;
	used: number;
	size: number;
	cost?: AgentCost | null;
};

export type AgentSessionInfoEvent = {
	sessionId: string;
	agentId: string;
	providerSessionId?: string | null;
	title?: string | null;
	updatedAt?: string | null;
};

export type AgentCommand = {
	name: string;
	description: string;
	input?: { hint: string } | null;
};

export type AgentCommandsEvent = {
	sessionId: string;
	agentId: string;
	commands: AgentCommand[];
};

export type AgentModelChoice = {
	id: string;
	name: string;
	group?: string | null;
};

export type AgentModelsEvent = {
	sessionId: string;
	agentId: string;
	configId: string;
	currentId: string;
	models: AgentModelChoice[];
};

export type AgentEffortChoice = {
	id: string;
	name: string;
	description?: string | null;
};

export type AgentEffortEvent = {
	sessionId: string;
	agentId: string;
	configId: string;
	currentId: string;
	efforts: AgentEffortChoice[];
};

export type AgentFastModeEvent = {
	sessionId: string;
	agentId: string;
	configId: string;
	enabled: boolean;
};

export type AgentModeChoice = {
	id: string;
	name: string;
	description?: string | null;
};

/** Codex collaboration mode (Default / Plan) via config id collaboration_mode. */
export type AgentCollaborationEvent = {
	sessionId: string;
	agentId: string;
	configId: string;
	currentId: string;
	modes: AgentModeChoice[];
};

export type AgentFailedEvent = {
	sessionId: string;
	error: string;
};

/** Loading phase of a turn: before spawn, waiting for first model output, or upstream reconnect. */
export type AgentTurnPhase = "starting" | "waiting-model" | "reconnecting";

/**
 * Non-loading `agent:status` phase. Codex instruction warnings use it so the
 * panel can show a dismissible toast without writing the warning into the
 * assistant message.
 */
export const CODEX_INSTRUCTION_BUDGET_PHASE = "codex-instruction-budget";
export const STEERING_STATUS_PHASE = "steering";

export type AgentStatusEvent = {
	sessionId: string;
	phase:
		| AgentTurnPhase
		| typeof CODEX_INSTRUCTION_BUDGET_PHASE
		| typeof STEERING_STATUS_PHASE
		| "notice-info"
		| "notice-warning"
		| "notice-error";
	/** e.g. "2/5" attempt counter for reconnecting. */
	detail?: string | null;
};

/** Runtime-tracked phase state for a session's current turn. */
export type AgentPhaseState = {
	phase: AgentTurnPhase;
	detail?: string;
};

export type PermissionOption = {
	optionId: string;
	name: string;
	/** allow_once | allow_always | reject_once | reject_always | other */
	kind: string;
};

/** One option for a form elicitation select field. */
export type ElicitationOption = {
	value: string;
	title: string;
	description?: string | null;
};

/** One field from ACP form elicitation (`elicitation/create`). */
export type ElicitationField = {
	id: string;
	title: string;
	description?: string | null;
	required: boolean;
	/** select | multiselect | text | boolean | number | other */
	kind: string;
	options: ElicitationOption[];
	/** Codex free-text companion for the same logical question ("Other"). */
	isOtherAnswer?: boolean;
	/** Parent select field id when isOtherAnswer. */
	parentFieldId?: string | null;
};

/** ACP form elicitation request (Codex request_user_input). */
export type ElicitationRequest = {
	requestId: string;
	sessionId: string;
	message: string;
	toolCallId?: string | null;
	fields: ElicitationField[];
};

/** One option in a Grok `_x.ai/ask_user_question` (or similar) request. */
export type AskUserOptionDto = {
	label: string;
	description?: string | null;
};

/** One question in a Grok ask-user extension request. */
export type AskUserQuestionDto = {
	question: string;
	options: AskUserOptionDto[];
	multiSelect: boolean;
	allowOther: boolean;
};

/**
 * Grok Build ACP extension `_x.ai/ask_user_question` (Host → UI).
 * Not form elicitation; answers go back via `agent_respond_ask_user`.
 */
export type AskUserRequest = {
	requestId: string;
	sessionId: string;
	toolCallId?: string | null;
	/** default | plan */
	mode: string;
	questions: AskUserQuestionDto[];
};

/** ACP permission request forwarded to the user in "ask" mode. */
export type PermissionRequest = {
	requestId: string;
	sessionId: string;
	title: string;
	kind?: string | null;
	paths: string[];
	options: PermissionOption[];
};

/** Shared non-Tauri guard message for every agent Host call. */
const AGENT_CALL_OPTS = {
	desktopOnly: "Agent features require the Tauri desktop app.",
};

export async function listAgents(): Promise<AgentListResponse> {
	// Wire descriptors keep serde defaults optional; the Host always fills
	// args/env/available, so fold once at the boundary.
	return (await callCommand(
		() => commands.agentListAgents(),
		AGENT_CALL_OPTS,
	)) as AgentListResponse;
}

export async function listAgentSkills(
	vaultPath?: string,
): Promise<AgentSkill[]> {
	return (await callCommand(
		() => commands.agentListSkills(vaultPath ?? null),
		AGENT_CALL_OPTS,
	)) as AgentSkill[];
}

export async function scanCatalog(): Promise<CatalogScanResponse> {
	return (await callCommand(
		() => commands.agentScanCatalog(),
		AGENT_CALL_OPTS,
	)) as CatalogScanResponse;
}

/** PATH scan + version compare for Settings Upgrade visibility. */
export async function checkCatalogUpdates(): Promise<CatalogScanResponse> {
	return (await callCommand(
		() => commands.agentCheckCatalogUpdates(),
		AGENT_CALL_OPTS,
	)) as CatalogScanResponse;
}

export async function upsertAgent(request: {
	supportsShell?: boolean;
	id?: string;
	name: string;
	template?: AgentTemplate;
	command: string;
	args?: string[];
	env?: Record<string, string>;
	setDefault?: boolean;
}): Promise<AgentDescriptor> {
	const res = await callCommand(
		() => commands.agentUpsertAgent(request as UpsertAgentRequest_Deserialize),
		AGENT_CALL_OPTS,
	);
	return res.agent as AgentDescriptor;
}

export async function ensureCatalogAgent(
	templateId: string,
	setDefault = false,
): Promise<AgentDescriptor> {
	const res = await callCommand(
		() => commands.agentEnsureCatalog(templateId, setDefault),
		AGENT_CALL_OPTS,
	);
	return res.agent as AgentDescriptor;
}

export async function removeAgent(id: string): Promise<void> {
	await callCommand(() => commands.agentRemoveAgent(id), AGENT_CALL_OPTS);
}

export async function setDefaultAgent(
	id: string | null,
): Promise<AgentListResponse> {
	return (await callCommand(
		() => commands.agentSetDefault(id),
		AGENT_CALL_OPTS,
	)) as AgentListResponse;
}

/** Persist optional ACP User-Agent override for Codex / mid-station affinity. */
export async function setAgentUserAgent(
	userAgent: string,
	userAgentProviderIds = "",
): Promise<{ userAgent: string; userAgentProviderIds: string }> {
	return callCommand(
		() => commands.agentSetUserAgent(userAgent, userAgentProviderIds),
		AGENT_CALL_OPTS,
	);
}

export async function probeAgent(id: string): Promise<ProbeResult> {
	return (await callCommand(
		() => commands.agentProbe(id),
		AGENT_CALL_OPTS,
	)) as ProbeResult;
}

export async function probeCatalogAgent(
	templateId: string,
): Promise<ProbeResult> {
	return (await callCommand(
		() => commands.agentProbeCatalog(templateId),
		AGENT_CALL_OPTS,
	)) as ProbeResult;
}

/** Open a trusted template-owned CLI login command in a confirm-to-run terminal. */
export async function openAgentLoginTerminal(
	templateId: string,
): Promise<void> {
	await callCommand(
		() => commands.doctorOpenAgentLoginTerminal(templateId),
		AGENT_CALL_OPTS,
	);
}

/** Open the installed Agent's interactive host CLI in a confirm-to-run terminal. */
export async function openAgentCliTerminal(templateId: string): Promise<void> {
	await callCommand(
		() => commands.doctorOpenAgentCliTerminal(templateId),
		AGENT_CALL_OPTS,
	);
}

/** Open Dsh's ACP profile patch (`profiles/acp/cordis.patch.yml`). */
export async function openDshAcpConfig(): Promise<void> {
	await callCommand(() => commands.doctorOpenDshAcpConfig(), AGENT_CALL_OPTS);
}

export type ToolLifecycleAction = "install" | "update" | "uninstall";

/**
 * Silently install, update or uninstall a catalog Agent CLI (and ACP adapter
 * when needed). Host only allows known templates — no free-form shell from the
 * UI. Uninstall also removes the registry entry on success.
 */
export async function runToolLifecycle(
	templateId: string,
	action: ToolLifecycleAction,
	taskId?: string,
): Promise<void> {
	await callCommand(
		() => commands.agentRunToolLifecycle(templateId, action, taskId ?? null),
		AGENT_CALL_OPTS,
	);
}

export type UninstallScope = "agent" | "acp" | "all";

export type UninstallScopeInfo = {
	/** Complete `npm uninstall` commands (best-effort), mirroring install. */
	npmCommands: string[];
	/** Agentero-managed directories to delete (e.g. dsh launcher, kimi code). */
	dirs: string[];
};

export type UninstallInfo = {
	/** Host CLI / main binary uninstall payload. */
	agent: UninstallScopeInfo;
	/** ACP adapter uninstall payload. */
	acp: UninstallScopeInfo;
};

/** What a silent uninstall of this template would remove; null if unsupported. */
export async function toolUninstallInfo(
	templateId: string,
): Promise<UninstallInfo | null> {
	return callCommand(
		() => commands.agentToolUninstallInfo(templateId),
		AGENT_CALL_OPTS,
	);
}

/**
 * Silently uninstall a catalog Agent CLI, its ACP adapter, or both. Host only
 * allows known templates — no free-form shell from the UI.
 */
export async function runPartialUninstall(
	templateId: string,
	scope: UninstallScope,
	taskId?: string,
): Promise<void> {
	await callCommand(
		() => commands.agentRunPartialUninstall(templateId, scope, taskId ?? null),
		AGENT_CALL_OPTS,
	);
}

/**
 * Explicit model picks from this webview that the next ACP warm / turn must
 * apply even when the adapter reports the same model as current. Claude ACP
 * reports `currentModelId` from its own model settings while Claude Code runs
 * `settings.env.ANTHROPIC_MODEL`, so the reported current can disagree with the
 * model actually in effect; skipping the "redundant" `set_config_option` then
 * leaves the UI showing a model the process never switched to (Fix #1087).
 * One-shot per agent: consumed by the matching warm / turn. Per-webview only
 * (module state, survives re-renders, not reloads).
 */
const pendingModelPicks = new Map<string, string>();

/** Record that the user explicitly picked `modelId` for `agentId`. */
export function markModelPicked(agentId: string, modelId: string): void {
	const agent = agentId.trim();
	const model = modelId.trim();
	if (!agent || !model) return;
	pendingModelPicks.set(agent, model);
}

/**
 * Consume the pending explicit pick. Returns true only when the turn targets
 * exactly the picked agent + model, and clears it so later turns go back to the
 * normal "skip when already current" path. A non-matching turn leaves the pick
 * pending for the turn that actually uses it.
 */
export function takeModelPickForce(
	agentId: string | null | undefined,
	modelId: string | null | undefined,
): boolean {
	const agent = agentId?.trim();
	const model = modelId?.trim();
	if (!agent || !model) return false;
	if (pendingModelPicks.get(agent) !== model) return false;
	pendingModelPicks.delete(agent);
	return true;
}

export async function runOnce(request: {
	agentId?: string;
	/** Durable provider conversation id; Codex uses its native thread id. */
	sessionId?: string;
	prompt: string;
	isAcpCommand?: boolean;
	/** Multimodal crops for ACP Image content blocks */
	images?: PromptImage[];
	vaultPath?: string;
	workflow?: string;
	target?: string;
	/** ACP model config value id (from agent:models). */
	modelId?: string;
	/**
	 * Re-apply `modelId` even when the adapter reports it as the current model,
	 * so an explicit pick is never deduplicated away.
	 */
	forceModel?: boolean;
	/** Collaboration mode id (from agent:collaboration), e.g. default / plan. */
	collaborationModeId?: string;
	/** ACP reasoning-effort value id (from agent:effort). */
	reasoningEffort?: string;
	/** Resolve the highest supported effort after session setup, unless explicitly chosen. */
	preferHighestReasoningEffort?: boolean;
	/** ACP fast-mode preference (from agent:fast-mode). */
	fastMode?: boolean;
	/** Local SKILL.md identifiers selected through the composer. */
	skillIds?: string[];
	/** ACP permission handling: "restricted" | "ask" | "auto" (from settings). */
	permissionMode?: string;
	/**
	 * Force the language of the agent response and any generated notes.
	 * When omitted, runOnce falls back to the global `aiResponseLanguage`
	 * setting; `"auto"` (or omitting) sends no directive.
	 */
	responseLanguage?: string;
	/**
	 * User preference instructions injected into the prompt envelope.
	 * When omitted, runOnce falls back to `agentPersonalPrompt` settings;
	 * empty / whitespace-only is not sent.
	 */
	personalPrompt?: string;
	/**
	 * When true, Codex thread is not indexed into Agent chat history
	 * (paper-reader and other non-composer workflows).
	 */
	hideFromChatHistory?: boolean;
	/**
	 * Vault anchors for this turn. The host resolver adds the minimum evidence
	 * and, on a local session, the session-scoped context tools.
	 */
	context?: ContextRequest;
	/**
	 * Earlier turns to insert only if the host refuses to resume the session.
	 * Omit when `prompt` already starts with that transcript.
	 */
	resumeTranscript?: string;
}): Promise<RunOnceAccepted> {
	const { responseLanguage, personalPrompt } =
		resolvePromptPreferences(request);
	void import("@/lib/activity").then(({ track }) => {
		track("agent.run", {
			path: request.target,
			extra: {
				workflow: request.workflow ?? "free",
				skillCount: request.skillIds?.length ?? 0,
			},
		});
	});
	return callCommand(
		() =>
			commands.agentRunOnce({
				agentId: request.agentId,
				sessionId: request.sessionId,
				prompt: request.prompt,
				isAcpCommand: request.isAcpCommand ?? false,
				images: request.images ?? [],
				vaultPath: request.vaultPath,
				workflow: request.workflow,
				target: request.target,
				modelId: request.modelId,
				forceModel: request.forceModel ?? false,
				collaborationModeId: request.collaborationModeId,
				reasoningEffort: request.reasoningEffort,
				preferHighestReasoningEffort:
					request.preferHighestReasoningEffort ?? false,
				fastMode: request.fastMode,
				skillIds: request.skillIds ?? [],
				permissionMode: request.permissionMode,
				responseLanguage,
				personalPrompt,
				hideFromChatHistory: request.hideFromChatHistory ?? false,
				context: request.context,
				resumeTranscript: request.resumeTranscript,
			}),
		AGENT_CALL_OPTS,
	);
}

/** List ACP sessions for an agent via `session/list`. */
export async function listSessions(request: {
	agentId?: string;
	vaultPath?: string;
	cursor?: string;
}): Promise<AcpListSessionsResult> {
	return (await callCommand(
		() =>
			commands.agentListSessions(
				request.agentId ?? null,
				request.vaultPath ?? null,
				request.cursor ?? null,
			),
		AGENT_CALL_OPTS,
	)) as AcpListSessionsResult;
}

/** Resolve response language and personal prompt from request or global settings. */
function resolvePromptPreferences(request: {
	responseLanguage?: string;
	personalPrompt?: string;
}): {
	responseLanguage: string | undefined;
	personalPrompt: string | undefined;
} {
	const settings = loadSettings();
	const language = request.responseLanguage ?? settings.aiResponseLanguage;
	const responseLanguage =
		language && language !== "auto" ? language : undefined;
	const personalRaw = request.personalPrompt ?? settings.agentPersonalPrompt;
	const personalPrompt = personalRaw?.trim() ? personalRaw.trim() : undefined;
	return { responseLanguage, personalPrompt };
}

/** Fork an ACP session natively when supported by the agent. */
export async function forkSession(request: {
	agentId?: string;
	sessionId: string;
	vaultPath?: string;
	/** User messages through the first excluded turn, for cursor validation. */
	beforeUser?: string[];
	responseLanguage?: string;
	personalPrompt?: string;
}): Promise<AcpForkSessionResult> {
	const { responseLanguage, personalPrompt } =
		resolvePromptPreferences(request);
	return (await callCommand(
		() =>
			commands.agentForkSession(
				request.agentId ?? null,
				request.sessionId,
				request.vaultPath ?? null,
				request.beforeUser ?? null,
				responseLanguage ?? null,
				personalPrompt ?? null,
			),
		AGENT_CALL_OPTS,
	)) as AcpForkSessionResult;
}

/**
 * Remove one session from history.
 *
 * The host always hides the id from later lists. `deletedOnAgent` is true
 * only when the agent accepted `session/delete`. `agentError` means that
 * call failed and the agent's own copy may remain.
 */
export async function deleteSession(request: {
	agentId?: string;
	sessionId: string;
	vaultPath?: string;
}): Promise<AcpDeleteSessionResult> {
	return (await callCommand(
		() =>
			commands.agentDeleteSession(
				request.agentId ?? null,
				request.sessionId,
				request.vaultPath ?? null,
			),
		AGENT_CALL_OPTS,
	)) as AcpDeleteSessionResult;
}

const pendingSessionLoads = new Map<string, Promise<AcpLoadSessionResult>>();

/** Load ACP history, sharing an in-flight replay with other readers. */
export function loadSession(request: {
	agentId?: string;
	sessionId: string;
	vaultPath?: string;
}): Promise<AcpLoadSessionResult> {
	const agentId = request.agentId ?? null;
	const vaultPath = request.vaultPath ?? null;
	const key = JSON.stringify([vaultPath, agentId, request.sessionId]);
	const running = pendingSessionLoads.get(key);
	if (running) return running;
	const pending = (
		callCommand(
			() => commands.agentLoadSession(agentId, request.sessionId, vaultPath),
			AGENT_CALL_OPTS,
		) as Promise<AcpLoadSessionResult>
	).finally(() => pendingSessionLoads.delete(key));
	pendingSessionLoads.set(key, pending);
	return pending;
}

/** Request cooperative cancellation of the active ACP session. */
export async function cancelAgentRun(sessionId: string): Promise<void> {
	await callCommand(() => commands.agentCancelRun(sessionId), AGENT_CALL_OPTS);
}

export type AgentSteerOutcome = "injected" | "promptRequired" | "failed";

/** Deliver a mid-turn steer message to the active ACP session. */
export async function steerAgentRun(
	sessionId: string,
	prompt: string,
): Promise<AgentSteerOutcome> {
	return (await callCommand(
		() => commands.agentSteerRun(sessionId, prompt),
		AGENT_CALL_OPTS,
	)) as AgentSteerOutcome;
}

/** Answer a pending ACP permission request (ask mode). `optionId = null` cancels. */
export async function respondPermission(
	requestId: string,
	optionId: string | null,
): Promise<void> {
	await callCommand(
		() => commands.agentRespondPermission({ requestId, optionId }),
		AGENT_CALL_OPTS,
	);
}

/** Answer a pending ACP form elicitation. */
export async function respondElicitation(request: {
	requestId: string;
	action: "accept" | "decline" | "cancel";
	content?: Record<string, string | string[]>;
}): Promise<void> {
	await callCommand(
		() =>
			commands.agentRespondElicitation({
				requestId: request.requestId,
				action: request.action,
				content: request.content ?? null,
			}),
		AGENT_CALL_OPTS,
	);
}

/** Answer a pending Grok `_x.ai/ask_user_question` extension request. */
export async function respondAskUser(request: {
	requestId: string;
	action: "accept" | "cancel";
	answers?: string[];
}): Promise<void> {
	await callCommand(
		() =>
			commands.agentRespondAskUser({
				requestId: request.requestId,
				action: request.action,
				answers: request.answers ?? null,
			}),
		AGENT_CALL_OPTS,
	);
}

export type WarmResult = {
	agentId: string;
	ok: boolean;
	models?: AgentModelsEvent | null;
	collaboration?: AgentCollaborationEvent | null;
	commands?: AgentCommand[] | null;
	usageUsed?: number | null;
	usageSize?: number | null;
	error?: string | null;
};

/**
 * Pi's effective project-trust state for a local Vault.
 *
 * Pi runs headless under `pi-acp`, so `defaultProjectTrust: "ask"` resolves to
 * untrusted and project skills are skipped. The Host mirrors Pi's lookup order
 * instead of guessing.
 */
export async function piProjectTrustStatus(
	agentId: string,
	vaultPath: string,
): Promise<PiProjectTrustStatus> {
	return callCommand(
		() => commands.agentPiProjectTrustStatus(agentId, vaultPath),
		AGENT_CALL_OPTS,
	);
}

/**
 * Explicitly trust this Vault for Pi. The Host merges the Vault entry into
 * `~/.pi/agent/trust.json` and discards the agent's warm connection so the next
 * session loads project resources.
 */
export async function grantPiProjectTrust(
	agentId: string,
	vaultPath: string,
): Promise<PiProjectTrustStatus> {
	return callCommand(
		() => commands.agentPiProjectTrustGrant(agentId, vaultPath),
		AGENT_CALL_OPTS,
	);
}

/** Start ACP in the background (no prompt) to prefetch models / usage for Chat UI. */
export async function warmAgent(request: {
	agentId?: string;
	vaultPath?: string;
	modelId?: string;
	/** Re-apply `modelId` even when the adapter reports it as current. */
	forceModel?: boolean;
	collaborationModeId?: string;
	workflow?: string;
	responseLanguage?: string;
	personalPrompt?: string;
}): Promise<WarmResult> {
	const { responseLanguage, personalPrompt } =
		resolvePromptPreferences(request);
	return callCommand(
		() =>
			commands.agentWarm({
				agentId: request.agentId,
				vaultPath: request.vaultPath,
				modelId: request.modelId,
				forceModel: request.forceModel ?? false,
				collaborationModeId: request.collaborationModeId,
				workflow: request.workflow,
				responseLanguage,
				personalPrompt,
			}),
		AGENT_CALL_OPTS,
	);
}

/** Resolve an inline citation link to PDF page/bbox coordinates. */
export async function resolvePdfCitation(
	vaultPath: string,
	source: string,
): Promise<CitationTarget> {
	return (await callCommand(
		() => commands.agentResolveCitation(vaultPath, source),
		AGENT_CALL_OPTS,
	)) as CitationTarget;
}

function listenAgentWindowEvent<T>(
	event: ScopableTypedEventBinding<T>,
	handler: (payload: T) => void,
): Promise<UnlistenFn> {
	const off = listenWindowEventSafe(event, handler);
	return off.ready.then(() => off);
}

export function listenAgentStream(
	handler: (e: AgentStreamEvent) => void,
): Promise<UnlistenFn> {
	return listenAgentWindowEvent(events.agentStream, handler);
}

export function listenAgentCompleted(
	handler: (e: AgentResultPayload) => void,
): Promise<UnlistenFn> {
	return listenAgentWindowEvent(events.agentCompleted, handler);
}

export function listenAgentFailed(
	handler: (e: AgentFailedEvent) => void,
): Promise<UnlistenFn> {
	return listenAgentWindowEvent(events.agentFailed, handler);
}

export function listenAgentStatus(
	handler: (e: AgentStatusEvent) => void,
): Promise<UnlistenFn> {
	return listenAgentWindowEvent(events.agentStatus, (payload) =>
		handler(payload as AgentStatusEvent),
	);
}

export function listenAgentTool(
	handler: (e: AgentToolEvent) => void,
): Promise<UnlistenFn> {
	return listenAgentWindowEvent(events.agentTool, handler);
}

export function listenAgentPlan(
	handler: (e: AgentPlanEvent) => void,
): Promise<UnlistenFn> {
	return listenAgentWindowEvent(events.agentPlan, handler);
}

export function listenAgentUsage(
	handler: (e: AgentUsageEvent) => void,
): Promise<UnlistenFn> {
	return listenAgentWindowEvent(events.agentUsage, handler);
}

export function listenAgentSessionInfo(
	handler: (e: AgentSessionInfoEvent) => void,
): Promise<UnlistenFn> {
	return listenAgentWindowEvent(events.agentSessionInfo, handler);
}

export function listenAgentCommands(
	handler: (e: AgentCommandsEvent) => void,
): Promise<UnlistenFn> {
	return listenAgentWindowEvent(events.agentCommands, handler);
}

export function listenAgentModels(
	handler: (e: AgentModelsEvent) => void,
): Promise<UnlistenFn> {
	return listenAgentWindowEvent(events.agentModels, handler);
}

export function listenAgentEffort(
	handler: (e: AgentEffortEvent) => void,
): Promise<UnlistenFn> {
	return listenAgentWindowEvent(events.agentEffort, handler);
}

export function listenAgentFastMode(
	handler: (e: AgentFastModeEvent) => void,
): Promise<UnlistenFn> {
	return listenAgentWindowEvent(events.agentFastMode, handler);
}

export function listenAgentCollaboration(
	handler: (e: AgentCollaborationEvent) => void,
): Promise<UnlistenFn> {
	return listenAgentWindowEvent(events.agentCollaboration, handler);
}

export type WaitForAgentTerminalOptions<
	TAccepted extends { sessionId: string },
> = {
	onAccepted?: (accepted: TAccepted) => void;
	onPlan?: (event: AgentPlanEvent) => void;
	onTool?: (event: AgentToolEvent) => void;
	fallbackError?: string;
	signal?: AbortSignal;
	abortedError?: string;
};

/**
 * Subscribe to `agent:completed` / `agent:failed` (and optional plan/tool
 * progress) BEFORE invoking `start()`, buffering any terminal event that races
 * ahead of `start()` resolving. Guarantees zero missed terminal events and
 * deterministic listener cleanup on every exit path.
 */
export async function waitForAgentTerminal<
	TAccepted extends { sessionId: string },
>(
	start: () => Promise<TAccepted>,
	options: WaitForAgentTerminalOptions<TAccepted> = {},
): Promise<{ accepted: TAccepted; result: AgentResultPayload }> {
	const {
		onAccepted,
		onPlan,
		onTool,
		fallbackError = "Agent run failed",
		signal,
		abortedError = "Cancelled",
	} = options;
	if (signal?.aborted) {
		throw new Error(abortedError);
	}

	let sessionId: string | null = null;
	let acceptedValue: TAccepted | null = null;
	let settled = false;
	const earlyCompleted: AgentResultPayload[] = [];
	const earlyFailed: AgentFailedEvent[] = [];
	let unsubs: Array<() => void> = [];
	let resolvePromise!: (value: {
		accepted: TAccepted;
		result: AgentResultPayload;
	}) => void;
	let rejectPromise!: (reason: Error) => void;

	const cleanup = () => {
		if (signal) {
			signal.removeEventListener("abort", onAbort);
		}
		const current = unsubs;
		unsubs = [];
		for (const unsub of current) {
			try {
				unsub();
			} catch {
				// ignore listener disposal errors
			}
		}
	};

	const finishOk = (result: AgentResultPayload) => {
		if (settled || !acceptedValue) return;
		settled = true;
		cleanup();
		resolvePromise({ accepted: acceptedValue, result });
	};

	const finishErr = (error: string | Error) => {
		if (settled) return;
		settled = true;
		cleanup();
		rejectPromise(error instanceof Error ? error : new Error(error));
	};

	const onAbort = () => {
		finishErr(abortedError);
	};

	const terminalPromise = new Promise<{
		accepted: TAccepted;
		result: AgentResultPayload;
	}>((resolve, reject) => {
		resolvePromise = resolve;
		rejectPromise = reject;
	});

	if (signal) {
		signal.addEventListener("abort", onAbort, { once: true });
	}

	const subscribeTasks: Array<Promise<UnlistenFn>> = [
		listenAgentCompleted((ev) => {
			if (settled) return;
			if (sessionId === null) {
				earlyCompleted.push(ev);
				return;
			}
			if (ev.sessionId !== sessionId) return;
			finishOk(ev);
		}),
		listenAgentFailed((ev) => {
			if (settled) return;
			if (sessionId === null) {
				earlyFailed.push(ev);
				return;
			}
			if (ev.sessionId !== sessionId) return;
			finishErr(ev.error || fallbackError);
		}),
	];
	if (onPlan) {
		subscribeTasks.push(
			listenAgentPlan((ev) => {
				if (settled || !sessionId || ev.sessionId !== sessionId) return;
				onPlan(ev);
			}),
		);
	}
	if (onTool) {
		subscribeTasks.push(
			listenAgentTool((ev) => {
				if (settled || !sessionId || ev.sessionId !== sessionId) return;
				onTool(ev);
			}),
		);
	}

	try {
		unsubs = await Promise.all(subscribeTasks);
	} catch (error) {
		cleanup();
		throw error;
	}

	if (settled) {
		cleanup();
		return terminalPromise;
	}

	let accepted: TAccepted;
	try {
		accepted = await start();
	} catch (error) {
		cleanup();
		throw error;
	}

	acceptedValue = accepted;
	sessionId = accepted.sessionId;
	onAccepted?.(accepted);

	const earlyFail = earlyFailed.find((ev) => ev.sessionId === sessionId);
	if (earlyFail) {
		finishErr(earlyFail.error || fallbackError);
		return terminalPromise;
	}
	const earlyOk = earlyCompleted.find((ev) => ev.sessionId === sessionId);
	if (earlyOk) {
		finishOk(earlyOk);
		return terminalPromise;
	}
	earlyCompleted.length = 0;
	earlyFailed.length = 0;

	return terminalPromise;
}

const MODEL_PREF_KEY = STORAGE_KEYS.agentModelPreference;

/** Persist last chosen model id per agent. */
export function loadModelPref(agentId: string | null): string | null {
	if (!agentId) return null;
	const map = readJsonStorage<Record<string, string>>(MODEL_PREF_KEY, {});
	return typeof map[agentId] === "string" ? map[agentId] : null;
}

export function saveModelPref(agentId: string, modelId: string): void {
	const map = readJsonStorage<Record<string, string>>(MODEL_PREF_KEY, {});
	map[agentId] = modelId;
	writeJsonStorage(MODEL_PREF_KEY, map);
}

export function clearModelPref(agentId: string): void {
	const map = readJsonStorage<Record<string, string>>(MODEL_PREF_KEY, {});
	if (!(agentId in map)) return;
	delete map[agentId];
	writeJsonStorage(MODEL_PREF_KEY, map);
}

const COLLABORATION_PREF_KEY = STORAGE_KEYS.agentCollaborationPreference;
const COLLABORATION_CATALOG_KEY = STORAGE_KEYS.agentCollaborationCatalog;

export type CachedCollaborationCatalog = {
	configId: string;
	currentId: string;
	modes: AgentModeChoice[];
};

/** Cached collaboration mode choices per agent. */
export function loadCollaborationCatalog(
	agentId: string | null,
): CachedCollaborationCatalog | null {
	if (!agentId) return null;
	const map = readJsonStorage<Record<string, CachedCollaborationCatalog>>(
		COLLABORATION_CATALOG_KEY,
		{},
	);
	return map[agentId] ?? null;
}

export function saveCollaborationCatalog(
	agentId: string,
	catalog: CachedCollaborationCatalog,
): void {
	const map = readJsonStorage<Record<string, CachedCollaborationCatalog>>(
		COLLABORATION_CATALOG_KEY,
		{},
	);
	map[agentId] = catalog;
	writeJsonStorage(COLLABORATION_CATALOG_KEY, map);
}

/** Persist last chosen collaboration mode (default / plan) per agent. */
export function loadCollaborationPref(agentId: string | null): string | null {
	if (!agentId) return null;
	const map = readJsonStorage<Record<string, string>>(
		COLLABORATION_PREF_KEY,
		{},
	);
	return typeof map[agentId] === "string" ? map[agentId] : null;
}

export function saveCollaborationPref(
	agentId: string,
	collaborationModeId: string,
): void {
	const map = readJsonStorage<Record<string, string>>(
		COLLABORATION_PREF_KEY,
		{},
	);
	map[agentId] = collaborationModeId;
	writeJsonStorage(COLLABORATION_PREF_KEY, map);
}

const MODEL_FAVORITES_KEY = STORAGE_KEYS.agentModelFavorites;

/** Per-agent ordered list of favorited model ids. */
export function loadModelFavorites(agentId: string | null): string[] {
	if (!agentId) return [];
	const map = readJsonStorage<Record<string, string[]>>(
		MODEL_FAVORITES_KEY,
		{},
	);
	const list = map[agentId];
	return Array.isArray(list) ? list.filter((x) => typeof x === "string") : [];
}

export function saveModelFavorites(agentId: string, ids: string[]): void {
	const map = readJsonStorage<Record<string, string[]>>(
		MODEL_FAVORITES_KEY,
		{},
	);
	map[agentId] = ids;
	writeJsonStorage(MODEL_FAVORITES_KEY, map);
}

const MODEL_CATALOG_KEY = STORAGE_KEYS.agentModelCatalog;

export type CachedModelCatalog = {
	configId: string;
	currentId: string;
	models: AgentModelChoice[];
};

export function loadModelCatalog(
	agentId: string | null,
): CachedModelCatalog | null {
	if (!agentId) return null;
	const map = readJsonStorage<Record<string, CachedModelCatalog>>(
		MODEL_CATALOG_KEY,
		{},
	);
	return map[agentId] ?? null;
}

export function saveModelCatalog(
	agentId: string,
	catalog: CachedModelCatalog,
): void {
	const map = readJsonStorage<Record<string, CachedModelCatalog>>(
		MODEL_CATALOG_KEY,
		{},
	);
	map[agentId] = catalog;
	writeJsonStorage(MODEL_CATALOG_KEY, map);
}

export function clearModelCatalog(agentId: string): void {
	const map = readJsonStorage<Record<string, CachedModelCatalog>>(
		MODEL_CATALOG_KEY,
		{},
	);
	if (!(agentId in map)) return;
	delete map[agentId];
	writeJsonStorage(MODEL_CATALOG_KEY, map);
}

const ACP_COMMANDS_KEY = STORAGE_KEYS.agentAcpCommands;

/** Cached ACP slash commands per agent so `/` populates before warm finishes. */
export function loadCachedAcpCommands(agentId: string | null): AcpCommand[] {
	if (!agentId) return [];
	const map = readJsonStorage<Record<string, AcpCommand[]>>(
		ACP_COMMANDS_KEY,
		{},
	);
	const list = map[agentId];
	if (!Array.isArray(list)) return [];
	return list.filter(
		(item): item is AcpCommand =>
			Boolean(item) &&
			typeof item === "object" &&
			typeof item.id === "string" &&
			typeof item.name === "string" &&
			(item.prefix === "/" || item.prefix === "$") &&
			typeof item.title === "string" &&
			typeof item.description === "string",
	);
}

export function saveCachedAcpCommands(
	agentId: string,
	commands: AcpCommand[],
): void {
	if (!agentId) return;
	const map = readJsonStorage<Record<string, AcpCommand[]>>(
		ACP_COMMANDS_KEY,
		{},
	);
	map[agentId] = commands;
	writeJsonStorage(ACP_COMMANDS_KEY, map);
}

export function isAgentAuthFailure(error?: string | null): boolean {
	if (!error) return false;
	return /invalid_grant|failed to authenticate|authentication failed|not authenticated|login required|unauthenticated|authentication required|authrequired|not logged in/i.test(
		error,
	);
}

export function acpStatusLabel(
	status: CatalogAcpStatus,
	error?: string | null,
): string {
	switch (status) {
		case "ready":
			return i18n.t("agent:acpStatus.ready");
		case "failed":
			if (isAgentAuthFailure(error)) {
				return i18n.t("agent:acpStatus.notLoggedIn");
			}
			return i18n.t("agent:acpStatus.failed");
		case "not-probed":
			return i18n.t("agent:acpStatus.notProbed");
		case "missing":
			return i18n.t("agent:acpStatus.notInstalled");
	}
}
