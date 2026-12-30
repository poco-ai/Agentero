import {
	AtSign,
	ChevronDown,
	ChevronLeft,
	GripVertical,
	Pencil,
	Pin,
	PinOff,
	Plus,
	RotateCcw,
	SlidersHorizontal,
	Sparkles,
	SquareTerminal,
	Trash2,
	Zap,
} from "lucide-react";
import type {
	JSX,
	DragEvent as ReactDragEvent,
	KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
	useCallback,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { COMPOSER_ADD_BUILTIN_META } from "@/components/agent/composer/composer-add-menu";
import {
	ComposerInlineInput,
	type ComposerInlineInputHandle,
} from "@/components/agent/composer/composer-inline-input";
import { ComposerMentionMenu } from "@/components/agent/composer/composer-mention-menu";
import {
	builtinQuickActionIcon,
	QUICK_ACTION_ICON_MAP,
	quickActionIcon,
	quickActionIconId,
} from "@/components/agent/composer/composer-quick-bar";
import {
	ComposerSkillMenu,
	ComposerSlashMenu,
} from "@/components/agent/composer/composer-quick-menus";
import { QuietIconButton } from "@/components/shared/quiet-icon-button";
import { SegmentedControl } from "@/components/shared/segmented-control";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
	Dialog,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
	Popover,
	PopoverAnchor,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { useComposerQuickActions } from "@/hooks/use-app-stores";
import type { AgentSkill } from "@/lib/agent/api";
import {
	encodeCommandToken,
	encodeMentionToken,
	encodeSkillToken,
	extractMentionPaths,
	extractSkillIds,
	inlineMarkupToPlain,
	mentionChipLabel,
	plainTriggerSuffix,
	replaceTrailingTriggerWithToken,
} from "@/lib/agent/composer-inline-tokens";
import {
	BUILTIN_QUICK_ACTION_DEFS,
	type BuiltinQuickActionId,
	builtinQuickActionDef,
	type ComposerAddBuiltinId,
	type ComposerBuiltinQuickAction,
	type ComposerPromptQuickAction,
	type ComposerQuickAction,
	composerQuickActionsStore,
	hasPinnedBuiltin,
	isBuiltinQuickAction,
	isBuiltinQuickActionModified,
	isCustomQuickAction,
	QUICK_ACTION_ICON_IDS,
	type QuickActionIconId,
} from "@/lib/agent/composer-quick-actions";
import {
	filterMentionOptions,
	findMentionTrigger,
	isMentionFolder,
	mentionCandidateLabel,
	mentionParentPath,
	replaceMentionTrigger,
} from "@/lib/agent/mention";
import {
	isPlazaCollectionPath,
	type PlazaMentionEntry,
} from "@/lib/agent/plaza-mention";
import {
	type AcpCommand,
	acpCommandInvocation,
	buildSlashOptions,
	normalizeAcpCommandName,
} from "@/lib/agent/slash-commands";
import { cn } from "@/lib/core/utils";
import { isImeKeyboardEvent } from "@/lib/platform/ime";

export type ComposerCustomizeTab = "quickActions" | "addMenu";

export type ComposerCustomizeDialogProps = {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	initialTab?: ComposerCustomizeTab;
	initialEditActionId?: string | "new" | null;
	/**
	 * Render only the focused create/edit quick-action modal without the 2-tab
	 * manager chrome (used when triggered from Quick Bar add / chip edit).
	 */
	editorOnly?: boolean;
	mentionCandidates?: readonly string[];
	directoryPathSet?: ReadonlySet<string>;
	paperPathSet?: ReadonlySet<string>;
	labelForPath?: (path: string) => string;
	plazaMentionEntries?: readonly PlazaMentionEntry[];
	recentMentionPaths?: readonly string[];
	skills?: readonly AgentSkill[];
	commands?: readonly AcpCommand[];
};

const EMPTY_PATHS: readonly string[] = [];
const EMPTY_PATH_SET: ReadonlySet<string> = new Set();
const EMPTY_PLAZA_ENTRIES: readonly PlazaMentionEntry[] = [];
const EMPTY_SKILLS: readonly AgentSkill[] = [];
const EMPTY_COMMANDS: readonly AcpCommand[] = [];
const defaultLabelForPath = (path: string) => mentionChipLabel(path);

type ActionDraft = {
	mode: "new" | "edit";
	actionId: string | null;
	builtinId: BuiltinQuickActionId | null;
	label: string;
	prompt: string;
	showInAddMenu: boolean;
};

type InlineCharTrigger = {
	start: number;
	end: number;
	query: string;
};

function findInlineCharTrigger(
	text: string,
	caret: number | null,
	triggerChar: "$" | "/",
): InlineCharTrigger | null {
	if (caret == null || caret < 1 || caret > text.length) return null;
	const prefix = plainTriggerSuffix(text.slice(0, caret));
	const pattern =
		triggerChar === "$"
			? /(?:^|\s|\uFFFC)\$([^\s\uFFFC]*)$/
			: /(?:^|\s|\uFFFC)\/([^\s\uFFFC]*)$/;
	const match = prefix.match(pattern);
	if (!match) return null;
	const query = match[1] ?? "";
	return {
		start: caret - query.length - 1,
		end: caret,
		query,
	};
}

function replaceCharTrigger(
	text: string,
	trigger: { start: number; end: number },
	token: string,
): { text: string; caret: number } {
	const before = text.slice(0, trigger.start);
	const after = text.slice(trigger.end);
	const trail = after.startsWith(" ") ? "" : " ";
	return {
		text: `${before}${token}${trail}${after}`,
		caret: before.length + token.length + 1,
	};
}

function createEmptyDraft(): ActionDraft {
	return {
		mode: "new",
		actionId: null,
		builtinId: null,
		label: "",
		prompt: "",
		showInAddMenu: false,
	};
}

function createDraftFromAction(
	action: ComposerPromptQuickAction,
	label: string,
): ActionDraft {
	return {
		mode: "edit",
		actionId: action.id,
		builtinId: isBuiltinQuickAction(action) ? action.builtinId : null,
		label,
		prompt: action.prompt,
		showInAddMenu: isCustomQuickAction(action) && action.showInAddMenu === true,
	};
}

export function ComposerCustomizeDialog({
	open,
	onOpenChange,
	initialTab = "quickActions",
	initialEditActionId = null,
	editorOnly = false,
	mentionCandidates = EMPTY_PATHS,
	directoryPathSet = EMPTY_PATH_SET,
	paperPathSet = EMPTY_PATH_SET,
	labelForPath = defaultLabelForPath,
	plazaMentionEntries = EMPTY_PLAZA_ENTRIES,
	recentMentionPaths = EMPTY_PATHS,
	skills = EMPTY_SKILLS,
	commands = EMPTY_COMMANDS,
}: ComposerCustomizeDialogProps): JSX.Element {
	const { t } = useTranslation("agent");
	const baseId = useId();
	const {
		addMenuOrder,
		hiddenAddMenuIds,
		quickActions,
		quickBarVisible,
		setAddMenuItemVisible,
		reorderAddMenuItems,
		addQuickAction,
		updateQuickAction,
		removeQuickAction,
		reorderQuickActions,
		togglePinBuiltin,
		toggleBuiltinQuickAction,
		updateBuiltinQuickAction,
		resetBuiltinQuickAction,
		setQuickBarVisible,
		resetDefaults,
	} = useComposerQuickActions();

	const uniqueSkills = useMemo(() => {
		const seen = new Set<string>();
		const list: AgentSkill[] = [];
		for (const skill of skills) {
			const id = skill.id.trim();
			if (!id || seen.has(id)) continue;
			seen.add(id);
			list.push(skill);
		}
		return list;
	}, [skills]);

	const uniqueCommands = useMemo(() => {
		const seen = new Set<string>();
		const list: AcpCommand[] = [];
		for (const cmd of commands) {
			if (cmd.kind === "skill") continue;
			const name = normalizeAcpCommandName(cmd.name);
			if (!name) continue;
			const key = `${cmd.prefix}${name}`;
			if (seen.has(key)) continue;
			seen.add(key);
			list.push(cmd);
		}
		return list;
	}, [commands]);

	const skillById = useMemo(
		() => new Map(uniqueSkills.map((s) => [s.id, s])),
		[uniqueSkills],
	);
	const skillLabel = useCallback(
		(skillId: string) => skillById.get(skillId)?.name ?? skillId,
		[skillById],
	);
	const skillDescription = useCallback(
		(skillId: string) => skillById.get(skillId)?.description || undefined,
		[skillById],
	);
	const commandDescription = useCallback(
		(name: string) => {
			const normalized = normalizeAcpCommandName(name);
			return (
				uniqueCommands.find(
					(command) => normalizeAcpCommandName(command.name) === normalized,
				)?.description || undefined
			);
		},
		[uniqueCommands],
	);

	const actionDisplayLabel = useCallback(
		(action: ComposerQuickAction): string => {
			if (action.kind === "builtin") {
				return (
					action.label ||
					t(COMPOSER_ADD_BUILTIN_META[action.builtinId].labelKey)
				);
			}
			if (isBuiltinQuickAction(action)) {
				return (
					action.label?.trim() ||
					t(builtinQuickActionDef(action.builtinId).labelKey)
				);
			}
			return action.label;
		},
		[t],
	);

	const [tab, setTab] = useState<ComposerCustomizeTab>(initialTab);
	const [draft, setDraft] = useState<ActionDraft | null>(null);
	const [dragQuickId, setDragQuickId] = useState<string | null>(null);
	const [dragOverQuick, setDragOverQuick] = useState<{
		id: string;
		position: "before" | "after";
	} | null>(null);
	const [dragBuiltinId, setDragBuiltinId] =
		useState<ComposerAddBuiltinId | null>(null);
	const [dragOverBuiltinId, setDragOverBuiltinId] =
		useState<ComposerAddBuiltinId | null>(null);
	const [iconPickerActionId, setIconPickerActionId] = useState<string | null>(
		null,
	);

	const quickListRef = useRef<HTMLDivElement>(null);

	const templateInputRef = useRef<ComposerInlineInputHandle>(null);
	const [templateCaret, setTemplateCaret] = useState<number | null>(null);
	const [menuDismissed, setMenuDismissed] = useState(false);
	const [mentionActiveIndex, setMentionActiveIndex] = useState(0);
	const [skillActiveIndex, setSkillActiveIndex] = useState(0);
	const [slashActiveIndex, setSlashActiveIndex] = useState(0);

	const resetTemplateMenu = useCallback(() => {
		setTemplateCaret(null);
		setMenuDismissed(false);
		setMentionActiveIndex(0);
		setSkillActiveIndex(0);
		setSlashActiveIndex(0);
	}, []);

	const openDraft = useCallback(
		(nextDraft: ActionDraft | null) => {
			setDraft(nextDraft);
			resetTemplateMenu();
		},
		[resetTemplateMenu],
	);

	useEffect(() => {
		if (!open) return;
		const resolvedTab =
			initialEditActionId != null ? "quickActions" : initialTab;
		setTab(resolvedTab);
		setDragQuickId(null);
		setDragOverQuick(null);
		setDragBuiltinId(null);
		setDragOverBuiltinId(null);
		resetTemplateMenu();

		if (initialEditActionId === "new") {
			setDraft(createEmptyDraft());
			return;
		}
		if (typeof initialEditActionId === "string" && initialEditActionId) {
			const existing = composerQuickActionsStore
				.getState()
				.quickActions.find((item) => item.id === initialEditActionId);
			if (existing && existing.kind !== "builtin") {
				setDraft(createDraftFromAction(existing, actionDisplayLabel(existing)));
				return;
			}
		}
		setDraft(editorOnly ? createEmptyDraft() : null);
	}, [
		open,
		initialTab,
		initialEditActionId,
		editorOnly,
		resetTemplateMenu,
		actionDisplayLabel,
	]);

	const promptText = draft?.prompt ?? "";
	const embeddedMentionPaths = useMemo(
		() => extractMentionPaths(promptText),
		[promptText],
	);
	const embeddedSkillIds = useMemo(
		() => extractSkillIds(promptText),
		[promptText],
	);

	const mentionSearchLabels = useMemo(() => {
		const map = new Map<string, string>();
		for (const path of mentionCandidates) {
			const label = mentionCandidateLabel(path, paperPathSet, labelForPath);
			if (label && label !== path) {
				map.set(path, label);
			}
		}
		for (const entry of plazaMentionEntries) {
			map.set(entry.path, `${entry.title} ${entry.sourceLabel}`);
		}
		return map;
	}, [labelForPath, mentionCandidates, paperPathSet, plazaMentionEntries]);

	const pinnedMentionPaths = useMemo(() => {
		const pinned = plazaMentionEntries
			.map((entry) => entry.path)
			.filter(isPlazaCollectionPath);
		return pinned.length ? pinned : null;
	}, [plazaMentionEntries]);

	const mentionMatch = useMemo(
		() =>
			!draft || menuDismissed || mentionCandidates.length === 0
				? null
				: findMentionTrigger(
						promptText,
						templateCaret,
						directoryPathSet,
						paperPathSet,
					),
		[
			directoryPathSet,
			draft,
			mentionCandidates.length,
			menuDismissed,
			paperPathSet,
			promptText,
			templateCaret,
		],
	);
	const mentionQuery = mentionMatch?.query ?? "";
	const mentionBrowseRoot = mentionMatch?.browseRoot ?? null;
	const showMentionMenu = mentionMatch !== null;

	const mentionOptions = useMemo(() => {
		if (!showMentionMenu) return [];
		return filterMentionOptions({
			candidates: mentionCandidates,
			query: mentionQuery,
			exclude: embeddedMentionPaths,
			recent: recentMentionPaths,
			labelsByPath: mentionSearchLabels,
			browseRoot: mentionBrowseRoot,
			pinned: pinnedMentionPaths,
			limit: mentionQuery ? 50 : undefined,
		});
	}, [
		embeddedMentionPaths,
		mentionBrowseRoot,
		mentionCandidates,
		mentionQuery,
		mentionSearchLabels,
		pinnedMentionPaths,
		recentMentionPaths,
		showMentionMenu,
	]);

	const skillTrigger = useMemo(
		() =>
			!draft || menuDismissed || showMentionMenu
				? null
				: findInlineCharTrigger(promptText, templateCaret, "$"),
		[draft, menuDismissed, promptText, showMentionMenu, templateCaret],
	);
	const skillOptions = useMemo(() => {
		if (!skillTrigger) return [];
		const query = skillTrigger.query.toLocaleLowerCase();
		return uniqueSkills
			.filter((skill) => {
				const searchable =
					`${skill.id} ${skill.name} ${skill.description}`.toLocaleLowerCase();
				return searchable.includes(query);
			})
			.filter((skill) => !embeddedSkillIds.includes(skill.id))
			.slice(0, 6);
	}, [embeddedSkillIds, skillTrigger, uniqueSkills]);

	const slashTrigger = useMemo(
		() =>
			!draft || menuDismissed || showMentionMenu || skillTrigger !== null
				? null
				: findInlineCharTrigger(promptText, templateCaret, "/"),
		[
			draft,
			menuDismissed,
			promptText,
			showMentionMenu,
			skillTrigger,
			templateCaret,
		],
	);
	const slashOptions = useMemo(() => {
		if (!slashTrigger) return [];
		return buildSlashOptions(uniqueCommands, uniqueSkills, slashTrigger.query, {
			selectedSkillIds: new Set(embeddedSkillIds),
		});
	}, [embeddedSkillIds, slashTrigger, uniqueCommands, uniqueSkills]);

	const showSkillMenu = !showMentionMenu && skillOptions.length > 0;
	const showSlashMenu =
		!showMentionMenu && !showSkillMenu && slashOptions.length > 0;
	const menuOpen = showMentionMenu || showSkillMenu || showSlashMenu;
	const menuOpenRef = useRef(menuOpen);
	menuOpenRef.current = menuOpen;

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

	const enterTemplateMentionFolder = useCallback(
		(path: string) => {
			if (!draft || !mentionMatch) return;
			const prefix = draft.prompt[mentionMatch.start] ?? "@";
			const next = replaceMentionTrigger(
				draft.prompt,
				mentionMatch,
				prefix + (path ? `${path}/` : ""),
			);
			templateInputRef.current?.setPendingCaret(next.caret, next.text);
			setTemplateCaret(next.caret);
			setDraft((prev) => (prev ? { ...prev, prompt: next.text } : prev));
			setMentionActiveIndex(0);
		},
		[draft, mentionMatch],
	);

	const leaveTemplateMentionFolder = useCallback(() => {
		if (mentionBrowseRoot) {
			enterTemplateMentionFolder(mentionParentPath(mentionBrowseRoot) ?? "");
		}
	}, [enterTemplateMentionFolder, mentionBrowseRoot]);

	const attachTemplateMention = useCallback(
		(path: string) => {
			if (!draft) return;
			const token = encodeMentionToken(path);
			setMenuDismissed(true);
			if (draft.prompt.includes(token)) {
				if (mentionMatch) {
					const nextText =
						draft.prompt.slice(0, mentionMatch.start) +
						draft.prompt.slice(mentionMatch.end);
					templateInputRef.current?.setPendingCaret(
						mentionMatch.start,
						nextText,
					);
					setTemplateCaret(mentionMatch.start);
					setDraft((prev) => (prev ? { ...prev, prompt: nextText } : prev));
				} else {
					templateInputRef.current?.focusAtEnd();
				}
				return;
			}
			const next = mentionMatch
				? replaceCharTrigger(draft.prompt, mentionMatch, token)
				: (() => {
						const text = replaceTrailingTriggerWithToken(
							draft.prompt,
							"mention",
							token,
						);
						return { text, caret: text.length };
					})();
			templateInputRef.current?.setPendingCaret(next.caret, next.text);
			setTemplateCaret(next.caret);
			setDraft((prev) => (prev ? { ...prev, prompt: next.text } : prev));
		},
		[draft, mentionMatch],
	);

	const attachTemplateSkill = useCallback(
		(skill: AgentSkill) => {
			if (!draft) return;
			const token = encodeSkillToken(skill.id);
			const activeTrigger = skillTrigger ?? slashTrigger;
			setMenuDismissed(true);
			if (draft.prompt.includes(token)) {
				if (activeTrigger) {
					const nextText =
						draft.prompt.slice(0, activeTrigger.start) +
						draft.prompt.slice(activeTrigger.end);
					templateInputRef.current?.setPendingCaret(
						activeTrigger.start,
						nextText,
					);
					setTemplateCaret(activeTrigger.start);
					setDraft((prev) => (prev ? { ...prev, prompt: nextText } : prev));
				} else {
					templateInputRef.current?.focusAtEnd();
				}
				return;
			}
			const next = activeTrigger
				? replaceCharTrigger(draft.prompt, activeTrigger, token)
				: (() => {
						const text = replaceTrailingTriggerWithToken(
							draft.prompt,
							"skill",
							token,
						);
						return { text, caret: text.length };
					})();
			templateInputRef.current?.setPendingCaret(next.caret, next.text);
			setTemplateCaret(next.caret);
			setDraft((prev) => (prev ? { ...prev, prompt: next.text } : prev));
		},
		[draft, skillTrigger, slashTrigger],
	);

	const attachTemplateSlashCommand = useCallback(
		(command: AcpCommand) => {
			if (command.kind === "skill") {
				attachTemplateSkill({
					id: command.name,
					name: command.title,
					description: command.description,
				});
				return;
			}
			if (!draft) return;
			const token = encodeCommandToken(acpCommandInvocation(command));
			setMenuDismissed(true);
			if (draft.prompt.includes(token)) {
				if (slashTrigger) {
					const nextText =
						draft.prompt.slice(0, slashTrigger.start) +
						draft.prompt.slice(slashTrigger.end);
					templateInputRef.current?.setPendingCaret(
						slashTrigger.start,
						nextText,
					);
					setTemplateCaret(slashTrigger.start);
					setDraft((prev) => (prev ? { ...prev, prompt: nextText } : prev));
				} else {
					templateInputRef.current?.focusAtEnd();
				}
				return;
			}
			const next = slashTrigger
				? replaceCharTrigger(draft.prompt, slashTrigger, token)
				: (() => {
						const text = replaceTrailingTriggerWithToken(
							draft.prompt,
							"command",
							token,
						);
						return { text, caret: text.length };
					})();
			templateInputRef.current?.setPendingCaret(next.caret, next.text);
			setTemplateCaret(next.caret);
			setDraft((prev) => (prev ? { ...prev, prompt: next.text } : prev));
		},
		[attachTemplateSkill, draft, slashTrigger],
	);

	const insertTriggerChar = useCallback(
		(triggerChar: "/" | "$" | "@") => {
			if (!draft) return;
			const current = draft.prompt;
			const editorEl = templateInputRef.current?.getEditorElement();
			const isFocused = Boolean(
				editorEl && document.activeElement === editorEl,
			);
			const rawCaret = isFocused
				? (templateInputRef.current?.getCaretOffset() ?? current.length)
				: current.length;
			const caret = Math.max(0, Math.min(current.length, rawCaret));

			const alreadyAtTrigger =
				triggerChar === "@"
					? (() => {
							const match = findMentionTrigger(
								current,
								caret,
								directoryPathSet,
								paperPathSet,
							);
							return Boolean(match && !match.browseRoot && match.query === "");
						})()
					: findInlineCharTrigger(current, caret, triggerChar)?.query === "";

			if (alreadyAtTrigger) {
				if (!isFocused) {
					templateInputRef.current?.focusAtEnd();
				}
				setTemplateCaret(caret);
				setMenuDismissed(false);
				setMentionActiveIndex(0);
				setSkillActiveIndex(0);
				setSlashActiveIndex(0);
				return;
			}

			const before = current.slice(0, caret);
			const after = current.slice(caret);
			const needsSpace = before.length > 0 && !/\s$/.test(before);
			const inserted = `${needsSpace ? " " : ""}${triggerChar}`;
			const nextText = `${before}${inserted}${after}`;
			const nextCaret = before.length + inserted.length;
			templateInputRef.current?.setPendingCaret(nextCaret, nextText);
			setDraft((prev) => (prev ? { ...prev, prompt: nextText } : prev));
			setTemplateCaret(nextCaret);
			setMenuDismissed(false);
			setMentionActiveIndex(0);
			setSkillActiveIndex(0);
			setSlashActiveIndex(0);
		},
		[directoryPathSet, draft, paperPathSet],
	);

	const hiddenSet = useMemo(
		() => new Set<ComposerAddBuiltinId>(hiddenAddMenuIds),
		[hiddenAddMenuIds],
	);

	const customQuickActions = useMemo(
		() => quickActions.filter(isCustomQuickAction),
		[quickActions],
	);
	const availableBuiltinQuickActions = useMemo(
		() =>
			BUILTIN_QUICK_ACTION_DEFS.filter(
				(def) =>
					!quickActions.some(
						(action) =>
							isBuiltinQuickAction(action) && action.builtinId === def.id,
					),
			),
		[quickActions],
	);
	const availableAddMenuTools = useMemo(
		() => addMenuOrder.filter((id) => !hasPinnedBuiltin(quickActions, id)),
		[addMenuOrder, quickActions],
	);
	const availableQuickBarCount =
		availableBuiltinQuickActions.length + availableAddMenuTools.length;

	const autoScrollQuickList = useCallback(
		(event: ReactDragEvent<HTMLElement>) => {
			const scroller = quickListRef.current?.querySelector("ul");
			if (!scroller) return;
			const rect = scroller.getBoundingClientRect();
			const edge = 28;
			if (event.clientY - rect.top < edge) {
				scroller.scrollTop -= 14;
			} else if (rect.bottom - event.clientY < edge) {
				scroller.scrollTop += 14;
			}
		},
		[],
	);

	const canSaveDraft =
		draft !== null &&
		draft.label.trim().length > 0 &&
		draft.prompt.trim().length > 0;

	const handleSaveDraft = useCallback(() => {
		if (!draft || !canSaveDraft) return;
		const label = draft.label.trim();
		const prompt = draft.prompt.trim();
		const saved = draft.builtinId
			? updateBuiltinQuickAction(draft.builtinId, {
					// Saving the localized default must not pin the label to one language.
					label:
						label === t(builtinQuickActionDef(draft.builtinId).labelKey)
							? null
							: label,
					prompt,
				})
			: draft.mode === "edit" && draft.actionId
				? updateQuickAction(draft.actionId, {
						kind: "prompt",
						label,
						prompt,
						showInAddMenu: draft.showInAddMenu ? true : undefined,
					})
				: addQuickAction({
						kind: "prompt",
						label,
						prompt,
						showInAddMenu: draft.showInAddMenu ? true : undefined,
					});

		if (saved) {
			if (editorOnly) {
				onOpenChange(false);
			} else {
				openDraft(null);
			}
		}
	}, [
		addQuickAction,
		canSaveDraft,
		draft,
		editorOnly,
		onOpenChange,
		openDraft,
		t,
		updateBuiltinQuickAction,
		updateQuickAction,
	]);

	const onInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
		if (event.key !== "Enter") return;
		event.preventDefault();
		if (canSaveDraft) {
			handleSaveDraft();
		} else if (draft?.label.trim()) {
			templateInputRef.current?.focusAtEnd();
		}
	};

	const onTemplateKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		if (isImeKeyboardEvent(event)) return;

		if (event.key === "Escape" && menuOpen) {
			event.preventDefault();
			event.stopPropagation();
			setMenuDismissed(true);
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
				leaveTemplateMentionFolder();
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
				enterTemplateMentionFolder(path);
				return;
			}
			if (event.key === "Enter" || (event.key === "Tab" && path)) {
				event.preventDefault();
				if (path) attachTemplateMention(path);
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
			if (event.key === "Enter" || event.key === "Tab") {
				event.preventDefault();
				const skill = skillOptions[skillActiveIndex] ?? skillOptions[0];
				if (skill) attachTemplateSkill(skill);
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
				if (command) attachTemplateSlashCommand(command);
			}
			return;
		}

		if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
			if (canSaveDraft) {
				event.preventDefault();
				handleSaveDraft();
			}
		}
	};

	const renderActionSubtitle = (action: ComposerQuickAction): string => {
		if (action.kind === "builtin") {
			return t("composer.customize.kindBuiltin");
		}
		return inlineMarkupToPlain(action.prompt, {
			labelForPath,
			skillLabel,
			prefixSkill: true,
		})
			.replace(/\s+/g, " ")
			.trim();
	};

	const draftBuiltinModified = useMemo(() => {
		if (!draft?.builtinId) return false;
		const existing = quickActions.find(
			(item): item is ComposerBuiltinQuickAction =>
				isBuiltinQuickAction(item) && item.builtinId === draft.builtinId,
		);
		return existing ? isBuiltinQuickActionModified(existing) : false;
	}, [draft?.builtinId, quickActions]);

	const handleRevertBuiltin = useCallback(() => {
		const builtinId = draft?.builtinId;
		if (!builtinId) return;
		resetBuiltinQuickAction(builtinId);
		const existing = composerQuickActionsStore
			.getState()
			.quickActions.find(
				(item) => isBuiltinQuickAction(item) && item.builtinId === builtinId,
			);
		if (existing && isBuiltinQuickAction(existing)) {
			openDraft(createDraftFromAction(existing, actionDisplayLabel(existing)));
		}
	}, [
		actionDisplayLabel,
		draft?.builtinId,
		openDraft,
		resetBuiltinQuickAction,
	]);

	const revertBuiltinButton = draft?.builtinId ? (
		<Button
			type="button"
			variant="ghost"
			size="sm"
			className="text-muted-foreground hover:text-foreground"
			disabled={!draftBuiltinModified}
			onClick={handleRevertBuiltin}
		>
			<RotateCcw className="size-3.5" />
			{t("composer.customize.revertBuiltin")}
		</Button>
	) : null;

	const hasSlashCompletions =
		uniqueCommands.length > 0 || uniqueSkills.length > 0;
	const hasSkillCompletions = uniqueSkills.length > 0;
	const hasMentionCompletions = mentionCandidates.length > 0;
	const hasAnyCompletionContext =
		hasSlashCompletions || hasSkillCompletions || hasMentionCompletions;

	const renderDraftFields = (activeDraft: ActionDraft) => (
		<>
			{/* Label */}
			<div className="space-y-1.5">
				<Label
					htmlFor={`${baseId}-label`}
					className="text-xs font-medium text-muted-foreground"
				>
					{t("composer.customize.labelField")}
				</Label>
				<Input
					id={`${baseId}-label`}
					value={activeDraft.label}
					onChange={(event) => {
						const nextLabel = event.target.value;
						setDraft((prev) => (prev ? { ...prev, label: nextLabel } : prev));
					}}
					onKeyDown={onInputKeyDown}
					placeholder={t("composer.customize.labelPlaceholder")}
					autoFocus
					className="h-9 bg-background text-xs dark:bg-background/45"
				/>
			</div>

			{/* Rich inline template editor */}
			<div className="space-y-1.5">
				<Label
					id={`${baseId}-prompt-label`}
					htmlFor={`${baseId}-prompt`}
					onClick={() => templateInputRef.current?.focusAtEnd()}
					className="cursor-pointer text-xs font-medium text-muted-foreground"
				>
					{t("composer.customize.promptField")}
				</Label>
				<Popover
					open={menuOpen}
					modal={false}
					onOpenChange={(nextOpen) => {
						if (!nextOpen) setMenuDismissed(true);
					}}
				>
					<PopoverAnchor asChild>
						<div className="rounded-lg border border-input bg-background transition-colors focus-within:border-ring/60 focus-within:ring-2 focus-within:ring-ring/25 dark:bg-background/45">
							{showMentionMenu ? (
								<ComposerMentionMenu
									baseId={baseId}
									mentionBrowseRoot={mentionBrowseRoot}
									mentionOptions={mentionOptions}
									mentionActiveIndex={mentionActiveIndex}
									directoryPathSet={directoryPathSet}
									paperPathSet={paperPathSet}
									labelForPath={labelForPath}
									onLeaveMentionFolder={leaveTemplateMentionFolder}
									onEnterMentionFolder={enterTemplateMentionFolder}
									onAttachMention={attachTemplateMention}
									onMentionActiveIndexChange={setMentionActiveIndex}
								/>
							) : null}
							{showSkillMenu ? (
								<ComposerSkillMenu
									baseId={baseId}
									skillOptions={skillOptions}
									skillActiveIndex={skillActiveIndex}
									onAttachSkill={attachTemplateSkill}
									onSkillActiveIndexChange={setSkillActiveIndex}
								/>
							) : null}
							{showSlashMenu ? (
								<ComposerSlashMenu
									baseId={baseId}
									slashOptions={slashOptions}
									slashActiveIndex={slashActiveIndex}
									onAttachSlashCommand={attachTemplateSlashCommand}
									onSlashActiveIndexChange={setSlashActiveIndex}
								/>
							) : null}
							<div className="px-2.5 py-2">
								<ComposerInlineInput
									ref={templateInputRef}
									id={`${baseId}-prompt`}
									standalone
									value={activeDraft.prompt}
									onValueChange={(nextPrompt) => {
										setDraft((prev) =>
											prev ? { ...prev, prompt: nextPrompt } : prev,
										);
										setMenuDismissed(false);
										setMentionActiveIndex(0);
										setSkillActiveIndex(0);
										setSlashActiveIndex(0);
									}}
									onCaretChange={setTemplateCaret}
									onKeyDown={onTemplateKeyDown}
									labelForPath={labelForPath}
									directoryPaths={directoryPathSet}
									paperPaths={paperPathSet}
									skillLabel={skillLabel}
									skillDescription={skillDescription}
									commandDescription={commandDescription}
									placeholder={t("composer.customize.promptPlaceholder")}
									placeholderClassName="py-0 text-xs leading-5"
									className="min-h-16 max-h-40 py-0 text-xs leading-5"
									aria-labelledby={`${baseId}-prompt-label`}
									aria-expanded={menuOpen}
									aria-autocomplete="list"
									aria-controls={
										showMentionMenu
											? `${baseId}-mention-menu`
											: showSkillMenu
												? `${baseId}-skill-menu`
												: showSlashMenu
													? `${baseId}-slash-menu`
													: undefined
									}
									aria-activedescendant={
										showMentionMenu && mentionOptions.length > 0
											? `${baseId}-mention-option-${mentionActiveIndex}`
											: showSkillMenu
												? `${baseId}-skill-option-${skillActiveIndex}`
												: showSlashMenu
													? `${baseId}-slash-option-${slashActiveIndex}`
													: undefined
									}
								/>
							</div>
							<div className="flex flex-wrap items-center gap-1 border-(--hairline) border-t px-2 py-1">
								{hasAnyCompletionContext ? (
									<>
										{hasSlashCompletions ? (
											<button
												type="button"
												data-composer-trigger-button="true"
												onMouseDown={(event) => event.preventDefault()}
												onClick={() => insertTriggerChar("/")}
												className="apple-press inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-caption text-muted-foreground hover:bg-muted hover:text-foreground"
											>
												<SquareTerminal className="size-3" />
												<span className="font-mono">/</span>
												<span>{t("composer.customize.triggerCommand")}</span>
											</button>
										) : null}
										{hasSkillCompletions ? (
											<button
												type="button"
												data-composer-trigger-button="true"
												onMouseDown={(event) => event.preventDefault()}
												onClick={() => insertTriggerChar("$")}
												className="apple-press inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-caption text-muted-foreground hover:bg-muted hover:text-foreground"
											>
												<Sparkles className="size-3" />
												<span className="font-mono">$</span>
												<span>{t("composer.customize.triggerSkill")}</span>
											</button>
										) : null}
										{hasMentionCompletions ? (
											<button
												type="button"
												data-composer-trigger-button="true"
												onMouseDown={(event) => event.preventDefault()}
												onClick={() => insertTriggerChar("@")}
												className="apple-press inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-caption text-muted-foreground hover:bg-muted hover:text-foreground"
											>
												<AtSign className="size-3" />
												<span>{t("composer.customize.triggerMention")}</span>
											</button>
										) : null}
									</>
								) : (
									<span className="px-0.5 text-caption text-muted-foreground/80">
										{t("composer.customize.templateSessionHint")}
									</span>
								)}
							</div>
						</div>
					</PopoverAnchor>
				</Popover>
			</div>
		</>
	);

	const renderShowInAddMenuCheckbox = (activeDraft: ActionDraft) => (
		<div className="flex items-center gap-2">
			<Checkbox
				id={`${baseId}-show-in-add-menu`}
				checked={activeDraft.showInAddMenu}
				onCheckedChange={(checked) =>
					setDraft((prev) =>
						prev ? { ...prev, showInAddMenu: checked === true } : prev,
					)
				}
			/>
			<Label
				htmlFor={`${baseId}-show-in-add-menu`}
				className="cursor-pointer text-xs font-normal text-muted-foreground hover:text-foreground"
			>
				{t("composer.customize.showInAddMenu")}
			</Label>
		</div>
	);

	const activeEditorDraft = editorOnly ? (draft ?? createEmptyDraft()) : null;

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				className="flex max-h-[82vh] min-w-0 flex-col gap-4 overflow-hidden bg-popover sm:max-w-[31rem]"
				onInteractOutside={(event) => {
					if (
						event.target instanceof HTMLElement &&
						event.target.closest('[data-slot="popover-content"]')
					) {
						event.preventDefault();
					}
				}}
				onEscapeKeyDown={(event) => {
					if (menuOpenRef.current) {
						event.preventDefault();
						setMenuDismissed(true);
						return;
					}
					if (!editorOnly && draft) {
						event.preventDefault();
						openDraft(null);
					}
				}}
			>
				{editorOnly && activeEditorDraft ? (
					<>
						<DialogHeader>
							<DialogTitle className="flex items-center gap-2 text-base font-semibold tracking-[-0.012em]">
								{activeEditorDraft.mode === "edit" ? (
									<Pencil
										className="size-4 text-muted-foreground"
										aria-hidden
									/>
								) : (
									<Zap className="size-4 text-muted-foreground" aria-hidden />
								)}
								<span>
									{activeEditorDraft.mode === "edit"
										? t("composer.customize.editAction")
										: t("composer.customize.newAction")}
								</span>
							</DialogTitle>
						</DialogHeader>

						<div className="agentero-scroll min-h-0 flex-1 space-y-3.5 overflow-y-auto pr-0.5 pb-1">
							{renderDraftFields(activeEditorDraft)}
							{activeEditorDraft.builtinId ? null : (
								<div className="pt-0.5">
									{renderShowInAddMenuCheckbox(activeEditorDraft)}
								</div>
							)}
						</div>

						<DialogFooter className="bg-transparent px-5 py-3.5">
							{revertBuiltinButton}
							<Button
								type="button"
								variant="ghost"
								size="sm"
								onClick={() => onOpenChange(false)}
							>
								{t("composer.customize.cancel")}
							</Button>
							<Button
								type="button"
								size="sm"
								disabled={!canSaveDraft}
								onClick={handleSaveDraft}
							>
								{t("composer.customize.save")}
							</Button>
						</DialogFooter>
					</>
				) : (
					<>
						<DialogHeader>
							<DialogTitle className="flex items-center gap-2 text-base font-semibold tracking-[-0.012em]">
								<SlidersHorizontal
									className="size-4 text-muted-foreground"
									aria-hidden
								/>
								<span>{t("composer.customize.title")}</span>
							</DialogTitle>
						</DialogHeader>

						{/* Sliding segmented control */}
						{!draft ? (
							<SegmentedControl
								role="tablist"
								size="default"
								fullWidth
								ariaLabel={t("composer.customize.title")}
								value={tab}
								className="bg-muted dark:bg-background/60"
								onChange={(next) => {
									setTab(next);
									if (next === "addMenu") openDraft(null);
								}}
								options={[
									{
										value: "quickActions",
										icon: <Zap aria-hidden />,
										label: t("composer.customize.tabQuickActions"),
									},
									{
										value: "addMenu",
										icon: <Plus aria-hidden />,
										label: t("composer.customize.tabAddMenu"),
									},
								]}
							/>
						) : null}

						<div className="agentero-scroll min-h-0 flex-1 overflow-y-auto pr-0.5">
							{tab === "quickActions" ? (
								<div className="space-y-4 pb-1">
									{/* Quick bar visibility toggle */}
									{!draft ? (
										<div className="flex items-center justify-between gap-3 border-(--hairline) border-b px-0.5 pb-3">
											<Label
												htmlFor={`${baseId}-quick-bar-visible`}
												className="cursor-pointer text-[13px] font-medium text-foreground"
											>
												{t("composer.customize.showQuickBar")}
											</Label>
											<Switch
												id={`${baseId}-quick-bar-visible`}
												size="sm"
												checked={quickBarVisible}
												onCheckedChange={setQuickBarVisible}
											/>
										</div>
									) : null}

									{/* Editor sub-view replaces the list while open */}
									{draft ? (
										<div className="space-y-3.5">
											<div className="flex items-center gap-1.5 border-(--hairline) border-b pb-2.5">
												<Button
													type="button"
													variant="ghost"
													size="icon-xs"
													aria-label={t("composer.customize.cancel")}
													onClick={() => openDraft(null)}
												>
													<ChevronLeft className="size-3.5" />
												</Button>
												<span className="min-w-0 flex-1 text-sm font-medium text-foreground">
													{draft.mode === "edit"
														? t("composer.customize.editAction")
														: t("composer.customize.newAction")}
												</span>
												{draft.builtinId ? (
													<span className="shrink-0 text-[11px] font-normal text-muted-foreground/75">
														{t("composer.customize.kindBuiltin")}
													</span>
												) : null}
											</div>

											{renderDraftFields(draft)}

											<div className="flex items-center justify-between gap-2 border-(--hairline) border-t pt-3">
												<div className="min-w-0">
													{draft.builtinId
														? revertBuiltinButton
														: renderShowInAddMenuCheckbox(draft)}
												</div>
												<div className="flex shrink-0 items-center gap-1.5">
													<Button
														type="button"
														variant="ghost"
														size="sm"
														onClick={() => openDraft(null)}
													>
														{t("composer.customize.cancel")}
													</Button>
													<Button
														type="button"
														size="sm"
														disabled={!canSaveDraft}
														onClick={handleSaveDraft}
													>
														{t("composer.customize.save")}
													</Button>
												</div>
											</div>
										</div>
									) : (
										<div className="space-y-2">
											<div className="flex items-center justify-between gap-2 px-0.5">
												<p className="text-xs font-medium text-muted-foreground">
													{t("composer.customize.quickBarEnabledLabel")}
												</p>
												<Button
													type="button"
													variant="ghost"
													size="xs"
													className="shrink-0 text-muted-foreground hover:text-foreground"
													onClick={() => openDraft(createEmptyDraft())}
												>
													{t("composer.customize.addAction")}
												</Button>
											</div>

											{/* Ordered quick actions list */}
											<div
												ref={quickListRef}
												className={cn(
													"overflow-hidden rounded-lg border border-(--hairline) bg-background/50 dark:bg-background/35",
													dragQuickId &&
														"cursor-grabbing select-none border-ring/50",
												)}
											>
												{quickActions.length === 0 ? (
													<p className="px-3 py-6 text-center text-xs text-muted-foreground">
														{t("composer.customize.emptyQuickActions")}
													</p>
												) : (
													<ul className="agentero-scroll max-h-[min(20rem,46vh)] divide-y divide-(--hairline) overflow-y-auto overscroll-contain">
														{quickActions.map((action) => {
															const isBuiltin = action.kind === "builtin";
															const isBuiltinAction =
																isBuiltin || isBuiltinQuickAction(action);
															const isDragged = dragQuickId === action.id;
															const dropTarget =
																dragOverQuick?.id === action.id && !isDragged
																	? dragOverQuick.position
																	: null;
															return (
																<li
																	key={action.id}
																	draggable
																	onDragStart={(event) => {
																		setDragQuickId(action.id);
																		event.dataTransfer.effectAllowed = "move";
																		event.dataTransfer.setData(
																			"text/plain",
																			action.id,
																		);
																	}}
																	onDragOver={(event) => {
																		if (!dragQuickId) {
																			return;
																		}
																		autoScrollQuickList(event);
																		if (isDragged) {
																			return;
																		}
																		event.preventDefault();
																		event.dataTransfer.dropEffect = "move";
																		const rect =
																			event.currentTarget.getBoundingClientRect();
																		const position =
																			event.clientY - rect.top < rect.height / 2
																				? "before"
																				: "after";
																		setDragOverQuick((prev) =>
																			prev?.id === action.id &&
																			prev.position === position
																				? prev
																				: { id: action.id, position },
																		);
																	}}
																	onDragLeave={(event) => {
																		const next = event.relatedTarget;
																		if (
																			next instanceof Node &&
																			event.currentTarget.contains(next)
																		) {
																			return;
																		}
																		setDragOverQuick((prev) =>
																			prev?.id === action.id ? null : prev,
																		);
																	}}
																	onDrop={(event) => {
																		event.preventDefault();
																		if (
																			dragQuickId &&
																			dragQuickId !== action.id
																		) {
																			reorderQuickActions(
																				dragQuickId,
																				action.id,
																				dragOverQuick?.position ?? "before",
																			);
																		}
																		setDragQuickId(null);
																		setDragOverQuick(null);
																	}}
																	onDragEnd={() => {
																		setDragQuickId(null);
																		setDragOverQuick(null);
																	}}
																	className={cn(
																		"group/row relative flex items-center gap-2.5 px-3 py-2.5 transition-[background-color,opacity] duration-(--motion-duration-fast)",
																		!isDragged && "hover:bg-accent/40",
																		dropTarget && "bg-accent/55",
																		isDragged && "bg-card opacity-60",
																	)}
																>
																	{dropTarget ? (
																		<span
																			aria-hidden
																			className={cn(
																				"pointer-events-none absolute inset-x-0 z-10 h-0.5 bg-primary",
																				dropTarget === "before"
																					? "top-0"
																					: "bottom-0",
																			)}
																		/>
																	) : null}
																	<GripVertical
																		aria-hidden
																		className="size-3.5 shrink-0 cursor-grab text-muted-foreground/25 transition-colors group-hover/row:text-muted-foreground/65 active:cursor-grabbing"
																	/>
																	{(() => {
																		const RowIcon = quickActionIcon(action);
																		if (action.kind === "builtin") {
																			return (
																				<RowIcon
																					aria-hidden
																					className="size-3.5 shrink-0 text-muted-foreground"
																				/>
																			);
																		}
																		const currentIconId =
																			quickActionIconId(action);
																		return (
																			<Popover
																				open={iconPickerActionId === action.id}
																				onOpenChange={(next) =>
																					setIconPickerActionId(
																						next ? action.id : null,
																					)
																				}
																			>
																				<PopoverTrigger asChild>
																					<button
																						type="button"
																						aria-label={t(
																							"composer.customize.changeIcon",
																						)}
																						title={t(
																							"composer.customize.changeIcon",
																						)}
																						onClick={(event) =>
																							event.stopPropagation()
																						}
																						onDragStart={(event) =>
																							event.preventDefault()
																						}
																						className="apple-press flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
																					>
																						<RowIcon
																							aria-hidden
																							className="size-3.5"
																						/>
																					</button>
																				</PopoverTrigger>
																				<PopoverContent
																					side="bottom"
																					align="start"
																					sideOffset={6}
																					className="w-auto p-1.5"
																				>
																					<div className="grid grid-cols-6 gap-1">
																						{QUICK_ACTION_ICON_IDS.map(
																							(iconId: QuickActionIconId) => {
																								const OptionIcon =
																									QUICK_ACTION_ICON_MAP[iconId];
																								const active =
																									iconId === currentIconId;
																								return (
																									<button
																										key={iconId}
																										type="button"
																										aria-pressed={active}
																										aria-label={iconId}
																										onClick={() => {
																											if (
																												isBuiltinQuickAction(
																													action,
																												)
																											) {
																												updateBuiltinQuickAction(
																													action.builtinId,
																													{ icon: iconId },
																												);
																											} else {
																												updateQuickAction(
																													action.id,
																													{ icon: iconId },
																												);
																											}
																											setIconPickerActionId(
																												null,
																											);
																										}}
																										className={cn(
																											"apple-press flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
																											active &&
																												"bg-accent text-foreground ring-1 ring-ring/40",
																										)}
																									>
																										<OptionIcon
																											aria-hidden
																											className="size-3.5"
																										/>
																									</button>
																								);
																							},
																						)}
																					</div>
																					{isBuiltinQuickAction(action) &&
																					action.icon ? (
																						<button
																							type="button"
																							onClick={() => {
																								updateBuiltinQuickAction(
																									action.builtinId,
																									{ icon: null },
																								);
																								setIconPickerActionId(null);
																							}}
																							className="apple-press mt-1.5 flex w-full items-center justify-center gap-1 rounded-md border-t border-(--hairline) px-2 pt-1.5 pb-0.5 text-caption text-muted-foreground hover:text-foreground"
																						>
																							<RotateCcw
																								className="size-3"
																								aria-hidden
																							/>
																							{t(
																								"composer.customize.resetIcon",
																							)}
																						</button>
																					) : null}
																				</PopoverContent>
																			</Popover>
																		);
																	})()}
																	<div className="min-w-0 flex-1">
																		<div className="flex min-w-0 items-baseline gap-1.5">
																			<span className="truncate text-[13px] font-medium text-foreground">
																				{actionDisplayLabel(action)}
																			</span>
																			{isCustomQuickAction(action) &&
																			action.showInAddMenu ? (
																				<span className="shrink-0 text-[11px] font-normal text-muted-foreground/70">
																					·{" "}
																					{t(
																						"composer.customize.inAddMenuBadge",
																					)}
																				</span>
																			) : null}
																			{isBuiltinQuickAction(action) ? (
																				<span className="shrink-0 text-[11px] font-normal text-muted-foreground/65">
																					·{" "}
																					{t("composer.customize.kindBuiltin")}
																				</span>
																			) : null}
																		</div>
																		<p className="mt-0.5 truncate text-caption text-muted-foreground/85">
																			{renderActionSubtitle(action)}
																		</p>
																	</div>
																	<div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover/row:opacity-100 focus-within:opacity-100">
																		{!isBuiltin ? (
																			<QuietIconButton
																				type="button"
																				aria-label={t("composer.quickBar.edit")}
																				title={t("composer.quickBar.edit")}
																				onClick={() =>
																					openDraft(
																						createDraftFromAction(
																							action,
																							actionDisplayLabel(action),
																						),
																					)
																				}
																			>
																				<Pencil className="size-3.5" />
																			</QuietIconButton>
																		) : null}
																		<QuietIconButton
																			type="button"
																			tone={
																				isBuiltinAction
																					? "default"
																					: "destructive"
																			}
																			aria-label={
																				isBuiltinAction
																					? t("composer.quickBar.unpin")
																					: t("composer.quickBar.remove")
																			}
																			title={
																				isBuiltinAction
																					? t("composer.quickBar.unpin")
																					: t("composer.quickBar.remove")
																			}
																			onClick={() =>
																				removeQuickAction(action.id)
																			}
																		>
																			{isBuiltinAction ? (
																				<PinOff className="size-3.5" />
																			) : (
																				<Trash2 className="size-3.5" />
																			)}
																		</QuietIconButton>
																	</div>
																</li>
															);
														})}
													</ul>
												)}
											</div>

											{/* Available built-ins and + menu tools */}
											<details className="group pt-1">
												<summary className="flex cursor-pointer list-none items-center justify-between gap-2 rounded-md px-1 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden">
													<span>
														{t("composer.customize.quickBarAvailableLabel")}
														{availableQuickBarCount > 0 ? (
															<span className="ml-1.5 font-normal text-muted-foreground/70 tabular-nums">
																{availableQuickBarCount}
															</span>
														) : null}
													</span>
													<ChevronDown className="size-3.5 shrink-0 transition-transform group-open:rotate-180" />
												</summary>
												<div className="mt-1 space-y-2.5 rounded-lg border border-(--hairline) bg-background/40 p-2.5 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-top-1 duration-(--motion-duration-fast) ease-(--motion-ease-out) motion-reduce:animate-none dark:bg-background/30">
													{availableBuiltinQuickActions.length > 0 ? (
														<div className="space-y-1">
															<p className="px-1 text-caption text-muted-foreground">
																{t(
																	"composer.customize.builtinQuickActionsLabel",
																)}
															</p>
															<div className="grid grid-cols-2 gap-1">
																{availableBuiltinQuickActions.map((def) => {
																	const DefIcon = builtinQuickActionIcon(
																		def.id,
																	);
																	return (
																		<button
																			key={def.id}
																			type="button"
																			onClick={() =>
																				toggleBuiltinQuickAction(def.id)
																			}
																			className="apple-press flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
																		>
																			<DefIcon
																				className="size-3 shrink-0"
																				aria-hidden
																			/>
																			<span className="min-w-0 flex-1 truncate">
																				{t(def.labelKey)}
																			</span>
																			<Plus className="size-3 shrink-0 opacity-50" />
																		</button>
																	);
																})}
															</div>
														</div>
													) : null}

													{availableAddMenuTools.length > 0 ? (
														<div className="space-y-1">
															<p className="px-1 text-caption text-muted-foreground">
																{t("composer.customize.quickBarToolsLabel")}
															</p>
															<div className="grid grid-cols-2 gap-1">
																{availableAddMenuTools.map((builtinId) => {
																	const meta =
																		COMPOSER_ADD_BUILTIN_META[builtinId];
																	const Icon = meta.icon;
																	return (
																		<button
																			key={builtinId}
																			type="button"
																			onClick={() =>
																				togglePinBuiltin(builtinId)
																			}
																			className="apple-press flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
																		>
																			<Icon className="size-3 shrink-0" />
																			<span className="min-w-0 flex-1 truncate">
																				{t(meta.labelKey)}
																			</span>
																			<Plus className="size-3 shrink-0 opacity-50" />
																		</button>
																	);
																})}
															</div>
														</div>
													) : null}

													{availableBuiltinQuickActions.length === 0 &&
													availableAddMenuTools.length === 0 ? (
														<p className="px-1 py-2 text-center text-xs text-muted-foreground">
															{t("composer.customize.quickBarAvailableEmpty")}
														</p>
													) : null}
												</div>
											</details>
										</div>
									)}
								</div>
							) : (
								<div className="space-y-4 pb-1">
									{/* Built-in + menu items */}
									<div className="space-y-1.5">
										<p className="px-0.5 text-xs font-medium text-muted-foreground">
											{t("composer.customize.addMenuBuiltinsTitle")}
										</p>
										<ul className="divide-y divide-(--hairline) overflow-hidden rounded-lg border border-(--hairline) bg-background/50 dark:bg-background/35">
											{addMenuOrder.map((builtinId) => {
												const meta = COMPOSER_ADD_BUILTIN_META[builtinId];
												const Icon = meta.icon;
												const label = t(meta.labelKey);
												const visible = !hiddenSet.has(builtinId);
												const pinned = hasPinnedBuiltin(
													quickActions,
													builtinId,
												);
												return (
													<li
														key={builtinId}
														draggable
														onDragStart={(event) => {
															setDragBuiltinId(builtinId);
															event.dataTransfer.effectAllowed = "move";
															event.dataTransfer.setData(
																"text/plain",
																builtinId,
															);
														}}
														onDragOver={(event) => {
															if (
																!dragBuiltinId ||
																dragBuiltinId === builtinId
															) {
																return;
															}
															event.preventDefault();
															event.dataTransfer.dropEffect = "move";
															if (dragOverBuiltinId !== builtinId) {
																setDragOverBuiltinId(builtinId);
															}
														}}
														onDragLeave={() => {
															if (dragOverBuiltinId === builtinId) {
																setDragOverBuiltinId(null);
															}
														}}
														onDrop={(event) => {
															event.preventDefault();
															if (
																dragBuiltinId &&
																dragBuiltinId !== builtinId
															) {
																reorderAddMenuItems(dragBuiltinId, builtinId);
															}
															setDragBuiltinId(null);
															setDragOverBuiltinId(null);
														}}
														onDragEnd={() => {
															setDragBuiltinId(null);
															setDragOverBuiltinId(null);
														}}
														className={cn(
															"group/row flex items-center gap-2.5 px-3 py-2 transition-colors hover:bg-accent/40",
															!visible && "opacity-55",
															dragOverBuiltinId === builtinId &&
																"bg-accent/55 ring-1 ring-inset ring-primary/40",
															dragBuiltinId === builtinId && "opacity-50",
														)}
													>
														<GripVertical
															aria-hidden
															className="size-3.5 shrink-0 cursor-grab text-muted-foreground/25 transition-colors group-hover/row:text-muted-foreground/65 active:cursor-grabbing"
														/>
														<Icon className="size-3.5 shrink-0 text-muted-foreground" />
														<span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">
															{label}
														</span>
														<div className="flex shrink-0 items-center gap-1.5">
															<Switch
																size="sm"
																checked={visible}
																aria-label={t(
																	"composer.customize.visibleAria",
																	{ label },
																)}
																onCheckedChange={(checked) =>
																	setAddMenuItemVisible(builtinId, checked)
																}
															/>
															<QuietIconButton
																type="button"
																aria-pressed={pinned}
																aria-label={
																	pinned
																		? t("composer.addMenu.unpinFromBar")
																		: t("composer.addMenu.pinToBar")
																}
																title={
																	pinned
																		? t("composer.addMenu.unpinFromBar")
																		: t("composer.addMenu.pinToBar")
																}
																onClick={() => togglePinBuiltin(builtinId)}
																className={cn(
																	"opacity-0 transition-opacity group-hover/row:opacity-100 focus-visible:opacity-100",
																	pinned &&
																		"bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary",
																)}
															>
																{pinned ? (
																	<PinOff className="size-3.5" />
																) : (
																	<Pin className="size-3.5" />
																)}
															</QuietIconButton>
														</div>
													</li>
												);
											})}
										</ul>
									</div>

									{/* Custom quick actions in + menu */}
									<div className="space-y-1.5">
										<p className="px-0.5 text-xs font-medium text-muted-foreground">
											{t("composer.customize.addMenuCustomTitle")}
										</p>
										<div className="overflow-hidden rounded-lg border border-(--hairline) bg-background/50 dark:bg-background/35">
											{customQuickActions.length === 0 ? (
												<p className="px-3 py-4 text-center text-xs text-muted-foreground">
													{t("composer.customize.addMenuCustomEmpty")}
												</p>
											) : (
												<ul className="divide-y divide-(--hairline)">
													{customQuickActions.map((action) => {
														const Icon = quickActionIcon(action);
														return (
															<li
																key={action.id}
																className="flex items-center gap-2.5 px-3 py-2 transition-colors hover:bg-accent/40"
															>
																<Icon className="size-3.5 shrink-0 text-muted-foreground" />
																<div className="min-w-0 flex-1">
																	<p className="truncate text-[13px] font-medium text-foreground">
																		{action.label}
																	</p>
																	<p className="truncate text-caption text-muted-foreground/85">
																		{renderActionSubtitle(action)}
																	</p>
																</div>
																<div className="flex shrink-0 items-center gap-1.5">
																	<Switch
																		size="sm"
																		checked={action.showInAddMenu === true}
																		aria-label={t(
																			"composer.customize.showInAddMenuAria",
																			{ label: action.label },
																		)}
																		onCheckedChange={(checked) =>
																			updateQuickAction(action.id, {
																				showInAddMenu: checked
																					? true
																					: undefined,
																			})
																		}
																	/>
																	<span
																		className="size-6 shrink-0"
																		aria-hidden
																	/>
																</div>
															</li>
														);
													})}
												</ul>
											)}
										</div>
									</div>
								</div>
							)}
						</div>

						{!draft ? (
							<DialogFooter className="bg-transparent px-5 py-3.5 sm:items-center sm:justify-between">
								<Button
									type="button"
									variant="ghost"
									size="sm"
									className="text-muted-foreground hover:text-foreground"
									onClick={() => {
										resetDefaults();
										openDraft(null);
									}}
								>
									<RotateCcw className="size-3.5" />
									<span>{t("composer.customize.resetDefaults")}</span>
								</Button>
								<Button
									type="button"
									size="sm"
									onClick={() => onOpenChange(false)}
								>
									{t("composer.customize.done")}
								</Button>
							</DialogFooter>
						) : null}
					</>
				)}
			</DialogContent>
		</Dialog>
	);
}
