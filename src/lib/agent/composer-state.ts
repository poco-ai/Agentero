import { SUGGESTION_KEYS, type SuggestionKey } from "@/lib/agent/chat-state";
import {
	extractMentionPaths,
	extractSkillIds,
} from "@/lib/agent/composer-inline-tokens";
import {
	readJsonStorage,
	removeStorageKey,
	type StorageLike,
	writeJsonStorage,
} from "@/lib/platform/storage";
import { STORAGE_KEYS } from "@/lib/platform/storage-registry";

export type AgentComposerState = {
	text: string;
	mentionedPaths: string[];
	selectedSkillIds: string[];
	includeSelectedFile: boolean;
	/** A manual dismissal applies to this file, including across remounts. */
	excludedFilePath?: string;
	starter?: SuggestionKey;
};

/** Keep the user’s text and inline references when switching starter prompts.
 * Replace only a verbatim template prefix. An edited prompt belongs to the user.
 */
export function applyStarterPrompt(
	draft: string,
	prompt: string,
	previous?: string,
): string {
	const needsSource = prompt.endsWith(" @");
	const template = needsSource ? prompt.slice(0, -2) : prompt;
	let rest = draft;
	if (
		previous &&
		(rest === previous ||
			rest === `${previous} @` ||
			rest.startsWith(`${previous}\n`) ||
			rest.startsWith(`${previous} {{m:`))
	) {
		rest = rest.slice(previous.length).replace(/^\n/, "");
		if (rest === " @") rest = "";
		else if (rest.endsWith(" @")) rest = rest.slice(0, -2);
	}
	const next = rest ? `${template}\n${rest}` : template;
	return needsSource ? `${next} @` : next;
}

/** Storage surface for composer draft + mention recents (tests inject mocks). */
export type ComposerStateStorage = StorageLike;

const COMPOSER_STATE_PREFIX = STORAGE_KEYS.composerStatePrefix;

/** Inline chips take priority over loose references saved by older versions. */
function draftReferences(
	inline: string[],
	stored: unknown,
	submitted: string[] = [],
): string[] {
	if (!Array.isArray(stored)) return inline;
	const references = new Set(inline);
	const consumed = new Set(submitted);
	for (const item of stored) {
		if (typeof item === "string" && !consumed.has(item)) references.add(item);
	}
	return [...references];
}

function parseState(value: unknown): AgentComposerState | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const candidate = value as Partial<AgentComposerState>;
	const text = typeof candidate.text === "string" ? candidate.text : "";
	return {
		text,
		mentionedPaths: draftReferences(
			extractMentionPaths(text),
			candidate.mentionedPaths,
		),
		selectedSkillIds: draftReferences(
			extractSkillIds(text),
			candidate.selectedSkillIds,
		),
		includeSelectedFile: candidate.includeSelectedFile === true,
		...(candidate.includeSelectedFile === false &&
		typeof candidate.excludedFilePath === "string" &&
		candidate.excludedFilePath
			? { excludedFilePath: candidate.excludedFilePath }
			: {}),
		...(text.trim() &&
		candidate.starter &&
		SUGGESTION_KEYS.includes(candidate.starter)
			? { starter: candidate.starter }
			: {}),
	};
}

export function clearSubmittedComposerState(
	current: AgentComposerState,
	submitted: AgentComposerState,
): AgentComposerState {
	// The user may keep editing while the provider accepts the previous turn.
	// A reference still in the new text must stay in the menus and context.
	const text = current.text === submitted.text ? "" : current.text;
	return {
		text,
		...(text && current.starter ? { starter: current.starter } : {}),
		mentionedPaths: draftReferences(
			extractMentionPaths(text),
			current.mentionedPaths,
			submitted.mentionedPaths,
		),
		selectedSkillIds: draftReferences(
			extractSkillIds(text),
			current.selectedSkillIds,
			submitted.selectedSkillIds,
		),
		// Current paper/file stays in context by default across turns; only
		// explicit user removal (or a newer draft edit) changes this flag.
		includeSelectedFile: current.includeSelectedFile,
		...(current.excludedFilePath && {
			excludedFilePath: current.excludedFilePath,
		}),
	};
}

function storageKey(scopeKey: string, sessionId: string) {
	return `${COMPOSER_STATE_PREFIX}:${encodeURIComponent(scopeKey)}:${encodeURIComponent(sessionId)}`;
}

/**
 * Draft storage scope. `surfaceId` separates chat surfaces (Zen slots) that
 * share an agent; the rail passes null and keeps its original keys.
 */
export function composerScopeKey(
	vaultPath: string | null,
	agentId: string | null,
	surfaceId: string | null = null,
): string | null {
	if (!vaultPath || !agentId) return null;
	return JSON.stringify(
		surfaceId ? [vaultPath, agentId, surfaceId] : [vaultPath, agentId],
	);
}

export function loadAgentComposerState(
	storage: ComposerStateStorage,
	scopeKey: string,
	sessionId: string,
): AgentComposerState | null {
	const raw = readJsonStorage<unknown>(
		storageKey(scopeKey, sessionId),
		null,
		storage,
	);
	return parseState(raw);
}

export function saveAgentComposerState(
	storage: ComposerStateStorage,
	scopeKey: string,
	sessionId: string,
	state: AgentComposerState,
) {
	// Persistence is best-effort; the in-memory Composer remains usable.
	return writeJsonStorage(storageKey(scopeKey, sessionId), state, storage);
}

export function removeAgentComposerState(
	storage: ComposerStateStorage,
	scopeKey: string,
	sessionId: string,
) {
	removeStorageKey(storageKey(scopeKey, sessionId), storage);
}
