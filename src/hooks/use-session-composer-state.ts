import {
	type Dispatch,
	type SetStateAction,
	useCallback,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { useAgentSessionScope } from "@/hooks/use-agent-scope";
import {
	type AgentComposerState,
	clearSubmittedComposerState,
	composerScopeKey,
	loadAgentComposerState,
	removeAgentComposerState,
	saveAgentComposerState,
} from "@/lib/agent/composer-state";
import {
	activateVisualDraftSession as activateRailVisualDraftSession,
	clearVisualDraftSession,
	rebindVisualDraftSession as rebindRailVisualDraftSession,
	visualDraftSessionKey,
} from "@/lib/agent/visual-context-store";

type SessionComposerStateOptions = {
	vaultPath: string | null;
	agentId: string | null;
	sessionId: string;
	selectedVaultPath: string | null;
	defaultIncludeSelectedFile: boolean;
	/**
	 * Commit IME text that is still only in the editor DOM. Runs before the
	 * composer moves to another session, so the text stays in the draft it was
	 * typed into.
	 */
	flushPendingInput?: () => void;
};

export type ComposerIdentity = {
	scopeKey: string | null;
	sessionId: string;
};

function emptyComposerState(includeSelectedFile: boolean): AgentComposerState {
	return {
		text: "",
		mentionedPaths: [],
		selectedSkillIds: [],
		includeSelectedFile,
	};
}

/** Every edit re-derives the chip lists; equal ones must keep their identity. */
function isSameList(a: unknown, b: unknown): boolean {
	return (
		Array.isArray(a) &&
		Array.isArray(b) &&
		a.length === b.length &&
		a.every((item, index) => Object.is(item, b[index]))
	);
}

function browserStorage(): Storage | null {
	try {
		return typeof localStorage === "undefined" ? null : localStorage;
	} catch {
		return null;
	}
}

/** Live composer state plus the session-scoped persistence API around it. */
export type SessionComposerStateApi = AgentComposerState & {
	/** Key paired with the rendered text, including while a tab switch commits. */
	draftKey: string;
	activateSession: (sessionId: string) => void;
	restoreSession: (
		identity: ComposerIdentity,
		next: AgentComposerState,
	) => void;
	completeSubmission: (
		sessionId: string,
		submitted: AgentComposerState | null,
	) => void;
	migrateSession: (sessionId: string) => void;
	resetSession: (sessionId: string) => void;
	setIncludeSelectedFile: Dispatch<SetStateAction<boolean>>;
	setStarter: (value: AgentComposerState["starter"]) => void;
	setMentionedPaths: Dispatch<SetStateAction<string[]>>;
	setSelectedSkillIds: Dispatch<SetStateAction<string[]>>;
	setText: Dispatch<SetStateAction<string>>;
	snapshot: () => AgentComposerState;
	/** Session the composer text belongs to. Updated before React state flushes. */
	composerIdentity: () => ComposerIdentity;
};

export function useSessionComposerState({
	vaultPath,
	agentId,
	sessionId,
	selectedVaultPath,
	defaultIncludeSelectedFile,
	flushPendingInput,
}: SessionComposerStateOptions): SessionComposerStateApi {
	const { scopeId } = useAgentSessionScope();
	// Every surface owns its buckets; only the default PDF surface changes
	// the legacy active key. Mounted sidebar/Zen composers must not compete for it.
	const activateVisualDraftSession = useCallback(
		(key: string) => {
			if (scopeId === null) activateRailVisualDraftSession(key);
		},
		[scopeId],
	);
	const rebindVisualDraftSession = useCallback(
		(fromKey: string, toKey: string) => {
			rebindRailVisualDraftSession(fromKey, toKey, scopeId === null);
		},
		[scopeId],
	);
	const scopeKey = composerScopeKey(vaultPath, agentId, scopeId);
	const defaultIncludeSelectedFileRef = useRef(defaultIncludeSelectedFile);
	defaultIncludeSelectedFileRef.current = defaultIncludeSelectedFile;
	const identityRef = useRef<ComposerIdentity>({ scopeKey, sessionId });
	const readState = useCallback((identity: ComposerIdentity) => {
		const storage = browserStorage();
		if (!storage || !identity.scopeKey) {
			return emptyComposerState(defaultIncludeSelectedFileRef.current);
		}
		return (
			loadAgentComposerState(storage, identity.scopeKey, identity.sessionId) ??
			emptyComposerState(defaultIncludeSelectedFileRef.current)
		);
	}, []);

	// Dockview unmounts invisible panels. The initial identity can already
	// point to a saved draft, in which case no identity change effect will run.
	// A tab can change one render before its saved draft is loaded. Publish
	// identity and text together so switching tabs never looks like deleting chips.
	const [{ draft: state, owner }, setView] = useState(() => ({
		draft: readState(identityRef.current),
		owner: identityRef.current,
	}));
	const stateRef = useRef(state);

	const commitState = useCallback(
		(next: AgentComposerState, previousSessionId?: string) => {
			stateRef.current = next;
			setView({ draft: next, owner: identityRef.current });
			const storage = browserStorage();
			const identity = identityRef.current;
			if (storage && identity.scopeKey) {
				const saved = saveAgentComposerState(
					storage,
					identity.scopeKey,
					identity.sessionId,
					next,
				);
				// Keep a recoverable draft if storage rejects the migration.
				if (
					saved &&
					previousSessionId &&
					previousSessionId !== identity.sessionId
				) {
					removeAgentComposerState(
						storage,
						identity.scopeKey,
						previousSessionId,
					);
				}
			}
		},
		[],
	);

	const updateState = useCallback(
		(updater: SetStateAction<AgentComposerState>) => {
			const current = stateRef.current;
			const next = typeof updater === "function" ? updater(current) : updater;
			if (next === current) return;
			commitState(next);
		},
		[commitState],
	);

	const updateField = useCallback(
		<K extends keyof AgentComposerState>(
			key: K,
			value: SetStateAction<AgentComposerState[K]>,
		) => {
			updateState((current) => {
				const nextValue =
					typeof value === "function"
						? (
								value as (
									previous: AgentComposerState[K],
								) => AgentComposerState[K]
							)(current[key])
						: value;
				return Object.is(nextValue, current[key]) ||
					isSameList(nextValue, current[key])
					? current
					: { ...current, [key]: nextValue };
			});
		},
		[updateState],
	);

	const setStarter = useCallback(
		(value: AgentComposerState["starter"]) => updateField("starter", value),
		[updateField],
	);
	const setText: Dispatch<SetStateAction<string>> = useCallback(
		(value) => {
			updateState((current) => {
				const text = typeof value === "function" ? value(current.text) : value;
				if (text === current.text) return current;
				return {
					...current,
					text,
					starter: text.trim() ? current.starter : undefined,
				};
			});
		},
		[updateState],
	);
	const composerIdentity = useCallback(
		(): ComposerIdentity => identityRef.current,
		[],
	);
	const snapshot = useCallback(() => stateRef.current, []);
	const setMentionedPaths: Dispatch<SetStateAction<string[]>> = useCallback(
		(value) => updateField("mentionedPaths", value),
		[updateField],
	);
	const setSelectedSkillIds: Dispatch<SetStateAction<string[]>> = useCallback(
		(value) => updateField("selectedSkillIds", value),
		[updateField],
	);
	const setIncludeSelectedFile: Dispatch<SetStateAction<boolean>> = useCallback(
		(value) => {
			updateState((current) => {
				const include =
					typeof value === "function"
						? value(current.includeSelectedFile)
						: value;
				if (include === current.includeSelectedFile) return current;
				return {
					...current,
					includeSelectedFile: include,
					excludedFilePath: include
						? undefined
						: (selectedVaultPath ?? undefined),
				};
			});
		},
		[selectedVaultPath, updateState],
	);

	const moveToIdentity = useCallback(
		(next: ComposerIdentity) => {
			const current = identityRef.current;
			if (
				current.scopeKey !== next.scopeKey ||
				current.sessionId !== next.sessionId
			) {
				flushPendingInput?.();
			}
			identityRef.current = next;
		},
		[flushPendingInput],
	);

	// A handoff can select a different agent and tab in the same React batch.
	// Bind the receiving identity before committing any of its draft fields.
	const restoreSession = useCallback(
		(identity: ComposerIdentity, next: AgentComposerState) => {
			moveToIdentity(identity);
			activateVisualDraftSession(
				visualDraftSessionKey(identity.scopeKey, identity.sessionId),
			);
			commitState(next);
		},
		[activateVisualDraftSession, commitState, moveToIdentity],
	);

	const activateSession = useCallback(
		(nextSessionId: string) => {
			const nextIdentity = {
				scopeKey: identityRef.current.scopeKey,
				sessionId: nextSessionId,
			};
			moveToIdentity(nextIdentity);
			activateVisualDraftSession(
				visualDraftSessionKey(nextIdentity.scopeKey, nextIdentity.sessionId),
			);
			const next = readState(nextIdentity);
			stateRef.current = next;
			setView({ draft: next, owner: identityRef.current });
		},
		[activateVisualDraftSession, moveToIdentity, readState],
	);

	const resetSession = useCallback(
		(nextSessionId: string) => {
			const nextIdentity = {
				scopeKey: identityRef.current.scopeKey,
				sessionId: nextSessionId,
			};
			moveToIdentity(nextIdentity);
			const sessionKey = visualDraftSessionKey(
				nextIdentity.scopeKey,
				nextIdentity.sessionId,
			);
			if (scopeId === null || nextIdentity.scopeKey) {
				clearVisualDraftSession(sessionKey);
			}
			activateVisualDraftSession(sessionKey);
			commitState(emptyComposerState(defaultIncludeSelectedFileRef.current));
		},
		[activateVisualDraftSession, commitState, moveToIdentity, scopeId],
	);

	const rebindSession = useCallback(
		(nextSessionId: string, next: AgentComposerState) => {
			const previousIdentity = identityRef.current;
			// An unresolved scoped composer has no bucket to move; the null-key
			// bucket may still belong to the default PDF composer.
			if (scopeId === null || previousIdentity.scopeKey) {
				rebindVisualDraftSession(
					visualDraftSessionKey(
						previousIdentity.scopeKey,
						previousIdentity.sessionId,
					),
					visualDraftSessionKey(previousIdentity.scopeKey, nextSessionId),
				);
			}
			identityRef.current = {
				scopeKey: previousIdentity.scopeKey,
				sessionId: nextSessionId,
			};
			commitState(next, previousIdentity.sessionId);
		},
		[commitState, rebindVisualDraftSession, scopeId],
	);

	const migrateSession = useCallback(
		(nextSessionId: string) => rebindSession(nextSessionId, stateRef.current),
		[rebindSession],
	);

	const completeSubmission = useCallback(
		(nextSessionId: string, submitted: AgentComposerState | null) => {
			const next = submitted
				? clearSubmittedComposerState(stateRef.current, submitted)
				: stateRef.current;
			rebindSession(nextSessionId, next);
		},
		[rebindSession],
	);

	useLayoutEffect(() => {
		const current = identityRef.current;
		if (current.scopeKey === scopeKey && current.sessionId === sessionId) {
			activateVisualDraftSession(visualDraftSessionKey(scopeKey, sessionId));
			return;
		}
		const nextIdentity = { scopeKey, sessionId };
		moveToIdentity(nextIdentity);
		const resolving =
			!current.scopeKey && scopeKey && current.sessionId === sessionId;
		if (
			resolving &&
			(stateRef.current.text.length > 0 ||
				stateRef.current.mentionedPaths.length > 0 ||
				stateRef.current.selectedSkillIds.length > 0)
		) {
			if (scopeId === null) {
				rebindVisualDraftSession(
					visualDraftSessionKey(current.scopeKey, current.sessionId),
					visualDraftSessionKey(scopeKey, sessionId),
				);
			}
			commitState(stateRef.current);
			return;
		}
		activateVisualDraftSession(visualDraftSessionKey(scopeKey, sessionId));
		const next = readState(nextIdentity);
		// The registry can finish loading after the user already dismissed a
		// file. Restore any saved text without losing that newer preference.
		if (resolving && !stateRef.current.includeSelectedFile) {
			commitState({
				...next,
				includeSelectedFile: false,
				excludedFilePath: stateRef.current.excludedFilePath,
			});
			return;
		}
		stateRef.current = next;
		setView({ draft: next, owner: identityRef.current });
	}, [
		activateVisualDraftSession,
		commitState,
		moveToIdentity,
		readState,
		rebindVisualDraftSession,
		scopeId,
		scopeKey,
		sessionId,
	]);

	// Keep the active document in implicit context (there is no dismiss/restore UI).
	useLayoutEffect(() => {
		if (!selectedVaultPath || !defaultIncludeSelectedFile) return;
		if (state.includeSelectedFile && !state.excludedFilePath) return;
		updateState((current) =>
			current.includeSelectedFile && !current.excludedFilePath
				? current
				: {
						...current,
						includeSelectedFile: true,
						excludedFilePath: undefined,
					},
		);
	}, [
		defaultIncludeSelectedFile,
		selectedVaultPath,
		state.includeSelectedFile,
		state.excludedFilePath,
		updateState,
	]);

	return {
		...state,
		draftKey: visualDraftSessionKey(owner.scopeKey, owner.sessionId),
		setStarter,
		activateSession,
		restoreSession,
		completeSubmission,
		migrateSession,
		resetSession,
		setIncludeSelectedFile,
		setMentionedPaths,
		setSelectedSkillIds,
		setText,
		snapshot,
		composerIdentity,
	};
}
