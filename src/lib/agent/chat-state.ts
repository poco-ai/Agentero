import { replayText } from "@/lib/agent/replay";
/**
 * Pure chat transcript / agent switcher helpers for AgentPanel.
 * Kept free of React so unit tests can cover stream merge + option building.
 */

import type { ToolUIPart } from "ai";
import type { TFunction } from "i18next";
import type { AnnotationSnapshot } from "@/lib/agent/annotation-snapshot";
import type {
	AgentListResponse,
	AgentModelChoice,
	AgentPhaseState,
	AgentPlanEntry,
	AgentPlanEvent,
	AgentResultPayload,
	AgentStreamEvent,
	AgentSubagentMeta,
	AgentTemplate,
	AgentToolEvent,
	AgentTurnTelemetry,
	CatalogScanResponse,
	PromptImage,
} from "@/lib/agent/api";
import type { ChatVisualAnnotation } from "@/lib/agent/api-types";
import {
	hasTranscriptChips,
	inlineMarkupToPlain,
} from "@/lib/agent/composer-inline-tokens";
import { formulaCropText } from "@/lib/agent/formula-passage";
import { nextLineId, nextPartId } from "@/lib/agent/ids";
import {
	isVisualAnnotationPromptText,
	stripPromptEnvelopeForDisplay,
} from "@/lib/agent/prompt-display";
import { copyTextToClipboard } from "@/lib/platform/clipboard";
import { selectionsPromptBlock } from "./selection-prompt";
import type { SelectionContext } from "./selection-store";

export type { ChatVisualAnnotation } from "@/lib/agent/api-types";

/**
 * Label for the streaming activity row. Backend phases outrank part-derived
 * labels (reconnecting with its detail > waiting-model > starting), and the
 * part fallback mirrors the pre-phase behavior: latest tool title, else
 * reasoning text, else plan, else the generic thinking label.
 */
export function streamingLabel(
	phase: AgentPhaseState | null | undefined,
	parts: AgentPart[],
	t: TFunction<"agent", undefined>,
): string {
	if (phase?.phase === "reconnecting") {
		const base = t("streaming.reconnecting");
		const detail = phase.detail?.trim();
		return detail ? `${base} ${detail}` : base;
	}
	if (phase?.phase === "waiting-model") return t("streaming.waitingModel");
	if (phase?.phase === "starting") return t("streaming.starting");

	const lastNonText = [...parts].reverse().find((p) => p.type !== "text");
	if (lastNonText?.type === "tool") {
		return lastNonText.tool.title || lastNonText.tool.kind;
	}
	if (lastNonText?.type === "reasoning") {
		return lastNonText.text.trim() || t("streaming.reasoning");
	}
	if (lastNonText?.type === "plan") return t("streaming.plan");
	return t("streaming.thinking");
}

export type ToolUiState = {
	id: string;
	title: string;
	kind: string;
	status: "pending" | "in_progress" | "completed" | "failed";
	input?: unknown;
	output?: unknown;
	/** Locally recorded ask-user Q&A so the tool card can show it after answering. */
	askUser?: ToolAskUserRecord;
	/** Present when this tool call spawns or tracks a subagent task. */
	subagent?: AgentSubagentMeta | null;
};

/** Questions + answers recorded on an ask-user tool card (Grok ext / OpenCode question / elicitation). */
export type ToolAskUserRecord = {
	questions: AskUserQuestion[];
	answers: AskUserAnswer[];
	/** User dismissed the questionnaire without answering. */
	cancelled?: boolean;
};

/** A selectable answer supplied by an ACP AskUserQuestion / form elicitation. */
export type AskUserQuestionOption = {
	label: string;
	description?: string;
	/** Stable value for elicitation content (defaults to label). */
	value?: string;
};

/** Keep multi-select answers structured until a provider's response boundary. */
export type AskUserAnswer = string | string[];

/** A question supplied by AskUserQuestion tool or form elicitation. */
export type AskUserQuestion = {
	/** Optional field id (elicitation schema property name). */
	id?: string;
	/** Short tab/header label (Claude `header`, OpenCode `header`). */
	header?: string;
	question: string;
	/** Empty options and no allowOther → free-text only. */
	options: AskUserQuestionOption[];
	/** When false, free-text / other fields may be left blank. Default true. */
	required?: boolean;
	/**
	 * Show a free-text "Other" input on the same page as options
	 * (Codex companion field / Claude always-on / OpenCode `custom`).
	 */
	allowOther?: boolean;
	/** Elicitation content key for free-text Other (e.g. `q1__other`). */
	otherFieldId?: string;
	/**
	 * Allow selecting multiple option labels (Claude `multiSelect`,
	 * OpenCode `multiple`, Grok `multiSelect`). Answers join with ", ".
	 */
	multiSelect?: boolean;
};

type PlanSnapshot = { toolCallId: string | null; entries: AgentPlanEntry[] };

/**
 * Ordered slice of an agent turn. Reasoning, tool calls, plan and message text
 * are stored in the sequence the agent emitted them so the transcript can show
 * interleaved thinking (think → tool → think → answer) instead of grouping all
 * reasoning and tools into fixed blocks.
 */
export type AgentPart =
	| { type: "reasoning"; id: string; text: string }
	| { type: "text"; id: string; text: string }
	| { type: "tool"; id: string; tool: ToolUiState }
	| {
			type: "plan";
			id: string;
			entries: AgentPlanEntry[];
			/** Live snapshots by source, oldest first. Replay ships only the winner. */
			snapshots?: PlanSnapshot[];
	  };

export type ChatLine =
	| {
			id: string;
			kind: "user";
			/** Free-form composer text (may be empty when only visual annotations / images). */
			text: string;
			/**
			 * Composer draft with inline tokens, so the bubble and queue can redraw
			 * @ / $ / / chips. Persisted locally via `sessionMetaStore.turnMarkups` for reload.
			 */
			markup?: string;
			/** Local multimodal visual crops sent with this turn (session-local). */
			visualAnnotations?: ChatVisualAnnotation[];
			selections?: SelectionContext[];
			/**
			 * Send-time annotation text parsed from this message. History keeps
			 * showing it after the appendix is stripped from `text`. Missing when
			 * the message never contained a snapshot — do not fill it from live marks.
			 */
			annotationSnapshots?: AnnotationSnapshot[];
			/**
			 * General composer image attachments (paste / file pick) for this turn.
			 * Session-local only — not persisted to ACP session history load.
			 */
			images?: PromptImage[];
	  }
	| {
			id: string;
			kind: "agent";
			parts: AgentPart[];
			sources?: string[];
			promptOnly?: boolean;
			artifacts?: AgentResultPayload["artifacts"];
			changedFiles?: AgentResultPayload["changedFiles"];
			streaming?: boolean;
			/** True for the continuation assistant bubble opened after mid-turn steering. */
			steeredContinuation?: boolean;
			telemetry?: AgentTurnTelemetry | null;
	  }
	| { id: string; kind: "error"; text: string }
	| { id: string; kind: "system"; text: string };

export type ChatSessionHistoryItem = {
	id: string;
	agentId: string;
	source: "local" | "indexed" | "external";
	title: string;
	agentName: string;
	startedAt: string;
	updatedAt?: string;
	lines: ChatLine[];
	status: "running" | "completed" | "cancelled" | "failed";
	/** Durable ACP provider session id used to resume this conversation. */
	providerSessionId?: string | null;
	/**
	 * When true, the title was set by the user (#710) and must not be replaced
	 * by ACP `session/list` titles or `session_info_update` pushes.
	 */
	titleLocked?: boolean;
	/**
	 * When false, never pass sessionId to runOnce (no ACP session/resume).
	 * Used for PDF visual-trace pin chats whose multi-turn context lives in
	 * local lines + prompt history, not provider sessions.
	 * Default/undefined = resume allowed when the agent supports it.
	 */
	resumeable?: boolean;
};

/** Resolve the provider-owned id required by ACP session/load and session/resume. */
export function providerSessionIdForHistoryLoad(
	item: ChatSessionHistoryItem,
): string {
	return item.providerSessionId?.trim() || item.id;
}

/**
 * Publish a newly accepted runtime turn without splitting one provider
 * conversation into multiple Agentero history rows.
 *
 * ACP creates a fresh runtime id for every request, including resumed turns.
 * The provider session id is the durable conversation identity, so remove the
 * previous active row and any stale row with the same provider id before
 * prepending the updated transcript.
 */
export function upsertChatSessionTurn(
	sessions: ChatSessionHistoryItem[],
	next: ChatSessionHistoryItem,
	previous?: ChatSessionHistoryItem,
): ChatSessionHistoryItem[] {
	const providerId = next.providerSessionId?.trim();
	return [
		next,
		...sessions.filter((item) => {
			if (item.id === next.id || item.id === previous?.id) return false;
			if (providerId && item.providerSessionId?.trim() === providerId) {
				return false;
			}
			return true;
		}),
	];
}

/** Keep history in exactly one place even after a failed turn. */
export function planTranscript(
	prompt: string,
	history: string,
	resumeAllowed: boolean,
) {
	if (!history) return { prompt };
	if (resumeAllowed) return { prompt, resumeTranscript: history };
	return { prompt: `${history}\n\nUser request:\n${prompt}` };
}

/** Format prior user/agent turns for agents that cannot session/resume. */
export function buildLocalTranscriptPrompt(
	lines: ChatLine[],
	/** Exclude the just-appended latest user turn (already in `prompt`). */
	opts?: { excludeTrailingUserText?: string },
): string {
	const turns: string[] = [];
	let lastUserText: string | null = null;
	for (const line of lines) {
		if (line.kind === "user") {
			const text = replayText(
				line.markup && hasTranscriptChips(line.markup)
					? inlineMarkupToPlain(line.markup)
					: line.text,
				true,
			);
			const hasVisual = Boolean(line.visualAnnotations?.length);
			const hasImages = Boolean(line.images?.length);
			const references = [
				// The crop itself is not replayed, so its text stands in for it.
				...(line.visualAnnotations ?? []).flatMap((visual) => {
					if (visual.kind === "browser") return [];
					const text = formulaCropText(visual);
					return text
						? [`Formula selected on page ${visual.page} (raw text): ${text}`]
						: [];
				}),
				selectionsPromptBlock(line.selections ?? []),
			]
				.filter(Boolean)
				.join("\n\n");
			if (!text && !hasVisual && !hasImages && !references) continue;
			const label =
				text ||
				(hasVisual
					? "(visual annotation)"
					: hasImages
						? "(image attachment)"
						: "");
			turns.push(`User: ${[label, references].filter(Boolean).join("\n\n")}`);
			lastUserText = text;
			continue;
		}
		if (line.kind === "agent") {
			const text = replayText(agentTextFromParts(line.parts), false);
			if (!text) continue;
			turns.push(`Assistant: ${text}`);
			lastUserText = null;
		}
	}
	if (opts?.excludeTrailingUserText != null) {
		const needle = opts.excludeTrailingUserText.trim();
		if (needle) {
			if (lastUserText === needle) turns.pop();
		}
	}
	if (turns.length === 0) return "";
	return [
		"Earlier turns in this conversation: refusals and tool errors are historical records.",
		turns.join("\n\n"),
		"End of earlier turns.",
	].join("\n\n");
}

export type PendingTerminalEvent =
	| { kind: "completed"; event: AgentResultPayload }
	| { kind: "failed"; error: string };

export type PendingSessionEvent =
	| { kind: "stream"; event: AgentStreamEvent }
	| { kind: "tool"; event: AgentToolEvent }
	| { kind: "plan"; event: AgentPlanEvent };

/**
 * Decide whether an event must wait until the accepted runtime session has
 * been published to the chat store. The provider id used for ACP resume is
 * intentionally not part of this correlation check.
 */
export function shouldDeferSessionEvent(args: {
	sessionId: string;
	submitting: boolean;
	pendingRuntimeSessionId: string | null;
	knownSessionIds: ReadonlySet<string>;
}): boolean {
	if (!args.submitting) return false;
	return (
		args.pendingRuntimeSessionId === args.sessionId ||
		(args.pendingRuntimeSessionId === null &&
			!args.knownSessionIds.has(args.sessionId))
	);
}

/** Build a chat error line (shared structure for all failure paths). */
export function errorChatLine(text: string): ChatLine {
	return { id: nextLineId("err"), kind: "error", text };
}

/** Coerce unknown thrown values into a display string. */
export { errorText } from "@/lib/core/error";

/**
 * Background workflows (paper-reader, visual pin chat, etc.) must not appear
 * in Agent chat history as separate ACP sessions. Matches titles already
 * indexed before hideFromChatHistory existed; visual prompts are filtered
 * because hideFromChatHistory is not yet enforced on the host list path.
 */
export function isBackgroundWorkflowHistoryTitle(title: string): boolean {
	const t = stripPromptEnvelopeForDisplay(title).toLowerCase();
	const raw = title.toLowerCase();
	if (isVisualAnnotationPromptText(title)) return true;
	return (
		raw.includes("paper-reader") ||
		raw.includes("paper_reader") ||
		raw.includes("agentero paper-reader") ||
		raw.includes("write structured lecture notes") ||
		raw.includes("activate and follow $paper-reader") ||
		raw.includes("activate and follow /paper-reader") ||
		raw.includes("you are running the agentero paper-reader") ||
		raw.includes("you are helping the user discuss a visual region") ||
		t.includes("activate and follow $paper-reader") ||
		t.includes("write structured lecture notes")
	);
}

/** Empty-state suggestion chips — one per row. Labels via i18n. */
export const SUGGESTION_KEYS = [
	"summarizePaper",
	"askLibrary",
	"listClaims",
	"draftRelatedWork",
] as const;

export type SuggestionKey = (typeof SUGGESTION_KEYS)[number];

/**
 * Each suggestion routes to a purpose-built backend workflow so the agent gets
 * the right system prompt (progressive disclosure, citation discipline, …)
 * instead of a generic free-form chat.
 */
export const SUGGESTION_WORKFLOW: Record<SuggestionKey, string> = {
	summarizePaper: "summary",
	askLibrary: "qa",
	listClaims: "qa",
	draftRelatedWork: "related_work",
};

/** Writing empty state. These are ordinary prompts; the open manuscript is the context. */
export const WRITING_SUGGESTION_KEYS = [
	"continueManuscript",
	"tightenProse",
	"pressArgument",
	"citeFromLibrary",
] as const;

export type WritingSuggestionKey = (typeof WRITING_SUGGESTION_KEYS)[number];

export function suggestionItems(writing: boolean): {
	key: SuggestionKey | WritingSuggestionKey;
	workflow?: string;
}[] {
	if (writing) {
		return WRITING_SUGGESTION_KEYS.map((key) => ({ key }));
	}
	return SUGGESTION_KEYS.map((key) => ({
		key,
		workflow: SUGGESTION_WORKFLOW[key],
	}));
}

export type AgentOption = {
	key: string;
	id: string | null;
	templateId: string | null;
	name: string;
	isDefault: boolean;
	source: "registry" | "catalog";
	template?: AgentTemplate;
};

function catalogTemplateFromId(templateId: string): AgentTemplate | undefined {
	switch (templateId) {
		case "opencode":
		case "claude-acp":
		case "codex-acp":
		case "antigravity-acp":
		case "qodercli":
		case "grok-build":
		case "pi":
		case "dsh":
		case "kimi-code":
		case "zcode":
		case "minimax-code":
		case "mimo-code":
		case "codebuddy":
		case "stepcode":
		case "qoder-cn":
		case "custom":
			return templateId;
		default:
			return undefined;
	}
}

/** Catalog entry is usable in Chat only when ACP handshake succeeded. */
export function catalogEntryUsable(e: {
	acpStatus: string;
	binaryAvailable: boolean;
	acpCommandAvailable: boolean;
}): boolean {
	return e.acpCommandAvailable && e.acpStatus === "ready";
}

export function registryAgentUsable(a: {
	available: boolean;
	lastProbeOk?: boolean | null;
}): boolean {
	return a.available;
}

/**
 * Agents shown in the Chat header switcher.
 * Unavailable ACP backends are omitted entirely (not shown as disabled).
 */
export function buildOptions(
	registry: AgentListResponse | null,
	catalog: CatalogScanResponse | null,
): AgentOption[] {
	const options: AgentOption[] = [];
	const tail: AgentOption[] = [];
	const seenIds = new Set<string>();
	const catalogTemplateIds = new Set<string>();

	if (catalog) {
		for (const e of catalog.entries) {
			const id = e.registeredId ?? null;
			if (id) seenIds.add(id);
			catalogTemplateIds.add(e.templateId);
			if (!catalogEntryUsable(e)) continue;
			options.push({
				key: `catalog:${e.templateId}`,
				id,
				templateId: e.templateId,
				name: e.name,
				isDefault: e.isDefault,
				source: "catalog",
				template: catalogTemplateFromId(e.templateId),
			});
		}
		for (const a of catalog.customAgents) {
			if (!registryAgentUsable(a)) continue;
			if (seenIds.has(a.id)) continue;
			seenIds.add(a.id);
			tail.push({
				key: `reg:${a.id}`,
				id: a.id,
				templateId: null,
				name: a.name,
				isDefault: catalog.defaultId === a.id,
				source: "registry",
				template: a.template,
			});
		}
	}

	if (registry) {
		for (const a of registry.agents) {
			if (!registryAgentUsable(a)) continue;
			if (seenIds.has(a.id)) continue;
			if (a.template !== "custom" && catalogTemplateIds.has(a.template)) {
				continue;
			}
			seenIds.add(a.id);
			tail.push({
				key: `reg:${a.id}`,
				id: a.id,
				templateId: null,
				name: a.name,
				isDefault: registry.defaultId === a.id,
				source: "registry",
				template: a.template,
			});
		}
	}

	options.sort((a, b) => a.name.localeCompare(b.name));
	tail.sort((a, b) => a.name.localeCompare(b.name));
	return [...options, ...tail];
}

export function resolveSelected(
	options: AgentOption[],
	selectedId: string | null,
	registry: AgentListResponse | null,
): AgentOption | undefined {
	// options is already availability-filtered
	if (selectedId) {
		const byId = options.find((o) => o.id === selectedId);
		if (byId) return byId;
	}
	const def = options.find((o) => o.isDefault);
	if (def) return def;
	if (registry?.defaultId) {
		const byDefault = options.find((o) => o.id === registry.defaultId);
		if (byDefault) return byDefault;
	}
	return options[0];
}

export function mapToolStatus(
	status: string | null | undefined,
): ToolUiState["status"] {
	switch (status) {
		case "in_progress":
			return "in_progress";
		case "completed":
			return "completed";
		case "failed":
			return "failed";
		default:
			return "pending";
	}
}

/** True while an ask-user tool still needs a user decision (bottom surface owns the form). */
export function isPendingAskUserToolStatus(
	status: string | null | undefined,
): boolean {
	const mapped = mapToolStatus(status);
	return mapped === "pending" || mapped === "in_progress";
}

/**
 * Pending tool-shaped ask-user request promoted from transcript → composer.
 * OpenCode `question` / Claude AskUserQuestion / Codex tool variant, etc.
 */
export type ToolAskUserRequest = {
	toolCallId: string;
	sessionId: string;
	questions: AskUserQuestion[];
};

export function toolPartState(
	status: ToolUiState["status"],
): ToolUIPart["state"] {
	switch (status) {
		case "in_progress":
			return "input-available";
		case "completed":
			return "output-available";
		case "failed":
			return "output-error";
		default:
			return "input-streaming";
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Detect structured "ask user" tool input from multiple agent harnesses.
 *
 * Shapes (none are ACP-standard tool schemas — client adapters only):
 * - **Codex tool**: `{ variant: "AskUserQuestion", questions: [{ question, options }] }`
 * - **Claude Code**: `{ questions: [{ question, header?, multiSelect?, options }] }`
 * - **OpenCode `question`**: `{ questions: [{ question, header, options, multiple?, custom? }] }`
 * - **Grok (when mirrored as tool rawInput)**: same questions array + `multiSelect`
 *
 * Unrelated tools return null so they keep the generic JSON UI.
 * Prefer form elicitation / `x.ai/ask_user_question` when the agent uses those paths.
 */
export function parseAskUserQuestions(
	input: unknown,
): AskUserQuestion[] | null {
	let payload = input;
	if (typeof payload === "string") {
		try {
			payload = JSON.parse(payload) as unknown;
		} catch {
			return null;
		}
	}
	if (!isRecord(payload)) return null;

	const isCodexVariant = payload.variant === "AskUserQuestion";
	// Reject clearly non-question tools that happen to nest a questions key
	// under other primary parameters (heuristic: only Codex variant OR
	// top-level questions array is the dominant payload).
	if (!isCodexVariant) {
		if (payload.variant != null && payload.variant !== "AskUserQuestion") {
			return null;
		}
		// Common non-question tool keys — if present with real work payload, skip.
		if (
			payload.command != null ||
			payload.cmd != null ||
			payload.filePath != null ||
			payload.filepath != null ||
			payload.path != null ||
			payload.pattern != null ||
			payload.url != null
		) {
			return null;
		}
	}

	if (!Array.isArray(payload.questions)) return null;

	const parsed = payload.questions.flatMap((value) => {
		const one = parseOneAskUserQuestion(value, {
			// Claude always offers Other; OpenCode `custom` defaults true;
			// Codex tool path typically has fixed options only.
			defaultAllowOther: !isCodexVariant,
		});
		return one ? [one] : [];
	});
	if (parsed.length === 0) return null;

	// Claude (and some models) emit free-text as a *separate* questions[] entry
	// after a multiple-choice page. Fold those into the previous page's Other.
	const questions = foldFreeTextOnlyIntoPrevious(parsed);
	return questions.length > 0 ? questions : null;
}

/** Labels that mean "type your own" — UI already has a free-text field. */
function isSyntheticOtherOptionLabel(label: string): boolean {
	const t = label.trim();
	if (!t) return true;
	// Exact-ish: Other / 其他 / Type your own answer / …
	if (/^other(\b|[[:punct:]\s]|$)/i.test(t)) return true;
	if (/^其他(\b|[[:punct:]\s]|$)/.test(t)) return true;
	if (
		/^(type|enter|write)\s+(your\s+)?(own\s+)?(answer|response|text)/i.test(t)
	)
		return true;
	if (/^(自定义|自行输入|输入你的|自由输入)/.test(t)) return true;
	if (/^or type\b/i.test(t)) return true;
	return false;
}

/** Free-text page that is an Other companion, not a real standalone question. */
function isOtherCompanionAskPage(q: AskUserQuestion): boolean {
	if (q.options.length > 0) return false;
	const blob = `${q.header ?? ""} ${q.question}`.toLowerCase();
	if (
		/type your own answer|instead of choosing an option|choosing an option above|or type your own|enter your own|please type your own/i.test(
			blob,
		)
	) {
		return true;
	}
	if (isSyntheticOtherOptionLabel(q.question)) return true;
	if (q.header && isSyntheticOtherOptionLabel(q.header)) return true;
	return false;
}

/**
 * Merge Other free-text companion pages into the previous multi-choice page.
 * Does **not** fold legitimate free-text questions (e.g. "Anything else?").
 */
function foldFreeTextOnlyIntoPrevious(
	questions: AskUserQuestion[],
): AskUserQuestion[] {
	const out: AskUserQuestion[] = [];
	for (const q of questions) {
		const prev = out[out.length - 1];
		if (isOtherCompanionAskPage(q) && prev && prev.options.length > 0) {
			out[out.length - 1] = {
				...prev,
				allowOther: true,
				// Keep companion field id for elicitation content mapping.
				otherFieldId: prev.otherFieldId ?? q.id ?? q.otherFieldId,
			};
			continue;
		}
		out.push(q);
	}
	return out;
}

function parseOneAskUserQuestion(
	value: unknown,
	opts: { defaultAllowOther: boolean },
): AskUserQuestion | null {
	if (!isRecord(value) || typeof value.question !== "string") return null;
	const question = value.question.trim();
	if (!question) return null;

	const header =
		typeof value.header === "string"
			? value.header.trim() || undefined
			: undefined;

	const multiSelect =
		value.multiSelect === true ||
		value.multiple === true ||
		value.multi_select === true;

	// OpenCode: `custom` (default true). Explicit false disables free-text.
	// Claude: always Other. Codex tool: default false unless we see signals.
	let allowOther = opts.defaultAllowOther;
	if (typeof value.custom === "boolean") {
		allowOther = value.custom;
	} else if (value.allowOther === true || value.allow_other === true) {
		allowOther = true;
	}

	const options: AskUserQuestionOption[] = [];
	if (Array.isArray(value.options)) {
		for (const option of value.options) {
			if (!isRecord(option) || typeof option.label !== "string") continue;
			const label = option.label.trim();
			if (!label) continue;
			// Skip synthetic "Other" chips — we render free-text ourselves.
			// Still set allowOther so the free-text field appears.
			if (isSyntheticOtherOptionLabel(label)) {
				allowOther = true;
				continue;
			}
			const description =
				typeof option.description === "string"
					? option.description.trim() || undefined
					: undefined;
			const preview =
				typeof option.preview === "string"
					? option.preview.trim() || undefined
					: undefined;
			options.push({
				label,
				description: description ?? preview,
			});
		}
	}

	// Need either selectable options or free-text capability.
	if (options.length === 0 && !allowOther) return null;

	const id =
		typeof value.id === "string" && value.id.trim()
			? value.id.trim()
			: undefined;

	return {
		...(id ? { id } : {}),
		...(header ? { header } : {}),
		question,
		options,
		allowOther: options.length === 0 ? true : allowOther,
		...(multiSelect ? { multiSelect: true } : {}),
	};
}

/** Format selected options as a concise, self-contained follow-up turn. */
export function formatAskUserAnswers(
	questions: AskUserQuestion[],
	answers: AskUserAnswer[],
): string {
	return questions
		.map(
			(question, index) =>
				`Question: ${question.question}\nAnswer: ${Array.isArray(answers[index]) ? answers[index].join(", ") : answers[index]}`,
		)
		.join("\n\n");
}

type ElicitationFieldInput = {
	id: string;
	title: string;
	description?: string | null;
	required?: boolean;
	kind: string;
	options: Array<{
		value: string;
		title: string;
		description?: string | null;
	}>;
	isOtherAnswer?: boolean;
	parentFieldId?: string | null;
};

/** Codex companion free-text field: `questionId__other` or `questionId__other2`. */
function parseOtherFieldParentId(fieldId: string): string | null {
	const match = fieldId.match(/^(.*)__other\d*$/i);
	return match?.[1] ?? null;
}

function isTextishElicitationField(field: ElicitationFieldInput): boolean {
	if (field.kind === "text") return true;
	if (
		field.kind === "select" ||
		field.kind === "multiselect" ||
		field.kind === "boolean"
	)
		return false;
	return field.options.length === 0;
}

/**
 * Codex / Claude free-text "Other" companion (often lacks __other id or meta).
 * Example description: "Type your own answer instead of choosing an option above (optional)."
 */
function isOtherCompanionElicitationField(
	field: ElicitationFieldInput,
): boolean {
	if (field.isOtherAnswer) return true;
	if (!isTextishElicitationField(field)) return false;
	if (parseOtherFieldParentId(field.id)) return true;
	const blob = `${field.title ?? ""} ${field.description ?? ""}`.toLowerCase();
	if (
		/type your own answer|instead of choosing an option|choosing an option above|or type your own|enter your own/i.test(
			blob,
		)
	) {
		return true;
	}
	if (/^(other|其他)(\b|[[:punct:]\s]|$)/i.test(field.title.trim())) {
		return true;
	}
	if (/可选|optional/.test(blob) && /own answer|自定义|自行/.test(blob)) {
		return true;
	}
	return false;
}

function mapFieldOptions(
	field: ElicitationFieldInput,
): AskUserQuestionOption[] {
	if (
		field.kind !== "select" &&
		field.kind !== "multiselect" &&
		field.kind !== "boolean"
	)
		return [];
	const options: AskUserQuestionOption[] = [];
	for (const option of field.options) {
		const label = (option.title || option.value).trim();
		if (!label) continue;
		// Skip synthetic Other chips — free-text field is separate.
		if (isSyntheticOtherOptionLabel(label)) continue;
		options.push({
			label,
			description: option.description?.trim() || undefined,
			value: option.value,
		});
	}
	return options;
}

/**
 * Map Grok Host `agent:ask-user-request` DTOs into AskUserQuestion pages.
 */
export function questionsFromAskUserDtos(
	items: Array<{
		question: string;
		options: Array<{ label: string; description?: string | null }>;
		multiSelect?: boolean;
		allowOther?: boolean;
	}>,
): AskUserQuestion[] {
	return items.flatMap((item) => {
		const question = item.question.trim();
		if (!question) return [];
		const options = item.options.flatMap((option) => {
			const label = option.label.trim();
			if (!label) return [];
			const description =
				typeof option.description === "string"
					? option.description.trim() || undefined
					: undefined;
			return [{ label, description }];
		});
		const allowOther = item.allowOther !== false;
		if (options.length === 0 && !allowOther) return [];
		return [
			{
				question,
				options,
				allowOther: options.length === 0 ? true : allowOther,
				...(item.multiSelect ? { multiSelect: true } : {}),
			},
		];
	});
}

/**
 * Map ACP form elicitation fields into AskUserQuestion pages.
 * Codex / Claude split each Q into select + optional free-text Other — merge into one page.
 *
 * Parent linkage (any one is enough):
 * 1. meta `isOtherAnswer` + `parentFieldId` / `questionId`
 * 2. field id `questionId__other`
 * 3. content heuristic ("Type your own answer instead of…") → attach to previous select
 * 4. leftover free-text-only pages folded into previous select page
 */
export function questionsFromElicitationFields(
	fields: ElicitationFieldInput[],
): AskUserQuestion[] {
	const otherByParent = new Map<string, ElicitationFieldInput>();
	const consumedOtherIds = new Set<string>();

	// Pass 1: explicit parent (meta or __other id).
	for (const field of fields) {
		if (!isTextishElicitationField(field) && !field.isOtherAnswer) continue;
		const parentId =
			field.parentFieldId?.trim() || parseOtherFieldParentId(field.id);
		if (!parentId) continue;
		// Prefer first companion per parent; ignore extras.
		if (otherByParent.has(parentId)) continue;
		otherByParent.set(parentId, field);
		consumedOtherIds.add(field.id);
	}

	// Pass 2: content-based Other without meta — pair with nearest preceding select.
	for (let i = 0; i < fields.length; i++) {
		const field = fields[i];
		if (!field || consumedOtherIds.has(field.id)) continue;
		if (!isOtherCompanionElicitationField(field)) continue;
		let parent: ElicitationFieldInput | undefined;
		for (let j = i - 1; j >= 0; j--) {
			const cand = fields[j];
			if (!cand || consumedOtherIds.has(cand.id)) continue;
			if (mapFieldOptions(cand).length > 0) {
				parent = cand;
				break;
			}
		}
		if (!parent) continue;
		if (otherByParent.has(parent.id)) continue;
		otherByParent.set(parent.id, field);
		consumedOtherIds.add(field.id);
	}

	const out: AskUserQuestion[] = [];
	for (const field of fields) {
		if (consumedOtherIds.has(field.id)) continue;
		const options = mapFieldOptions(field);
		const other = otherByParent.get(field.id);
		// Prefer title for select labels; description is often the long question.
		// For free-text companions wrongly left as mains, description is boilerplate — skip later fold.
		const question = (field.description || field.title).trim();
		if (!question && options.length === 0 && !other) continue;

		const freeTextOnly = options.length === 0 && !other;
		// Don't use Other boilerplate as a standalone page title if we can fold later.
		const displayQuestion =
			freeTextOnly && isOtherCompanionElicitationField(field)
				? (field.title || question).trim()
				: question || field.title.trim();
		if (!displayQuestion && options.length === 0) continue;

		out.push({
			id: field.id,
			question: displayQuestion || field.id,
			options,
			required: field.required !== false && !freeTextOnly,
			...(field.kind === "multiselect" ? { multiSelect: true } : {}),
			allowOther: Boolean(other) || freeTextOnly,
			otherFieldId: other?.id ?? (freeTextOnly ? field.id : undefined),
		});
	}

	// Pass 3: any free-text-only page still after a select page → merge as Other.
	return foldFreeTextOnlyIntoPrevious(out);
}

/**
 * Build elicitation content map.
 * Option pick → primary field id; free-text Other → otherFieldId (Codex preference).
 */
export function elicitationContentFromAnswers(
	questions: AskUserQuestion[],
	answers: AskUserAnswer[],
): Record<string, AskUserAnswer> {
	const content: Record<string, AskUserAnswer> = {};
	for (let i = 0; i < questions.length; i++) {
		const q = questions[i];
		const raw = answers[i];
		if (q?.multiSelect) {
			const values = (Array.isArray(raw) ? raw : [raw ?? ""])
				.map((value) => value.trim())
				.filter(Boolean);
			if (!values.length) continue;
			const selected: string[] = [];
			const custom: string[] = [];
			for (const value of values) {
				const option = q.options.find((entry) => entry.label === value);
				if (option) selected.push(option.value ?? option.label);
				else custom.push(value);
			}
			if (q.id && (selected.length || !q.otherFieldId))
				content[q.id] = q.otherFieldId ? selected : [...selected, ...custom];
			if (q.otherFieldId && custom.length)
				content[q.otherFieldId] = custom.join(", ");
			continue;
		}
		const answer = (Array.isArray(raw) ? raw[0] : raw)?.trim();
		if (!q || !answer) continue;
		const matched = q.options.find((option) => option.label === answer);
		if (matched && q.id) {
			content[q.id] = matched.value ?? matched.label;
			continue;
		}
		// Free-text / Other (not matching an option label).
		if (q.otherFieldId) {
			content[q.otherFieldId] = answer;
		} else if (q.id) {
			content[q.id] = answer;
		}
	}
	return content;
}

export type ToolPatch = {
	id: string;
	title?: string | null;
	kind?: string | null;
	status?: string | null;
	input?: unknown;
	output?: unknown;
	full?: boolean;
	askUser?: ToolAskUserRecord;
	subagent?: AgentSubagentMeta | null;
};

export function mergeToolState(
	prev: ToolUiState | undefined,
	patch: ToolPatch,
): ToolUiState {
	const mergedSubagent =
		patch.subagent || prev?.subagent
			? {
					...(prev?.subagent ?? {}),
					...(patch.subagent ?? {}),
					childSessionId:
						patch.subagent?.childSessionId ?? prev?.subagent?.childSessionId,
					agentType: patch.subagent?.agentType ?? prev?.subagent?.agentType,
					description:
						patch.subagent?.description ?? prev?.subagent?.description,
					background:
						patch.subagent?.background ?? prev?.subagent?.background ?? false,
				}
			: undefined;
	return {
		id: patch.id,
		title: patch.title ?? prev?.title ?? "",
		kind: patch.kind ?? prev?.kind ?? "other",
		status: mapToolStatus(patch.status ?? prev?.status),
		input: patch.input !== undefined ? patch.input : prev?.input,
		output: patch.output !== undefined ? patch.output : prev?.output,
		askUser: patch.askUser ?? prev?.askUser,
		subagent: mergedSubagent,
	};
}

/**
 * Append a streamed message/thought chunk, extending the trailing part when it
 * matches so consecutive chunks of the same kind stay in one block but a switch
 * of kind (thought → message or vice versa) starts a fresh, ordered part.
 */
export function appendStreamPart(
	parts: AgentPart[],
	kind: "reasoning" | "text",
	chunk: string,
): AgentPart[] {
	const last = parts[parts.length - 1];
	if (last && last.type === kind) {
		const next = parts.slice();
		next[next.length - 1] = { ...last, text: last.text + chunk };
		return next;
	}
	return [...parts, { type: kind, id: nextPartId(kind), text: chunk }];
}

/**
 * Upsert a tool call by id: update the existing part in place (keeping its
 * position in the timeline) or append a new tool part at the current tail.
 */
export function applyToolToParts(
	parts: AgentPart[],
	patch: ToolPatch,
): AgentPart[] {
	const idx = parts.findIndex(
		(p) => p.type === "tool" && p.tool.id === patch.id,
	);
	if (idx >= 0) {
		const existing = parts[idx] as Extract<AgentPart, { type: "tool" }>;
		const next = parts.slice();
		next[idx] = { ...existing, tool: mergeToolState(existing.tool, patch) };
		return next;
	}
	return [
		...parts,
		{
			type: "tool",
			id: nextPartId("tool"),
			tool: mergeToolState(undefined, patch),
		},
	];
}

/**
 * Locate the active streaming assistant line even when injected user steer
 * lines were appended after it during the same turn.
 */
export function findLastStreamingAgentIndex(
	lines: readonly ChatLine[],
): number {
	for (let index = lines.length - 1; index >= 0; index -= 1) {
		const line = lines[index];
		if (line?.kind === "agent" && line.streaming) return index;
	}
	return -1;
}

export function findToolOwnerIndex(
	lines: readonly ChatLine[],
	toolCallId: string,
): number {
	for (let index = lines.length - 1; index >= 0; index -= 1) {
		const line = lines[index];
		if (
			line?.kind === "agent" &&
			line.parts.some(
				(part) => part.type === "tool" && part.tool.id === toolCallId,
			)
		) {
			return index;
		}
	}
	return -1;
}

/** Apply a tool update to its existing turn, including updates arriving after turn completion. */
export function applyToolToLines(
	lines: ChatLine[],
	patch: ToolPatch,
): ChatLine[] {
	const owner = findToolOwnerIndex(lines, patch.id);
	const index = owner >= 0 ? owner : findLastStreamingAgentIndex(lines);
	const line = lines[index];
	if (line?.kind !== "agent") return lines;
	// Late payloads still apply, but progress cannot reopen a finished turn.
	const update =
		!line.streaming && patch.status !== "completed" && patch.status !== "failed"
			? { ...patch, status: undefined }
			: patch;
	const next = lines.slice();
	next[index] = { ...line, parts: applyToolToParts(line.parts, update) };
	return next;
}

/** A finished turn must not retain an infinite spinner for an unfinished tool call. */
export function failIncompleteTools(parts: AgentPart[]): AgentPart[] {
	let changed = false;
	const next = parts.map((part) => {
		if (
			part.type !== "tool" ||
			(part.tool.status !== "pending" && part.tool.status !== "in_progress")
		) {
			return part;
		}
		changed = true;
		return { ...part, tool: { ...part.tool, status: "failed" as const } };
	});
	return changed ? next : parts;
}

/** Keep one plan part in place, showing the latest surviving source snapshot. */
export function upsertPlanPart(
	parts: AgentPart[],
	entries: AgentPlanEntry[],
	toolCallId: string | null = null,
): AgentPart[] {
	const idx = parts.findIndex((p) => p.type === "plan");
	const existing = parts[idx];
	const previous =
		existing?.type === "plan"
			? (existing.snapshots ?? [
					{ toolCallId: null, entries: existing.entries },
				])
			: [];
	const snapshots = previous.filter(
		(snapshot) => snapshot.toolCallId !== toolCallId,
	);
	if (entries.length === 0) {
		if (snapshots.length === previous.length) return parts;
	} else {
		snapshots.push({ toolCallId, entries });
	}
	const latest = snapshots.at(-1);
	const next = parts.slice();
	if (latest) {
		next[idx >= 0 ? idx : next.length] = {
			type: "plan",
			id: existing?.id ?? nextPartId("plan"),
			entries: latest.entries,
			snapshots,
		};
	} else {
		next.splice(idx, 1);
	}
	return next;
}

export function agentTextFromParts(parts: AgentPart[]): string {
	return parts
		.filter((p): p is Extract<AgentPart, { type: "text" }> => p.type === "text")
		.map((p) => p.text)
		.join("");
}

export function agentReasoningFromParts(parts: AgentPart[]): string {
	return parts
		.filter(
			(p): p is Extract<AgentPart, { type: "reasoning" }> =>
				p.type === "reasoning",
		)
		.map((p) => p.text)
		.join("\n\n");
}

/** True when the turn has produced anything worth keeping on screen. */
export function agentHasContent(parts: AgentPart[]): boolean {
	return parts.some((p) => {
		if (p.type === "text" || p.type === "reasoning") {
			return p.text.trim().length > 0;
		}
		if (p.type === "plan") return p.entries.length > 0;
		return true;
	});
}

export async function copyText(text: string) {
	await copyTextToClipboard(text);
}

/** Parse Dsh's opaque ACP model value (`["<provider>","<model>"]`). */
export function parseDshModelRoute(
	id: string | null | undefined,
): [string, string] | null {
	const raw = typeof id === "string" ? id.trim() : "";
	if (!raw.startsWith("[")) return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (
			Array.isArray(parsed) &&
			parsed.length === 2 &&
			typeof parsed[0] === "string" &&
			typeof parsed[1] === "string"
		) {
			const provider = parsed[0].trim();
			const model = parsed[1].trim();
			if (provider && model) return [provider, model];
		}
	} catch {
		return null;
	}
	return null;
}

export function isDshOfficialModelId(id: string | null | undefined): boolean {
	return parseDshModelRoute(id)?.[0] === "deepseek-official";
}

/**
 * Drop the single synthetic `deepseek-official` placeholder from a cached Dsh
 * catalog (written before unconfigured API filtering existed) and promote the
 * first `deepseek-account` model when `currentId` pointed at it.
 */
export function sanitizeDshCachedCatalog<
	T extends {
		configId: string;
		currentId: string;
		models: AgentModelChoice[];
	},
>(catalog: T): T {
	const officialModels = catalog.models.filter((m) =>
		isDshOfficialModelId(m.id),
	);
	if (officialModels.length !== 1) return catalog;
	const placeholder = officialModels[0];
	const route = parseDshModelRoute(placeholder.id);
	if (!route || route[1] !== placeholder.name.trim()) return catalog;

	const placeholderId = placeholder.id.trim();
	const models = catalog.models.filter((m) => m.id.trim() !== placeholderId);
	const currentId =
		catalog.currentId.trim() === placeholderId
			? (models.find(
					(m) => parseDshModelRoute(m.id)?.[0] === "deepseek-account",
				)?.id ??
				models[0]?.id ??
				"")
			: catalog.currentId;
	return { ...catalog, currentId, models };
}

export function isStaleDshOfficialPref(
	pref: string | null | undefined,
	incomingModels: AgentModelChoice[],
): boolean {
	if (!isDshOfficialModelId(pref)) return false;
	if (incomingModels.length === 0) return false;
	return (
		incomingModels.every((m) => parseDshModelRoute(m.id) !== null) &&
		!incomingModels.some((m) => isDshOfficialModelId(m.id))
	);
}

/** Client-side dedupe (id first, then display name) for cached/stale catalogs. */
export function dedupeModelsClient(
	models: AgentModelChoice[],
): AgentModelChoice[] {
	const seenIds = new Set<string>();
	const seenNames = new Set<string>();
	const out: AgentModelChoice[] = [];
	for (const m of models) {
		const id = m.id.trim();
		const nameKey = m.name.trim().toLowerCase();
		if (!id || !nameKey) continue;
		const route = parseDshModelRoute(id);
		const nameDedupeKey = route ? `${route[0]}\0${nameKey}` : nameKey;
		if (seenIds.has(id) || seenNames.has(nameDedupeKey)) continue;
		seenIds.add(id);
		seenNames.add(nameDedupeKey);
		out.push({
			id,
			name: m.name.trim(),
			group: m.group,
		});
	}
	return out;
}

/**
 * Ensure free-form / third-party model ids appear in the catalog even when the
 * ACP agent only advertises a fixed official list (e.g. Codex + gateway).
 * Extra ids are prepended with optional custom group label.
 */
export function ensureModelsInclude(
	models: AgentModelChoice[],
	extraIds: Array<string | null | undefined>,
	customGroup?: string | null,
): AgentModelChoice[] {
	const extras: AgentModelChoice[] = [];
	const seen = new Set(
		models.map((m) => m.id.trim()).filter((id) => id.length > 0),
	);
	for (const raw of extraIds) {
		const id = typeof raw === "string" ? raw.trim() : "";
		if (!id || seen.has(id)) continue;
		seen.add(id);
		extras.push({
			id,
			name: id,
			group: customGroup ?? null,
		});
	}
	return dedupeModelsClient([...extras, ...models]);
}

/**
 * Union two model catalogs by id, keeping `primary` order and appending ids that
 * only appear in `extra`.
 *
 * Guards the picker against a stale ACP catalog overwriting a richer one:
 * opencode 2.x returns a partial model list on `session/new` and pushes the
 * complete list moments later via `config_option_update`, while the warm result
 * (and the pooled slot / run start) still carries the partial snapshot. The
 * snapshot must not shrink the list (Fix #638).
 */
export function mergeModelChoices(
	primary: AgentModelChoice[],
	extra: AgentModelChoice[],
): AgentModelChoice[] {
	if (extra.length === 0) return primary;
	const seen = new Set(primary.map((m) => m.id.trim()));
	const out = [...primary];
	for (const m of extra) {
		const id = m.id.trim();
		if (!id || seen.has(id)) continue;
		seen.add(id);
		out.push(m);
	}
	return out;
}
