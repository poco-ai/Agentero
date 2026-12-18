/**
 * Composer UI state: context chips, @mention / $skill / /slash menus with
 * keyboard navigation, drag-drop path attach, ↑/↓ prompt recall, and the
 * cross-window composer seed.
 */
import {
	type Dispatch,
	type KeyboardEvent,
	type DragEvent as ReactDragEvent,
	type RefObject,
	type SetStateAction,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import type { ComposerInlineInputHandle } from "@/components/agent/composer/composer-inline-input";
import type { AgentPanelRefs } from "@/components/agent/hooks/use-agent-panel-context";
import { useChatInputTarget } from "@/components/agent/hooks/use-chat-input-target";
import { usePlazaMentionSource } from "@/components/agent/hooks/use-plaza-mention-source";
import { useAgentSessionScope } from "@/hooks/use-agent-scope";
import {
	useSelectionStore,
	useVisualContextStore,
} from "@/hooks/use-app-stores";
import type { useSessionComposerState } from "@/hooks/use-session-composer-state";
import type { AgentSkill } from "@/lib/agent";
import type { ChatLine } from "@/lib/agent/chat-state";
import {
	appendMissingInlineTokens,
	encodeCommandToken,
	encodeMentionToken,
	encodeSelectionToken,
	encodeSkillToken,
	encodeVisualToken,
	extractMentionPaths,
	extractSelectionTokens,
	extractSkillIds,
	extractVisualIds,
	insertTokensAt,
	plainTriggerSuffix,
	referenceInsertionOffset,
	removeVisualToken,
	replaceSelectionToken,
	replaceTrailingTriggerWithToken,
} from "@/lib/agent/composer-inline-tokens";
import {
	subscribePendingAgentComposerPrompt,
	takePendingAgentComposerPrompt,
} from "@/lib/agent/composer-seed";
import { composerScopeKey } from "@/lib/agent/composer-state";
import {
	listenAgentAttachContext,
	subscribePendingAgentContextPaths,
	takePendingAgentContextPaths,
} from "@/lib/agent/context-attach";
import {
	contextPathDisplayName,
	normalizeContextPath,
} from "@/lib/agent/context-path-icon";
import {
	buildMentionCandidatePaths,
	filterMentionOptions,
	findMentionTrigger,
	isMentionFolder,
	loadRecentMentionPaths,
	type MentionTrigger,
	mentionParentPath,
	pushRecentMentionPath,
	replaceMentionTrigger,
} from "@/lib/agent/mention";
import {
	isPlazaCollectionPath,
	type PlazaMentionEntry,
} from "@/lib/agent/plaza-mention";
import { stripPromptEnvelopeForDisplay } from "@/lib/agent/prompt-display";
import {
	removeSelection,
	type SelectionContext,
} from "@/lib/agent/selection-store";
import {
	type AcpCommand,
	acpCommandInvocation,
	buildSlashOptions,
	createSwarmSlashCommand,
} from "@/lib/agent/slash-commands";
import {
	claimVisualDraftsForRecipient,
	forgetVisualInsertRequests,
	pendingVisualInsertIds,
	removeVisualDraft as removeDraft,
	updateVisualDraftComment as updateDraftComment,
	type VisualDraft,
	visualDraftSessionKey,
	visualDraftsForSession,
} from "@/lib/agent/visual-context-store";
import {
	planVisualMarkerSync,
	type VisualMarkerBaseline,
} from "@/lib/agent/visual-marker-sync";
import { isImeKeyboardEvent } from "@/lib/platform/ime";
import { toSafeDisposer } from "@/lib/platform/tauri-events";
import { draggedFeedMentionPath, isFeedItemDrag } from "@/lib/plaza/feed-drag";
import {
	collectUserPromptTexts,
	nextHistoryIndexOnDown,
	nextHistoryIndexOnUp,
	shouldNavigateHistoryDown,
	shouldNavigateHistoryUp,
} from "@/lib/ui/prompt-recall";
import {
	dataTransferLooksLikeImages,
	dataTransferLooksLikePdfs,
	dataTransferLooksLikeVaultMove,
	dataTransferTypes,
} from "@/lib/vault/file-accept";
import { toVaultRelative } from "@/lib/wiki";

export type UseAgentComposerOptions = {
	refs: Pick<
		AgentPanelRefs,
		| "promptHistoryAppliedRef"
		| "promptHistoryDraftRef"
		| "promptHistoryIndexRef"
		| "switchingRef"
	>;
	composer: ReturnType<typeof useSessionComposerState>;
	vaultPath: string | null;
	vaultFilePaths: string[];
	vaultDirectoryPaths: string[];
	vaultPaperPaths: string[];
	selectedPaperTitle: string | null;
	selectedVaultPath: string | null;
	directoryPathSet: ReadonlySet<string>;
	paperPathSet: ReadonlySet<string>;
	labelForPath: (path: string) => string;
	mentionLabelsByPath: Map<string, string>;
	contextPaths: string[];
	currentFilePath: string | null;
	skills: AgentSkill[];
	acpCommandsByAgent: Record<string, AcpCommand[]>;
	selectedAgentId: string | null;
	/** Chat-only built-in agents (e.g. Zhihu) exclude local orchestration commands like `/swarm`. */
	chatOnlyAgent?: boolean;
	/** Active composer session. Visual markers are diffed inside this identity. */
	sessionId: string;
	lines: ChatLine[];
	activeTabIsRunning: boolean;
	cancelCurrentRun: () => Promise<void>;
};

export type AgentComposer = {
	composerMenuDismissed: boolean;
	setComposerMenuDismissed: Dispatch<SetStateAction<boolean>>;
	setComposerCaret: (offset: number | null) => void;
	mentionActiveIndex: number;
	setMentionActiveIndex: Dispatch<SetStateAction<number>>;
	skillActiveIndex: number;
	setSkillActiveIndex: Dispatch<SetStateAction<number>>;
	slashActiveIndex: number;
	setSlashActiveIndex: Dispatch<SetStateAction<number>>;
	currentFileLabel: string;
	mentionChipPaths: string[];
	visualDrafts: VisualDraft[];
	removeVisualDraft: (id: string) => void;
	updateVisualDraftComment: (id: string, comment: string) => void;
	removeContextPath: (path: string) => void;
	selectedSkills: AgentSkill[];
	plazaMentionEntries: PlazaMentionEntry[];
	recentMentionPaths: string[];
	showMentionMenu: boolean;
	mentionBrowseRoot: string | null;
	mentionOptions: string[];
	mentionCandidates: string[];
	leaveMentionFolder: () => void;
	enterMentionFolder: (path: string) => void;
	attachMention: (path: string) => void;
	showSkillMenu: boolean;
	skillOptions: AgentSkill[];
	attachSkill: (skill: AgentSkill) => void;
	removeSkill: (skillId: string) => void;
	showSlashMenu: boolean;
	slashOptions: AcpCommand[];
	attachSlashCommand: (command: AcpCommand) => void;
	insertPromptText: (text: string) => void;
	attachContextPaths: (rawPaths: string[]) => void;
	handleComposerDragOver: (e: ReactDragEvent) => void;
	handleComposerDrop: (e: ReactDragEvent) => void;
	handleComposerMenuKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
	onComposerTextChangeFromUser: (text: string) => void;
	/** Ref to the inline input, used to insert selections at the caret. */
	composerInputRef: RefObject<ComposerInlineInputHandle | null>;
};

const EMPTY_VISUAL_DRAFTS: VisualDraft[] = [];

const INLINE_TOKEN_SPAN_RE = /\{\{(?:m|s|c|sel|vis):[^}]+\}\}/g;
const INLINE_TOKEN_END_RE = /\{\{(?:m|s|c|sel|vis):[^}]+\}\}$/;

/** Insert snippet text at a caret offset without splitting an inline chip marker. */
function insertPromptTextAt(
	draft: string,
	offset: number | null,
	inserted: string,
): { text: string; caret: number } {
	let at =
		offset == null || !Number.isFinite(offset)
			? draft.length
			: Math.max(0, Math.min(draft.length, offset));
	for (const match of draft.matchAll(INLINE_TOKEN_SPAN_RE)) {
		const start = match.index ?? 0;
		const end = start + match[0].length;
		if (at > start && at < end) {
			at = end;
			break;
		}
	}
	const endsWithToken = INLINE_TOKEN_END_RE.test(inserted);
	const before = draft.slice(0, at);
	const after = draft.slice(at);
	const separator = inserted.includes("\n") ? "\n" : " ";
	const lead =
		before.length > 0 && !/\s$/.test(before) && !/^\s/.test(inserted)
			? separator
			: "";
	const trail =
		after.length > 0 && !/^\s/.test(after) && !/\s$/.test(inserted)
			? separator
			: after.length === 0 && endsWithToken
				? " "
				: "";
	const text = `${before}${lead}${inserted}${trail}${after}`;
	return {
		text,
		caret:
			before.length +
			lead.length +
			inserted.length +
			(endsWithToken ? trail.length : 0),
	};
}

export function useAgentComposer({
	refs: {
		promptHistoryAppliedRef,
		promptHistoryDraftRef,
		promptHistoryIndexRef,
		switchingRef,
	},
	composer: {
		text: composerText,
		mentionedPaths,
		selectedSkillIds,
		setText: setComposerText,
		setIncludeSelectedFile,
		setMentionedPaths,
		setSelectedSkillIds,
		snapshot: snapshotComposer,
		composerIdentity,
	},
	vaultPath,
	vaultFilePaths,
	vaultDirectoryPaths,
	vaultPaperPaths,
	selectedPaperTitle,
	selectedVaultPath,
	directoryPathSet,
	paperPathSet,
	labelForPath,
	mentionLabelsByPath,
	contextPaths,
	currentFilePath,
	skills,
	acpCommandsByAgent,
	selectedAgentId,
	chatOnlyAgent = false,
	sessionId,
	lines,
	activeTabIsRunning,
	cancelCurrentRun,
}: UseAgentComposerOptions): AgentComposer {
	const { t } = useTranslation("agent");
	const { scopeId } = useAgentSessionScope();
	/** Pinned selections / Add to chat / seeds go to the visible chat surface. */
	const inputTarget = useChatInputTarget();
	const [composerMenuDismissed, setComposerMenuDismissed] = useState(false);
	const [composerCaret, setComposerCaret] = useState<number | null>(null);
	const [mentionActiveIndex, setMentionActiveIndex] = useState(0);
	const [skillActiveIndex, setSkillActiveIndex] = useState(0);
	const [slashActiveIndex, setSlashActiveIndex] = useState(0);

	// Doctor / Settings may seed the composer via a cross-window event.
	useEffect(() => {
		if (!inputTarget) return;
		const apply = (text: string) => {
			const next = text.trim();
			if (!next) return;
			setComposerText(next);
			setComposerMenuDismissed(true);
		};
		const pending = takePendingAgentComposerPrompt();
		if (pending) apply(pending);
		return subscribePendingAgentComposerPrompt(apply);
	}, [inputTarget, setComposerText]);

	/** Same paper label mode as the file tree (settings); title fallback if meta missing. */
	const currentFileLabel = useMemo(() => {
		if (!currentFilePath) return "";
		const labeled = labelForPath(currentFilePath);
		if (labeled && labeled !== contextPathDisplayName(currentFilePath)) {
			return labeled;
		}
		const title = selectedPaperTitle?.trim();
		if (title && paperPathSet.has(normalizeContextPath(currentFilePath))) {
			return title;
		}
		return labeled || contextPathDisplayName(currentFilePath);
	}, [currentFilePath, labelForPath, paperPathSet, selectedPaperTitle]);

	// Re-attach when the focused document/paper changes (user can still remove via X).
	useEffect(() => {
		if (!selectedVaultPath) return;
		setIncludeSelectedFile(true);
	}, [selectedVaultPath, setIncludeSelectedFile]);

	const mentionChipPaths = useMemo(
		() => contextPaths.filter((path) => path !== selectedVaultPath),
		[contextPaths, selectedVaultPath],
	);

	// Ref exposed to AgentComposer so it can be wired to ComposerInlineInput.
	const composerInputRef = useRef<ComposerInlineInputHandle>(null);

	// Only explicitly pinned selections (Add to chat / ⇧⌘L) enter the draft.
	// Live drag-selection stays in the store until pinActiveSelection freezes it.
	// Every mounted surface observes the pins; only the input target inserts them
	// (and removes them from the store) — so exactly one composer consumes each.
	const pinnedSelections = useSelectionStore((s) => s.pinned);
	const recipients = useSelectionStore((s) => s.recipients);

	// Pin quotes at the caret the composer last reported. Appending at the
	// string end lands after the contenteditable's trailing break, which
	// paints the reference on its own line.
	const prevPinnedRef = useRef<SelectionContext[]>([]);
	useEffect(() => {
		// Not the visible chat surface: leave the pin for the owner to consume.
		const prev = prevPinnedRef.current;
		const inserted: SelectionContext[] = [];
		for (const sel of pinnedSelections) {
			const recipient = recipients[sel.id];
			if (
				recipient
					? recipient.scopeId !== scopeId || recipient.sessionId !== sessionId
					: !inputTarget
			)
				continue;
			if (!prev.some((p) => p.id === sel.id)) {
				inserted.push(sel);
			}
		}
		if (inserted.length > 0) {
			const caret = composerInputRef.current?.getCaretOffset() ?? null;
			setComposerText((current) => {
				const existing = new Set(
					extractSelectionTokens(current).map((selection) => selection.id),
				);
				let next = current;
				for (const selection of inserted) {
					if (existing.has(selection.id)) {
						next = replaceSelectionToken(next, selection);
					}
				}
				const tokens = inserted
					.filter((selection) => !existing.has(selection.id))
					.map(encodeSelectionToken)
					.join("");
				if (!tokens) return next;
				const result = insertTokensAt(
					next,
					referenceInsertionOffset(next, caret),
					tokens,
				);
				composerInputRef.current?.setPendingCaret(result.caret, result.text);
				return result.text;
			});
			for (const sel of inserted) {
				removeSelection(sel.id);
			}
		}
		prevPinnedRef.current = inserted;
	}, [
		inputTarget,
		pinnedSelections,
		recipients,
		scopeId,
		sessionId,
		setComposerText,
	]);

	const scopeKey = composerScopeKey(vaultPath, selectedAgentId, scopeId);
	const sessionKey = visualDraftSessionKey(scopeKey, sessionId);
	const visualDrafts = useVisualContextStore((s) =>
		scopeKey === null && scopeId !== null
			? EMPTY_VISUAL_DRAFTS
			: (s.buckets.get(sessionKey) ?? EMPTY_VISUAL_DRAFTS),
	);
	const pendingDrafts = useVisualContextStore((s) => s.pendingDrafts);
	useEffect(() => {
		const identity = composerIdentity();
		// Wait for a real vault/agent key and the text identity to finish switching.
		if (
			pendingDrafts.size === 0 ||
			!scopeKey ||
			identity.scopeKey !== scopeKey ||
			identity.sessionId !== sessionId
		)
			return;
		claimVisualDraftsForRecipient({ scopeId, sessionId }, sessionKey);
	}, [
		composerIdentity,
		pendingDrafts,
		scopeId,
		scopeKey,
		sessionId,
		sessionKey,
	]);

	// Bind card actions to the bucket being displayed, not a global active key.
	const removeVisualDraft = useCallback(
		(id: string) => removeDraft(id, sessionKey),
		[sessionKey],
	);
	const updateVisualDraftComment = useCallback(
		(id: string, comment: string) => {
			updateDraftComment(id, comment, sessionKey);
		},
		[sessionKey],
	);
	const visualSyncRef = useRef<VisualMarkerBaseline | null>(null);
	// Keep this session's visual drafts and inline markers in step.
	// Switching sessions shows that session's own bucket; it does not delete
	// or rewrite another session's unsent block. Explicit adds belong only to
	// the recipient that claimed them.
	useEffect(() => {
		const liveIdentity = composerIdentity();
		const liveText = snapshotComposer().text;
		if (
			liveText !== composerText ||
			liveIdentity.sessionId !== sessionId ||
			liveIdentity.scopeKey !== scopeKey
		) {
			return;
		}
		const identity = visualDraftSessionKey(
			liveIdentity.scopeKey,
			liveIdentity.sessionId,
		);
		const textIds = extractVisualIds(composerText);
		// Claiming or rebinding may have changed the bucket since this render.
		// Wait for its subscription before reconciling markers/pending requests.
		const liveDrafts = visualDraftsForSession(identity);
		if (
			liveDrafts !== visualDrafts &&
			(liveDrafts.length > 0 || visualDrafts.length > 0)
		)
			return;
		const storeIds = visualDrafts.map((draft) => draft.id);
		const requestedIds = pendingVisualInsertIds(identity).filter((id) =>
			storeIds.includes(id),
		);
		const plan = planVisualMarkerSync({
			identity,
			textIds,
			storeIds,
			prev: visualSyncRef.current,
			requestedIds,
		});
		visualSyncRef.current = { identity, textIds, storeIds };

		for (const id of plan.removeDraftIds) removeDraft(id, identity);

		if (plan.insertDraftIds.length > 0) {
			const caret = composerInputRef.current?.getCaretOffset() ?? null;
			setComposerText((current) => {
				const have = new Set(extractVisualIds(current));
				const tokens = plan.insertDraftIds
					.filter((id) => !have.has(id))
					.map((id) => encodeVisualToken(id))
					.join("");
				if (!tokens) return current;
				const result = insertTokensAt(
					current,
					referenceInsertionOffset(current, caret),
					tokens,
				);
				composerInputRef.current?.setPendingCaret(result.caret, result.text);
				return result.text;
			});
		}

		if (plan.stripMarkerIds.length > 0) {
			setComposerText((current) => {
				const next = plan.stripMarkerIds.reduce(
					(text, id) => removeVisualToken(text, id),
					current,
				);
				return next === current ? current : next;
			});
		}
		const removed = new Set(plan.removeDraftIds);
		forgetVisualInsertRequests(
			identity,
			textIds,
			storeIds.filter((id) => !removed.has(id)),
		);
	}, [
		composerIdentity,
		composerText,
		scopeKey,
		sessionId,
		setComposerText,
		snapshotComposer,
		visualDrafts,
	]);

	// Markers count as atoms so `$` / `@` inside `{{s:…}}` / `{{m:…}}` stay inert.
	const triggerText = plainTriggerSuffix(composerText);
	const mentionMatch = useMemo(
		() =>
			composerMenuDismissed
				? null
				: findMentionTrigger(
						composerText,
						composerCaret,
						directoryPathSet,
						paperPathSet,
					),
		[
			composerText,
			composerCaret,
			composerMenuDismissed,
			directoryPathSet,
			paperPathSet,
		],
	);
	const mentionQuery = mentionMatch?.query ?? "";
	const mentionBrowseRoot = mentionMatch?.browseRoot ?? null;
	const showMentionMenu = mentionMatch !== null;

	const plazaMentionEntries = usePlazaMentionSource(vaultPath);

	const mentionCandidates = useMemo(() => {
		const vaultPaths = buildMentionCandidatePaths({
			filePaths: vaultFilePaths,
			directoryPaths: vaultDirectoryPaths,
			paperPaths: vaultPaperPaths,
		});
		// Plaza entries are virtual leaves (arXiv Daily / Feeds); they surface
		// on typed title queries or as recents, never in the shallow tree.
		return [...vaultPaths, ...plazaMentionEntries.map((entry) => entry.path)];
	}, [
		plazaMentionEntries,
		vaultDirectoryPaths,
		vaultFilePaths,
		vaultPaperPaths,
	]);

	/** Vault paper titles + plaza titles/sources, both searchable via `@`. */
	const mentionSearchLabels = useMemo(() => {
		if (plazaMentionEntries.length === 0) return mentionLabelsByPath;
		const map = new Map(mentionLabelsByPath);
		for (const entry of plazaMentionEntries) {
			map.set(entry.path, `${entry.title} ${entry.sourceLabel}`);
		}
		return map;
	}, [mentionLabelsByPath, plazaMentionEntries]);

	const [recentMentionPaths, setRecentMentionPaths] = useState<string[]>(() => {
		try {
			return loadRecentMentionPaths(
				typeof localStorage === "undefined" ? null : localStorage,
				vaultPath,
			);
		} catch {
			return [];
		}
	});

	useEffect(() => {
		try {
			setRecentMentionPaths(
				loadRecentMentionPaths(
					typeof localStorage === "undefined" ? null : localStorage,
					vaultPath,
				),
			);
		} catch {
			setRecentMentionPaths([]);
		}
	}, [vaultPath]);

	/** Whole-list entries (the arXiv Daily collection) stay visible at `@`. */
	const pinnedMentionPaths = useMemo(() => {
		const pinned = plazaMentionEntries
			.map((entry) => entry.path)
			.filter(isPlazaCollectionPath);
		return pinned.length ? pinned : null;
	}, [plazaMentionEntries]);

	const mentionOptions = useMemo(() => {
		if (!showMentionMenu) return [];
		return filterMentionOptions({
			candidates: mentionCandidates,
			query: mentionQuery,
			// Only skip paths the user already attached as mentions. The
			// focused paper is auto-attached and must still be searchable.
			exclude: mentionChipPaths,
			recent: recentMentionPaths,
			labelsByPath: mentionSearchLabels,
			browseRoot: mentionBrowseRoot,
			pinned: pinnedMentionPaths,
			limit: mentionQuery ? 50 : undefined,
		});
	}, [
		mentionChipPaths,
		mentionBrowseRoot,
		mentionCandidates,
		showMentionMenu,
		mentionQuery,
		mentionSearchLabels,
		pinnedMentionPaths,
		recentMentionPaths,
	]);

	// Keep navigation in the draft so typed paths and Tab completion use
	// the same query, including after moving the caret or editing a segment.
	const enterMentionFolder = useCallback(
		(path: string) => {
			if (!mentionMatch) return;
			const prefix = composerText[mentionMatch.start];
			const next = replaceMentionTrigger(
				composerText,
				mentionMatch,
				prefix + (path ? `${path}/` : ""),
			);
			composerInputRef.current?.setPendingCaret(next.caret, next.text);
			setComposerCaret(next.caret);
			setComposerText(next.text);
			setMentionActiveIndex(0);
		},
		[composerText, mentionMatch, setComposerText],
	);

	const leaveMentionFolder = useCallback(() => {
		if (mentionBrowseRoot)
			enterMentionFolder(mentionParentPath(mentionBrowseRoot) ?? "");
	}, [enterMentionFolder, mentionBrowseRoot]);

	const skillMatch = triggerText.match(/(^|\s|\uFFFC)\$([^\s]*)$/);
	const skillQuery = skillMatch?.[2]?.toLocaleLowerCase() ?? "";
	const skillOptions = useMemo(() => {
		if (!skillMatch) return [];
		return skills
			.filter((skill) => {
				const searchable =
					`${skill.id} ${skill.name} ${skill.description}`.toLocaleLowerCase();
				return searchable.includes(skillQuery);
			})
			.filter((skill) => !selectedSkillIds.includes(skill.id))
			.slice(0, 6);
	}, [selectedSkillIds, skillMatch, skillQuery, skills]);

	const slashMatch = triggerText.match(/(^|\s|\uFFFC)\/([^\s]*)$/);
	const slashQuery = slashMatch?.[2]?.toLocaleLowerCase() ?? "";
	const slashCommands = acpCommandsByAgent[selectedAgentId ?? ""] ?? [];
	const builtInSlashCommands = useMemo<AcpCommand[]>(() => {
		if (chatOnlyAgent) return [];
		return [
			createSwarmSlashCommand({
				description: t("swarm.slashDescription"),
				inputHint: t("swarm.slashHint"),
			}),
		];
	}, [chatOnlyAgent, t]);
	const slashOptions = useMemo(() => {
		if (!slashMatch) return [];
		return buildSlashOptions(slashCommands, skills, slashQuery, {
			selectedSkillIds: new Set(selectedSkillIds),
			builtInCommands: builtInSlashCommands,
		});
	}, [
		builtInSlashCommands,
		slashCommands,
		slashMatch,
		slashQuery,
		selectedSkillIds,
		skills,
	]);

	const showSkillMenu =
		!showMentionMenu && !composerMenuDismissed && skillOptions.length > 0;
	const showSlashMenu =
		!showMentionMenu && !composerMenuDismissed && slashOptions.length > 0;

	useEffect(() => {
		setMentionActiveIndex((index) =>
			mentionOptions.length
				? Math.max(0, Math.min(index, mentionOptions.length - 1))
				: 0,
		);
	}, [mentionOptions.length]);

	useEffect(() => {
		setSkillActiveIndex((index) =>
			skillOptions.length
				? Math.max(0, Math.min(index, skillOptions.length - 1))
				: 0,
		);
	}, [skillOptions.length]);

	useEffect(() => {
		setSlashActiveIndex((index) =>
			slashOptions.length
				? Math.max(0, Math.min(index, slashOptions.length - 1))
				: 0,
		);
	}, [slashOptions.length]);

	const selectedSkills = useMemo(
		() =>
			selectedSkillIds
				.map((id) => skills.find((skill) => skill.id === id))
				.filter((skill): skill is AgentSkill => Boolean(skill)),
		[selectedSkillIds, skills],
	);

	/** Menu picks replace the active trigger. External attachments keep their append behavior. */
	const attachContextPaths = useCallback(
		(rawPaths: string[], trigger?: MentionTrigger) => {
			const normalized = rawPaths
				.map((p) => toVaultRelative(vaultPath, p.trim()))
				.filter((p) => p.length > 0);
			if (!normalized.length) return;
			// Remember for empty-`@` recent hints (per Vault).
			try {
				const storage =
					typeof localStorage === "undefined" ? null : localStorage;
				let recents: string[] = [];
				for (const path of normalized) {
					recents = pushRecentMentionPath(storage, vaultPath, path);
				}
				if (recents.length) setRecentMentionPaths(recents);
			} catch {
				// ignore quota / private mode
			}
			setComposerMenuDismissed(true);
			const prev = snapshotComposer().text;
			let next = prev;
			let caret = prev.length;
			for (const path of normalized) {
				const token = encodeMentionToken(path);
				if (next.includes(token)) continue;
				if (trigger) {
					const result = replaceMentionTrigger(prev, trigger, `${token} `);
					next = result.text;
					caret = result.caret;
				} else {
					next = replaceTrailingTriggerWithToken(next, "mention", token);
					caret = next.length;
				}
			}
			if (next !== prev) {
				composerInputRef.current?.setPendingCaret(caret, next);
				setComposerText(next);
				setMentionedPaths(extractMentionPaths(next));
			} else {
				composerInputRef.current?.focusAtEnd();
			}
		},
		[setComposerText, setMentionedPaths, snapshotComposer, vaultPath],
	);

	const attachMention = useCallback(
		(path: string) => attachContextPaths([path], mentionMatch ?? undefined),
		[attachContextPaths, mentionMatch],
	);

	const removeContextPath = (path: string) => {
		if (path === selectedVaultPath) {
			setIncludeSelectedFile(false);
			return;
		}
		const token = encodeMentionToken(path);
		setComposerText((prev) => {
			const next = prev
				.split(token)
				.join("")
				.replace(/[ \t]{2,}/g, " ");
			setMentionedPaths(extractMentionPaths(next));
			return next;
		});
	};

	// Legacy drafts: paths/skills in state but not yet embedded as inline tokens.
	useEffect(() => {
		const next = appendMissingInlineTokens(
			composerText,
			mentionedPaths,
			selectedSkillIds,
		);
		if (next === composerText) return;
		setComposerText(next);
		setMentionedPaths(extractMentionPaths(next));
		setSelectedSkillIds(extractSkillIds(next));
	}, [
		composerText,
		mentionedPaths,
		selectedSkillIds,
		setComposerText,
		setMentionedPaths,
		setSelectedSkillIds,
	]);

	// File tree "Add to chat" → drop paths as context chips (same as @-mention).
	// Handles same-window (module pub/sub) and the singleton feature window
	// (Tauri event). Consumes one pending batch on mount.
	useEffect(() => {
		if (!inputTarget) return;
		const consume = (paths: string[]) => {
			// Clear the stash so another surface switching target later cannot
			// re-attach a batch this composer already took.
			takePendingAgentContextPaths();
			attachContextPaths(paths);
		};
		const pending = takePendingAgentContextPaths();
		if (pending) attachContextPaths(pending);
		const unsubscribe = subscribePendingAgentContextPaths(consume);
		const unlisten = toSafeDisposer(listenAgentAttachContext(consume));
		return () => {
			unsubscribe();
			unlisten();
		};
	}, [attachContextPaths, inputTarget]);

	/**
	 * Drag from file tree sets `text/plain` vault paths (newline-separated).
	 * Capture as context chips instead of inserting raw path text into the textarea.
	 * Reuses the same chip UI as `@` mentions — not AI Elements Attachments
	 * (those are FileUIPart blobs; ACP context is path-based).
	 */
	const handleComposerDragOver = useCallback((e: ReactDragEvent) => {
		// Plaza feed cards carry a mention path, never a Vault path; taking the
		// drop here turns the card into the same chip "add to chat" produces.
		if (isFeedItemDrag(e.dataTransfer)) {
			e.preventDefault();
			e.dataTransfer.dropEffect = "copy";
			return;
		}
		const types = dataTransferTypes(e.dataTransfer);
		if (!types.length) return;
		const hasText = types.includes("text/plain") || types.includes("Text");
		const hasFiles = types.includes("Files");
		// In-app file-tree drags stay path chips. OS file drops (often
		// text/plain path + Files) belong to PromptInput / image attach.
		if (
			dataTransferLooksLikeVaultMove(e.dataTransfer) ||
			(hasText && !hasFiles)
		) {
			e.preventDefault();
			e.dataTransfer.dropEffect = "copy";
		}
	}, []);

	const handleComposerDrop = useCallback(
		(e: ReactDragEvent) => {
			const feedPath = draggedFeedMentionPath(e.dataTransfer);
			if (feedPath) {
				e.preventDefault();
				e.stopPropagation();
				attachContextPaths([feedPath]);
				return;
			}
			// PDF drops belong to the app-wide importer, even when the composer
			// receives a text/plain path alongside the file payload.
			if (
				!dataTransferLooksLikeVaultMove(e.dataTransfer) &&
				dataTransferLooksLikePdfs(e.dataTransfer)
			) {
				return;
			}
			// Finder / Preview / other-app image drops include text/plain paths
			// AND Files. Those belong to PromptInput, not @ context chips.
			// In-app tree moves always stay path chips.
			if (
				!dataTransferLooksLikeVaultMove(e.dataTransfer) &&
				dataTransferLooksLikeImages(e.dataTransfer)
			) {
				return;
			}
			const text = e.dataTransfer?.getData("text/plain")?.trim();
			if (!text) return;
			// Ignore non-path payloads (e.g. plain prose selection).
			const lines = text
				.split(/\r?\n/)
				.map((line) => line.trim())
				.filter(Boolean);
			const pathLike = lines.filter(
				(line) =>
					!line.includes("://") &&
					(line.includes("/") ||
						line.includes("\\") ||
						/\.(md|pdf|tex|bib|json|txt|html?)$/i.test(line)),
			);
			if (!pathLike.length) return;
			e.preventDefault();
			e.stopPropagation();
			attachContextPaths(pathLike);
		},
		[attachContextPaths],
	);

	const attachSkill = useCallback(
		(skill: AgentSkill) => {
			setComposerMenuDismissed(true);
			setComposerText((prev) => {
				const token = encodeSkillToken(skill.id);
				if (prev.includes(token)) {
					composerInputRef.current?.focusAtEnd();
					setSelectedSkillIds(extractSkillIds(prev));
					return prev.replace(
						/(^|\s)[/$][^\s]*$/,
						(_m, prefix: string) => `${prefix}`,
					);
				}
				const next = replaceTrailingTriggerWithToken(prev, "skill", token);
				composerInputRef.current?.setPendingCaret(next.length, next);
				setSelectedSkillIds(extractSkillIds(next));
				return next;
			});
		},
		[setComposerText, setSelectedSkillIds],
	);

	const removeSkill = useCallback(
		(skillId: string) => {
			const token = encodeSkillToken(skillId);
			setComposerText((prev) => {
				const next = prev
					.split(token)
					.join("")
					.replace(/[ \t]{2,}/g, " ");
				setSelectedSkillIds(extractSkillIds(next));
				return next;
			});
		},
		[setComposerText, setSelectedSkillIds],
	);

	const attachSlashCommand = useCallback(
		(command: AcpCommand) => {
			if (command.kind === "skill") {
				attachSkill({
					id: command.name,
					name: command.title,
					description: command.description,
				});
				return;
			}
			setComposerMenuDismissed(true);
			setComposerText((prev) => {
				const token = encodeCommandToken(acpCommandInvocation(command));
				if (prev.includes(token)) {
					composerInputRef.current?.focusAtEnd();
					return prev.replace(
						/(^|\s)[/$][^\s]*$/,
						(_m, prefix: string) => `${prefix}`,
					);
				}
				const next = replaceTrailingTriggerWithToken(prev, "command", token);
				composerInputRef.current?.setPendingCaret(next.length, next);
				return next;
			});
		},
		[attachSkill, setComposerText],
	);

	const insertPromptText = useCallback(
		(rawText: string) => {
			if (!rawText) {
				composerInputRef.current?.focusAtEnd();
				return;
			}
			if (promptHistoryIndexRef.current !== null) {
				promptHistoryIndexRef.current = null;
				promptHistoryDraftRef.current = "";
				promptHistoryAppliedRef.current = null;
			}
			setComposerMenuDismissed(true);
			const prev = snapshotComposer().text;
			const caret = composerInputRef.current?.getCaretOffset() ?? null;
			const offset = referenceInsertionOffset(prev, caret);
			const result = insertPromptTextAt(prev, offset, rawText);
			composerInputRef.current?.setPendingCaret(result.caret, result.text);
			setComposerText(result.text);
			setMentionedPaths(extractMentionPaths(result.text));
			setSelectedSkillIds(extractSkillIds(result.text));
		},
		[
			promptHistoryAppliedRef,
			promptHistoryDraftRef,
			promptHistoryIndexRef,
			setComposerText,
			setMentionedPaths,
			setSelectedSkillIds,
			snapshotComposer,
		],
	);

	const handleComposerMenuKeyDown = (event: KeyboardEvent<HTMLElement>) => {
		if (isImeKeyboardEvent(event)) return;

		if (
			event.key === "Escape" &&
			(showMentionMenu || showSkillMenu || showSlashMenu)
		) {
			event.preventDefault();
			event.stopPropagation();
			setComposerMenuDismissed(true);
			return;
		}

		if (event.key === "Escape" && activeTabIsRunning) {
			event.preventDefault();
			void cancelCurrentRun();
			return;
		}

		if (showMentionMenu) {
			if (event.metaKey || event.ctrlKey || event.altKey) return;
			if (event.shiftKey && event.key !== "Tab") return;
			if (
				mentionBrowseRoot &&
				(event.key === "ArrowLeft" ||
					(event.key === "Tab" && event.shiftKey) ||
					(event.key === "Backspace" && !mentionQuery))
			) {
				event.preventDefault();
				leaveMentionFolder();
				return;
			}
			if (event.shiftKey) return;
			if (event.key === "ArrowDown" || event.key === "ArrowUp") {
				event.preventDefault();
				if (mentionOptions.length === 0) return;
				setMentionActiveIndex((index) =>
					event.key === "ArrowDown"
						? (index + 1) % mentionOptions.length
						: (index - 1 + mentionOptions.length) % mentionOptions.length,
				);
				return;
			}
			const path = mentionOptions[mentionActiveIndex] ?? mentionOptions[0];
			if (
				(event.key === "Tab" || event.key === "ArrowRight") &&
				path &&
				isMentionFolder(path, directoryPathSet, paperPathSet)
			) {
				event.preventDefault();
				enterMentionFolder(path);
				return;
			}
			if (event.key === "Enter" || (event.key === "Tab" && path)) {
				event.preventDefault();
				if (path) attachMention(path);
			}
			return;
		}

		if (showSkillMenu) {
			if (event.key === "ArrowDown" || event.key === "ArrowUp") {
				event.preventDefault();
				setSkillActiveIndex((index) =>
					event.key === "ArrowDown"
						? (index + 1) % skillOptions.length
						: (index - 1 + skillOptions.length) % skillOptions.length,
				);
				return;
			}
			if (event.key === "Enter") {
				event.preventDefault();
				const skill = skillOptions[skillActiveIndex] ?? skillOptions[0];
				if (skill) attachSkill(skill);
			}
			return;
		}

		if (showSlashMenu) {
			if (event.key === "ArrowDown" || event.key === "ArrowUp") {
				event.preventDefault();
				setSlashActiveIndex((index) =>
					event.key === "ArrowDown"
						? (index + 1) % slashOptions.length
						: (index - 1 + slashOptions.length) % slashOptions.length,
				);
				return;
			}
			if (event.key === "Enter" || event.key === "Tab") {
				event.preventDefault();
				const command = slashOptions[slashActiveIndex] ?? slashOptions[0];
				if (command) attachSlashCommand(command);
			}
			return;
		}

		// ↑ / ↓ → walk previous user prompts (shell-style). Contenteditable has
		// no .value; treat an empty marked draft as empty and ignore caret while
		// already browsing so chips/markers do not block ArrowDown.
		if (switchingRef.current) return;
		const isBrowsing = promptHistoryIndexRef.current !== null;
		const history = collectUserPromptTexts(
			lines,
			stripPromptEnvelopeForDisplay,
		);
		const historyTarget = {
			value: composerText,
			selectionStart: isBrowsing ? 0 : composerText.trim() === "" ? 0 : 1,
			selectionEnd: isBrowsing ? 0 : composerText.trim() === "" ? 0 : 1,
		};

		if (shouldNavigateHistoryUp(event, historyTarget, isBrowsing)) {
			if (history.length === 0) return;
			event.preventDefault();
			if (!isBrowsing) {
				promptHistoryDraftRef.current = composerText;
			}
			const nextIndex = nextHistoryIndexOnUp(
				history.length,
				promptHistoryIndexRef.current,
			);
			if (nextIndex === null) return;
			const text = history[nextIndex] ?? "";
			promptHistoryIndexRef.current = nextIndex;
			promptHistoryAppliedRef.current = text;
			setComposerText(text);
			return;
		}

		const downTarget = {
			value: composerText,
			selectionStart: composerText.length,
			selectionEnd: composerText.length,
		};
		if (shouldNavigateHistoryDown(event, downTarget, isBrowsing)) {
			event.preventDefault();
			const nextIndex = nextHistoryIndexOnDown(
				history.length,
				promptHistoryIndexRef.current,
			);
			if (nextIndex === null) {
				const draft = promptHistoryDraftRef.current;
				promptHistoryIndexRef.current = null;
				promptHistoryDraftRef.current = "";
				promptHistoryAppliedRef.current = null;
				setComposerText(draft);
				return;
			}
			const text = history[nextIndex] ?? "";
			promptHistoryIndexRef.current = nextIndex;
			promptHistoryAppliedRef.current = text;
			setComposerText(text);
		}
	};

	/** Clear ↑/↓ history browse when the user edits the recalled text. */
	const onComposerTextChangeFromUser = useCallback(
		(text: string) => {
			if (
				promptHistoryIndexRef.current !== null &&
				text !== promptHistoryAppliedRef.current
			) {
				promptHistoryIndexRef.current = null;
				promptHistoryDraftRef.current = "";
				promptHistoryAppliedRef.current = null;
			}
			setComposerText(text);
			setMentionedPaths(extractMentionPaths(text));
			setSelectedSkillIds(extractSkillIds(text));
		},
		[
			promptHistoryAppliedRef,
			promptHistoryDraftRef,
			promptHistoryIndexRef,
			setComposerText,
			setMentionedPaths,
			setSelectedSkillIds,
		],
	);

	return {
		composerMenuDismissed,
		setComposerMenuDismissed,
		mentionActiveIndex,
		setComposerCaret,
		setMentionActiveIndex,
		skillActiveIndex,
		setSkillActiveIndex,
		slashActiveIndex,
		setSlashActiveIndex,
		currentFileLabel,
		mentionChipPaths,
		visualDrafts,
		removeVisualDraft,
		updateVisualDraftComment,
		removeContextPath,
		selectedSkills,
		plazaMentionEntries,
		recentMentionPaths,
		showMentionMenu,
		mentionBrowseRoot,
		mentionOptions,
		mentionCandidates,
		leaveMentionFolder,
		enterMentionFolder,
		attachMention,
		showSkillMenu,
		skillOptions,
		attachSkill,
		removeSkill,
		showSlashMenu,
		slashOptions,
		attachSlashCommand,
		insertPromptText,
		attachContextPaths,
		handleComposerDragOver,
		handleComposerDrop,
		handleComposerMenuKeyDown,
		onComposerTextChangeFromUser,
		composerInputRef,
	};
}
