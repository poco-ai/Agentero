/**
 * Global (cross-vault, cross-window) customization for the Agent composer:
 *  - "+" add-menu built-in item ordering and visibility
 *  - Below-composer Quick Actions bar (rich composer templates with inline
 *    /command, $skill, and @mention tokens, plus pinned built-in "+" entries)
 *    and its visibility toggle
 *
 * Persisted in Web Storage (`localStorage`) and synced live across Tauri
 * windows (main, Zen, popout, Settings) via `storage` events and
 * `BroadcastChannel`.
 */

import { createStore } from "zustand/vanilla";
import i18n from "@/i18n";
import {
	COMPOSER_ADD_BUILTIN_IDS,
	type ComposerAddBuiltinId,
	type ComposerAddSection,
	isComposerAddBuiltinId,
	isComposerAddSection,
} from "@/lib/agent/composer-add-menu";
import {
	encodeCommandToken,
	encodeSkillToken,
} from "@/lib/agent/composer-inline-tokens";
import {
	type AcpCommandPrefix,
	acpCommandInvocation,
	normalizeAcpCommandName,
} from "@/lib/agent/slash-commands";
import {
	readJsonStorage,
	type StorageLike,
	writeJsonStorage,
} from "@/lib/platform/storage";
import { STORAGE_KEYS } from "@/lib/platform/storage-registry";

export type { ComposerAddBuiltinId, ComposerAddSection };
export { isComposerAddBuiltinId, isComposerAddSection };

export const DEFAULT_ADD_MENU_BUILTIN_IDS: readonly ComposerAddBuiltinId[] =
	COMPOSER_ADD_BUILTIN_IDS;

export const COMPOSER_QUICK_ACTIONS_STORAGE_KEY =
	STORAGE_KEYS.composerQuickActions;

export const QUICK_ACTION_ICON_IDS = [
	"sparkles",
	"bookOpenText",
	"fileCodeCorner",
	"lightbulb",
	"scanText",
	"clipboardCheck",
	"telescope",
	"penLine",
	"search",
	"fileText",
	"notebookPen",
	"listChecks",
	"quote",
	"compass",
	"flaskConical",
	"brain",
	"code2",
	"languages",
	"messageSquare",
	"bookmark",
	"tag",
	"target",
	"zap",
	"wandSparkles",
] as const;

export type QuickActionIconId = (typeof QUICK_ACTION_ICON_IDS)[number];

const QUICK_ACTION_ICON_ID_SET = new Set<string>(QUICK_ACTION_ICON_IDS);

export function isQuickActionIconId(
	value: unknown,
): value is QuickActionIconId {
	return typeof value === "string" && QUICK_ACTION_ICON_ID_SET.has(value);
}

export type ComposerQuickActionPrompt = {
	id: string;
	label: string;
	kind: "prompt";
	prompt: string;
	showInAddMenu?: boolean;
	icon?: QuickActionIconId;
};

/**
 * Shipped prompt template. Only user overrides are persisted, so an untouched
 * built-in keeps following the code default (label stays localized, template
 * follows template updates).
 */
export type ComposerBuiltinQuickAction = {
	id: string;
	kind: "prompt";
	builtinId: BuiltinQuickActionId;
	/** User override; absent keeps the localized default label. */
	label?: string;
	prompt: string;
	icon?: QuickActionIconId;
};

export type ComposerQuickActionBuiltin = {
	id: string;
	label?: string;
	kind: "builtin";
	builtinId: ComposerAddBuiltinId;
};

export type ComposerCustomQuickAction = ComposerQuickActionPrompt;

export type ComposerPromptQuickAction =
	| ComposerCustomQuickAction
	| ComposerBuiltinQuickAction;

export type ComposerQuickAction =
	| ComposerPromptQuickAction
	| ComposerQuickActionBuiltin;

export const BUILTIN_QUICK_ACTION_IDS = [
	"paperRead",
	"paperHtmlExplainer",
	"evidenceCheck",
	"literatureReview",
	"ideaEvaluation",
	"paperSummary",
	"writingPolish",
] as const;

export type BuiltinQuickActionId = (typeof BUILTIN_QUICK_ACTION_IDS)[number];

export type BuiltinQuickActionDef = {
	id: BuiltinQuickActionId;
	labelKey: `composer.builtinQuickActions.${BuiltinQuickActionId}`;
	promptKey: `composer.builtinQuickActions.${BuiltinQuickActionId}Prompt`;
	skillId?: string;
	/** Shipped in the quick bar until the user removes it. */
	defaultInBar: boolean;
};

export const BUILTIN_QUICK_ACTION_DEFS: readonly BuiltinQuickActionDef[] = [
	{
		id: "paperRead",
		labelKey: "composer.builtinQuickActions.paperRead",
		promptKey: "composer.builtinQuickActions.paperReadPrompt",
		skillId: "paper-reader",
		defaultInBar: true,
	},
	{
		id: "paperHtmlExplainer",
		labelKey: "composer.builtinQuickActions.paperHtmlExplainer",
		promptKey: "composer.builtinQuickActions.paperHtmlExplainerPrompt",
		skillId: "paper-html-explainer",
		defaultInBar: true,
	},
	{
		id: "ideaEvaluation",
		labelKey: "composer.builtinQuickActions.ideaEvaluation",
		promptKey: "composer.builtinQuickActions.ideaEvaluationPrompt",
		skillId: "idea-evaluator",
		defaultInBar: true,
	},
	{
		id: "paperSummary",
		labelKey: "composer.builtinQuickActions.paperSummary",
		promptKey: "composer.builtinQuickActions.paperSummaryPrompt",
		defaultInBar: true,
	},
	{
		id: "evidenceCheck",
		labelKey: "composer.builtinQuickActions.evidenceCheck",
		promptKey: "composer.builtinQuickActions.evidenceCheckPrompt",
		skillId: "agentero-cli",
		defaultInBar: false,
	},
	{
		id: "literatureReview",
		labelKey: "composer.builtinQuickActions.literatureReview",
		promptKey: "composer.builtinQuickActions.literatureReviewPrompt",
		skillId: "deep-research",
		defaultInBar: false,
	},
	{
		id: "writingPolish",
		labelKey: "composer.builtinQuickActions.writingPolish",
		promptKey: "composer.builtinQuickActions.writingPolishPrompt",
		skillId: "research-paper-writing",
		defaultInBar: false,
	},
];

const BUILTIN_QUICK_ACTION_DEF_BY_ID = Object.fromEntries(
	BUILTIN_QUICK_ACTION_DEFS.map((def) => [def.id, def]),
) as Record<BuiltinQuickActionId, BuiltinQuickActionDef>;

const BUILTIN_QUICK_ACTION_ID_SET = new Set<string>(BUILTIN_QUICK_ACTION_IDS);

export function isBuiltinQuickActionId(
	value: unknown,
): value is BuiltinQuickActionId {
	return typeof value === "string" && BUILTIN_QUICK_ACTION_ID_SET.has(value);
}

export function builtinQuickActionDef(
	id: BuiltinQuickActionId,
): BuiltinQuickActionDef {
	return BUILTIN_QUICK_ACTION_DEF_BY_ID[id];
}

/** Default template in the current app language, with the skill token attached when configured. */
export function builtinQuickActionPrompt(id: BuiltinQuickActionId): string {
	const def = builtinQuickActionDef(id);
	const body = i18n.t(`agent:${def.promptKey}`);
	return def.skillId ? `${encodeSkillToken(def.skillId)} ${body}` : body;
}

/** Stable entry id for a built-in quick action. */
export function builtinPromptActionId(id: BuiltinQuickActionId): string {
	return `builtin-qa:${id}`;
}

export function createBuiltinQuickAction(
	id: BuiltinQuickActionId,
): ComposerBuiltinQuickAction {
	return {
		id: builtinPromptActionId(id),
		kind: "prompt",
		builtinId: id,
		prompt: builtinQuickActionPrompt(id),
	};
}

export function isBuiltinQuickAction(
	action: ComposerQuickAction,
): action is ComposerBuiltinQuickAction {
	return (
		action.kind === "prompt" &&
		"builtinId" in action &&
		isBuiltinQuickActionId(action.builtinId)
	);
}

export function isCustomQuickAction(
	action: ComposerQuickAction,
): action is ComposerCustomQuickAction {
	return action.kind === "prompt" && !isBuiltinQuickAction(action);
}

/** True when the user changed the label, icon, or template away from the default. */
export function isBuiltinQuickActionModified(
	action: ComposerBuiltinQuickAction,
): boolean {
	return (
		Boolean(action.label?.trim()) ||
		Boolean(action.icon) ||
		action.prompt !== builtinQuickActionPrompt(action.builtinId)
	);
}

export type ComposerQuickActionInput =
	| (Omit<ComposerQuickActionPrompt, "id"> & { id?: string })
	| (Omit<ComposerQuickActionBuiltin, "id"> & { id?: string });

export type ComposerQuickActionPatch =
	| Partial<Omit<ComposerQuickActionPrompt, "id">>
	| Partial<Omit<ComposerQuickActionBuiltin, "id">>;

export type ComposerQuickActionsPrefs = {
	addMenuOrder: ComposerAddBuiltinId[];
	hiddenAddMenuIds: ComposerAddBuiltinId[];
	/** Built-in quick actions the user removed from the quick bar. */
	hiddenQuickActionIds: BuiltinQuickActionId[];
	quickActions: ComposerQuickAction[];
	quickBarVisible: boolean;
};

export type ComposerQuickActionsState = ComposerQuickActionsPrefs & {
	setAddMenuItemVisible: (id: ComposerAddBuiltinId, visible: boolean) => void;
	reorderAddMenuItems: (
		fromId: ComposerAddBuiltinId,
		toId: ComposerAddBuiltinId,
	) => void;
	addQuickAction: (
		input: ComposerQuickActionInput,
	) => ComposerQuickAction | null;
	updateQuickAction: (
		id: string,
		patch: ComposerQuickActionPatch,
	) => ComposerQuickAction | null;
	removeQuickAction: (id: string) => boolean;
	reorderQuickActions: (
		fromId: string,
		toId: string,
		position?: "before" | "after",
	) => void;
	moveQuickAction: (id: string, direction: -1 | 1) => void;
	togglePinBuiltin: (builtinId: ComposerAddBuiltinId) => boolean;
	toggleBuiltinQuickAction: (builtinId: BuiltinQuickActionId) => boolean;
	updateBuiltinQuickAction: (
		builtinId: BuiltinQuickActionId,
		patch: {
			label?: string | null;
			prompt?: string;
			icon?: QuickActionIconId | null;
		},
	) => boolean;
	resetBuiltinQuickAction: (builtinId: BuiltinQuickActionId) => boolean;
	setQuickBarVisible: (visible: boolean) => void;
	resetDefaults: () => void;
};

export function createDefaultComposerQuickActionsPrefs(): ComposerQuickActionsPrefs {
	return {
		addMenuOrder: [...DEFAULT_ADD_MENU_BUILTIN_IDS],
		hiddenAddMenuIds: [],
		hiddenQuickActionIds: [],
		quickActions: BUILTIN_QUICK_ACTION_DEFS.filter(
			(def) => def.defaultInBar,
		).map((def) => createBuiltinQuickAction(def.id)),
		quickBarVisible: true,
	};
}

/** Stable default id used when pinning a built-in "+" item to the quick bar. */
export function builtinQuickActionId(builtinId: ComposerAddBuiltinId): string {
	return `builtin:${builtinId}`;
}

function createQuickActionId(): string {
	if (
		typeof crypto !== "undefined" &&
		typeof crypto.randomUUID === "function"
	) {
		return `qa-${crypto.randomUUID()}`;
	}
	return `qa-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCommandPrefix(value: unknown): value is AcpCommandPrefix {
	return value === "/" || value === "$";
}

function normalizeAddMenuOrder(raw: unknown): ComposerAddBuiltinId[] {
	const seen = new Set<ComposerAddBuiltinId>();
	const order: ComposerAddBuiltinId[] = [];
	if (Array.isArray(raw)) {
		for (const item of raw) {
			if (isComposerAddBuiltinId(item) && !seen.has(item)) {
				seen.add(item);
				order.push(item);
			}
		}
	}
	for (const id of DEFAULT_ADD_MENU_BUILTIN_IDS) {
		if (!seen.has(id)) {
			seen.add(id);
			order.push(id);
		}
	}
	return order;
}

function normalizeHiddenAddMenuIds(raw: unknown): ComposerAddBuiltinId[] {
	if (!Array.isArray(raw)) return [];
	const seen = new Set<ComposerAddBuiltinId>();
	const hidden: ComposerAddBuiltinId[] = [];
	for (const item of raw) {
		if (isComposerAddBuiltinId(item) && !seen.has(item)) {
			seen.add(item);
			hidden.push(item);
		}
	}
	return hidden;
}

function normalizeHiddenQuickActionIds(raw: unknown): BuiltinQuickActionId[] {
	if (!Array.isArray(raw)) return [];
	const seen = new Set<BuiltinQuickActionId>();
	const hidden: BuiltinQuickActionId[] = [];
	for (const item of raw) {
		if (isBuiltinQuickActionId(item) && !seen.has(item)) {
			seen.add(item);
			hidden.push(item);
		}
	}
	return hidden;
}

function sanitizeBuiltinQuickAction(
	raw: Record<string, unknown>,
): ComposerBuiltinQuickAction | null {
	if (!isBuiltinQuickActionId(raw.builtinId)) return null;
	const label = typeof raw.label === "string" ? raw.label.trim() : "";
	const prompt = typeof raw.prompt === "string" ? raw.prompt.trim() : "";
	const icon = isQuickActionIconId(raw.icon) ? raw.icon : undefined;
	return {
		id: builtinPromptActionId(raw.builtinId),
		kind: "prompt",
		builtinId: raw.builtinId,
		...(label ? { label } : {}),
		...(icon ? { icon } : {}),
		prompt: prompt || builtinQuickActionPrompt(raw.builtinId),
	};
}

function sanitizeQuickAction(
	raw: unknown,
	fallbackId?: string,
): ComposerQuickAction | null {
	if (!isRecord(raw)) return null;
	if (raw.kind === "prompt" && isBuiltinQuickActionId(raw.builtinId)) {
		return sanitizeBuiltinQuickAction(raw);
	}
	const rawId = typeof raw.id === "string" ? raw.id.trim() : "";
	const id = rawId || fallbackId?.trim() || "";
	if (!id) return null;

	const showInAddMenu = raw.showInAddMenu === true ? true : undefined;
	const icon = isQuickActionIconId(raw.icon) ? raw.icon : undefined;

	switch (raw.kind) {
		case "prompt": {
			const label = typeof raw.label === "string" ? raw.label.trim() : "";
			const prompt = typeof raw.prompt === "string" ? raw.prompt : "";
			if (!label || !prompt.trim()) return null;
			return {
				id,
				label,
				kind: "prompt",
				prompt,
				...(showInAddMenu ? { showInAddMenu } : {}),
				...(icon ? { icon } : {}),
			};
		}
		case "skill": {
			// Legacy migration: convert saved standalone skill actions to unified prompt templates.
			const skillId = typeof raw.skillId === "string" ? raw.skillId.trim() : "";
			if (!skillId) return null;
			const label =
				(typeof raw.label === "string" ? raw.label.trim() : "") || skillId;
			const prompt = encodeSkillToken(skillId);
			return showInAddMenu
				? { id, label, kind: "prompt", prompt, showInAddMenu }
				: { id, label, kind: "prompt", prompt };
		}
		case "command": {
			// Legacy migration: convert saved standalone command actions to unified prompt templates.
			const rawCommandName =
				typeof raw.commandName === "string" ? raw.commandName.trim() : "";
			const commandName = normalizeAcpCommandName(rawCommandName);
			if (!commandName) return null;
			const commandPrefix: AcpCommandPrefix = isCommandPrefix(raw.commandPrefix)
				? raw.commandPrefix
				: rawCommandName.startsWith("$")
					? "$"
					: "/";
			const invocation = acpCommandInvocation({
				name: commandName,
				prefix: commandPrefix,
			});
			const label =
				(typeof raw.label === "string" ? raw.label.trim() : "") || invocation;
			const prompt = encodeCommandToken(invocation);
			return showInAddMenu
				? { id, label, kind: "prompt", prompt, showInAddMenu }
				: { id, label, kind: "prompt", prompt };
		}
		case "builtin": {
			if (!isComposerAddBuiltinId(raw.builtinId)) return null;
			const label = typeof raw.label === "string" ? raw.label.trim() : "";
			return label
				? { id, label, kind: "builtin", builtinId: raw.builtinId }
				: { id, kind: "builtin", builtinId: raw.builtinId };
		}
		default:
			return null;
	}
}

function normalizeQuickActions(raw: unknown): ComposerQuickAction[] {
	if (!Array.isArray(raw)) return [];
	const seenIds = new Set<string>();
	const seenBuiltins = new Set<ComposerAddBuiltinId>();
	const seenBuiltinQuickActions = new Set<BuiltinQuickActionId>();
	const actions: ComposerQuickAction[] = [];

	for (const entry of raw) {
		const sanitized = sanitizeQuickAction(entry);
		if (!sanitized) continue;
		if (seenIds.has(sanitized.id)) continue;
		if (sanitized.kind === "builtin") {
			if (seenBuiltins.has(sanitized.builtinId)) continue;
			seenBuiltins.add(sanitized.builtinId);
		}
		if (isBuiltinQuickAction(sanitized)) {
			if (seenBuiltinQuickActions.has(sanitized.builtinId)) continue;
			seenBuiltinQuickActions.add(sanitized.builtinId);
		}
		seenIds.add(sanitized.id);
		actions.push(sanitized);
	}
	return actions;
}

/** Append shipped built-ins the user has neither kept nor removed. */
function seedBuiltinQuickActions(
	actions: ComposerQuickAction[],
	hidden: readonly BuiltinQuickActionId[],
): ComposerQuickAction[] {
	const present = new Set(
		actions.filter(isBuiltinQuickAction).map((action) => action.builtinId),
	);
	const hiddenSet = new Set(hidden);
	const seeded = [...actions];
	for (const def of BUILTIN_QUICK_ACTION_DEFS) {
		if (!def.defaultInBar || present.has(def.id) || hiddenSet.has(def.id)) {
			continue;
		}
		seeded.push(createBuiltinQuickAction(def.id));
	}
	return seeded;
}

/**
 * Sanitize untrusted persisted or imported data into valid composer prefs:
 * deduplicates built-in IDs, appends missing built-in IDs in default order,
 * and drops malformed quick-action entries safely.
 */
export function normalizeComposerQuickActionsPrefs(
	raw: unknown,
): ComposerQuickActionsPrefs {
	if (!isRecord(raw)) return createDefaultComposerQuickActionsPrefs();
	const hiddenQuickActionIds = normalizeHiddenQuickActionIds(
		raw.hiddenQuickActionIds,
	);
	return {
		addMenuOrder: normalizeAddMenuOrder(raw.addMenuOrder),
		hiddenAddMenuIds: normalizeHiddenAddMenuIds(raw.hiddenAddMenuIds),
		hiddenQuickActionIds,
		quickActions: seedBuiltinQuickActions(
			normalizeQuickActions(raw.quickActions),
			hiddenQuickActionIds,
		),
		quickBarVisible:
			typeof raw.quickBarVisible === "boolean" ? raw.quickBarVisible : true,
	};
}

export function readComposerQuickActionsPrefs(
	storage?: StorageLike | null,
): ComposerQuickActionsPrefs {
	const stored =
		storage === undefined
			? readJsonStorage<unknown>(COMPOSER_QUICK_ACTIONS_STORAGE_KEY, null)
			: readJsonStorage<unknown>(
					COMPOSER_QUICK_ACTIONS_STORAGE_KEY,
					null,
					storage,
				);
	return normalizeComposerQuickActionsPrefs(stored);
}

/** Persist built-ins as overrides so untouched entries keep following code defaults. */
function toStoredQuickAction(action: ComposerQuickAction): unknown {
	if (!isBuiltinQuickAction(action)) return action;
	const stored: Record<string, unknown> = {
		id: action.id,
		kind: "prompt",
		builtinId: action.builtinId,
	};
	const label = action.label?.trim();
	if (label) stored.label = label;
	if (action.icon) stored.icon = action.icon;
	if (action.prompt !== builtinQuickActionPrompt(action.builtinId)) {
		stored.prompt = action.prompt;
	}
	return stored;
}

export function writeComposerQuickActionsPrefs(
	prefs: ComposerQuickActionsPrefs,
	storage?: StorageLike | null,
): ComposerQuickActionsPrefs {
	const normalized = normalizeComposerQuickActionsPrefs(prefs);
	const stored = {
		...normalized,
		quickActions: normalized.quickActions.map(toStoredQuickAction),
	};
	if (storage === undefined) {
		writeJsonStorage(COMPOSER_QUICK_ACTIONS_STORAGE_KEY, stored);
	} else {
		writeJsonStorage(COMPOSER_QUICK_ACTIONS_STORAGE_KEY, stored, storage);
	}
	return normalized;
}

function sameIdList<T>(a: readonly T[], b: readonly T[]): boolean {
	return a.length === b.length && a.every((id, index) => id === b[index]);
}

function sameQuickAction(
	a: ComposerQuickAction,
	b: ComposerQuickAction,
): boolean {
	if (a.id !== b.id || a.kind !== b.kind || a.label !== b.label) return false;
	if (isBuiltinQuickAction(a) || isBuiltinQuickAction(b)) {
		if (!isBuiltinQuickAction(a) || !isBuiltinQuickAction(b)) return false;
		return (
			a.builtinId === b.builtinId && a.prompt === b.prompt && a.icon === b.icon
		);
	}
	if (a.kind === "prompt" && b.kind === "prompt") {
		return (
			a.prompt === b.prompt &&
			a.showInAddMenu === b.showInAddMenu &&
			a.icon === b.icon
		);
	}
	if (a.kind === "builtin" && b.kind === "builtin") {
		return a.builtinId === b.builtinId;
	}
	return false;
}

function samePrefs(
	a: ComposerQuickActionsPrefs,
	b: ComposerQuickActionsPrefs,
): boolean {
	return (
		a.quickBarVisible === b.quickBarVisible &&
		sameIdList(a.addMenuOrder, b.addMenuOrder) &&
		sameIdList(a.hiddenAddMenuIds, b.hiddenAddMenuIds) &&
		sameIdList(a.hiddenQuickActionIds, b.hiddenQuickActionIds) &&
		a.quickActions.length === b.quickActions.length &&
		a.quickActions.every((item, index) => {
			const other = b.quickActions[index];
			return other !== undefined && sameQuickAction(item, other);
		})
	);
}

function moveIndex<T>(
	items: readonly T[],
	fromIndex: number,
	toIndex: number,
): T[] {
	if (
		fromIndex < 0 ||
		toIndex < 0 ||
		fromIndex >= items.length ||
		toIndex >= items.length ||
		fromIndex === toIndex
	) {
		return [...items];
	}
	const next = [...items];
	const [moved] = next.splice(fromIndex, 1);
	if (moved !== undefined) {
		next.splice(toIndex, 0, moved);
	}
	return next;
}

/** True when a custom quick action is opted into appearing in the "+" menu. */
export function isQuickActionInAddMenu(
	action: ComposerQuickAction,
): action is ComposerCustomQuickAction {
	return isCustomQuickAction(action) && action.showInAddMenu === true;
}

/** Ordered built-in "+" menu items with hidden items filtered out. */
export function getVisibleAddMenuBuiltins(
	prefs: Pick<ComposerQuickActionsPrefs, "addMenuOrder" | "hiddenAddMenuIds">,
): ComposerAddBuiltinId[] {
	const hidden = new Set(prefs.hiddenAddMenuIds);
	return prefs.addMenuOrder.filter((id) => !hidden.has(id));
}

/** Custom quick actions enabled to also appear inside the "+" menu. */
export function getAddMenuQuickActions(
	prefs: Pick<ComposerQuickActionsPrefs, "quickActions">,
): ComposerCustomQuickAction[] {
	return prefs.quickActions.filter(isQuickActionInAddMenu);
}

/** True when the given built-in "+" item is currently pinned in `quickActions`. */
export function hasPinnedBuiltin(
	quickActions: readonly ComposerQuickAction[],
	builtinId: ComposerAddBuiltinId,
): boolean {
	return quickActions.some(
		(action) => action.kind === "builtin" && action.builtinId === builtinId,
	);
}

function extractPrefs(
	state: ComposerQuickActionsPrefs,
): ComposerQuickActionsPrefs {
	return {
		addMenuOrder: state.addMenuOrder,
		hiddenAddMenuIds: state.hiddenAddMenuIds,
		hiddenQuickActionIds: state.hiddenQuickActionIds,
		quickActions: state.quickActions,
		quickBarVisible: state.quickBarVisible,
	};
}

const initialPrefs = readComposerQuickActionsPrefs();

export const composerQuickActionsStore = createStore<ComposerQuickActionsState>(
	(set, get) => {
		const commit = (next: ComposerQuickActionsPrefs): void => {
			const current = extractPrefs(get());
			const normalized = normalizeComposerQuickActionsPrefs(next);
			if (samePrefs(current, normalized)) return;
			writeComposerQuickActionsPrefs(normalized);
			set(normalized);
		};

		return {
			...initialPrefs,

			setAddMenuItemVisible: (id, visible) => {
				if (!isComposerAddBuiltinId(id)) return;
				const current = extractPrefs(get());
				const isHidden = current.hiddenAddMenuIds.includes(id);
				if (visible && !isHidden) return;
				if (!visible && isHidden) return;
				const hiddenAddMenuIds = visible
					? current.hiddenAddMenuIds.filter((entry) => entry !== id)
					: [...current.hiddenAddMenuIds, id];
				commit({ ...current, hiddenAddMenuIds });
			},

			reorderAddMenuItems: (fromId, toId) => {
				if (fromId === toId) return;
				const current = extractPrefs(get());
				const fromIndex = current.addMenuOrder.indexOf(fromId);
				const toIndex = current.addMenuOrder.indexOf(toId);
				if (fromIndex === -1 || toIndex === -1) return;
				commit({
					...current,
					addMenuOrder: moveIndex(current.addMenuOrder, fromIndex, toIndex),
				});
			},

			addQuickAction: (input) => {
				const current = extractPrefs(get());
				if (input.kind === "builtin") {
					const existing = current.quickActions.find(
						(action) =>
							action.kind === "builtin" && action.builtinId === input.builtinId,
					);
					if (existing) return existing;
				}
				const fallbackId =
					input.kind === "builtin"
						? builtinQuickActionId(input.builtinId)
						: createQuickActionId();
				const sanitized = sanitizeQuickAction(input, fallbackId);
				if (!sanitized) return null;
				if (current.quickActions.some((action) => action.id === sanitized.id)) {
					return null;
				}
				commit({
					...current,
					quickActions: [...current.quickActions, sanitized],
				});
				return sanitized;
			},

			updateQuickAction: (id, patch) => {
				const current = extractPrefs(get());
				const index = current.quickActions.findIndex(
					(action) => action.id === id,
				);
				if (index === -1) return null;
				const existing = current.quickActions[index];
				if (!existing) return null;
				// Built-in templates are edited through updateBuiltinQuickAction so
				// their overrides stay separate from the code defaults.
				if (isBuiltinQuickAction(existing)) return null;

				const targetKind = patch.kind ?? existing.kind;
				const candidate =
					targetKind === existing.kind
						? { ...existing, ...patch, id: existing.id }
						: {
								...patch,
								id: existing.id,
								kind: targetKind,
								label: patch.label ?? existing.label,
								...("showInAddMenu" in patch
									? { showInAddMenu: patch.showInAddMenu }
									: existing.kind !== "builtin"
										? { showInAddMenu: existing.showInAddMenu }
										: {}),
							};

				const sanitized = sanitizeQuickAction(candidate, existing.id);
				if (!sanitized) return null;
				if (
					sanitized.kind === "builtin" &&
					current.quickActions.some(
						(action, i) =>
							i !== index &&
							action.kind === "builtin" &&
							action.builtinId === sanitized.builtinId,
					)
				) {
					return null;
				}

				const quickActions = [...current.quickActions];
				quickActions[index] = sanitized;
				commit({ ...current, quickActions });
				return sanitized;
			},

			removeQuickAction: (id) => {
				const current = extractPrefs(get());
				const target = current.quickActions.find((action) => action.id === id);
				if (!target) return false;
				commit({
					...current,
					quickActions: current.quickActions.filter(
						(action) => action.id !== id,
					),
					hiddenQuickActionIds: isBuiltinQuickAction(target)
						? [...current.hiddenQuickActionIds, target.builtinId]
						: current.hiddenQuickActionIds,
				});
				return true;
			},

			reorderQuickActions: (fromId, toId, position = "before") => {
				if (fromId === toId) return;
				const current = extractPrefs(get());
				const fromIndex = current.quickActions.findIndex(
					(action) => action.id === fromId,
				);
				if (
					fromIndex === -1 ||
					!current.quickActions.some((action) => action.id === toId)
				) {
					return;
				}
				const next = [...current.quickActions];
				const [moved] = next.splice(fromIndex, 1);
				if (moved === undefined) return;
				const targetIndex = next.findIndex((action) => action.id === toId);
				next.splice(
					position === "after" ? targetIndex + 1 : targetIndex,
					0,
					moved,
				);
				commit({ ...current, quickActions: next });
			},

			moveQuickAction: (id, direction) => {
				const current = extractPrefs(get());
				const index = current.quickActions.findIndex(
					(action) => action.id === id,
				);
				const targetIndex = index + direction;
				if (
					index === -1 ||
					targetIndex < 0 ||
					targetIndex >= current.quickActions.length
				) {
					return;
				}
				commit({
					...current,
					quickActions: moveIndex(current.quickActions, index, targetIndex),
				});
			},

			togglePinBuiltin: (builtinId) => {
				if (!isComposerAddBuiltinId(builtinId)) return false;
				const current = extractPrefs(get());
				const existing = current.quickActions.find(
					(action) =>
						action.kind === "builtin" && action.builtinId === builtinId,
				);
				if (existing) {
					commit({
						...current,
						quickActions: current.quickActions.filter(
							(action) => action.id !== existing.id,
						),
					});
					return false;
				}
				const pinned: ComposerQuickActionBuiltin = {
					id: builtinQuickActionId(builtinId),
					kind: "builtin",
					builtinId,
				};
				commit({
					...current,
					quickActions: [...current.quickActions, pinned],
				});
				return true;
			},

			toggleBuiltinQuickAction: (builtinId) => {
				if (!isBuiltinQuickActionId(builtinId)) return false;
				const current = extractPrefs(get());
				const existing = current.quickActions.find(
					(action) =>
						isBuiltinQuickAction(action) && action.builtinId === builtinId,
				);
				if (existing) {
					commit({
						...current,
						quickActions: current.quickActions.filter(
							(action) => action.id !== existing.id,
						),
						hiddenQuickActionIds: [...current.hiddenQuickActionIds, builtinId],
					});
					return false;
				}
				commit({
					...current,
					quickActions: [
						...current.quickActions,
						createBuiltinQuickAction(builtinId),
					],
					hiddenQuickActionIds: current.hiddenQuickActionIds.filter(
						(id) => id !== builtinId,
					),
				});
				return true;
			},

			updateBuiltinQuickAction: (builtinId, patch) => {
				if (!isBuiltinQuickActionId(builtinId)) return false;
				const current = extractPrefs(get());
				const index = current.quickActions.findIndex(
					(action) =>
						isBuiltinQuickAction(action) && action.builtinId === builtinId,
				);
				const existing = current.quickActions[index];
				if (!existing || !isBuiltinQuickAction(existing)) return false;
				const prompt =
					patch.prompt === undefined ? existing.prompt : patch.prompt.trim();
				if (!prompt) return false;
				const label =
					patch.label === undefined
						? existing.label
						: (patch.label?.trim() ?? "");
				const icon =
					patch.icon === undefined
						? existing.icon
						: patch.icon && isQuickActionIconId(patch.icon)
							? patch.icon
							: undefined;
				const quickActions = [...current.quickActions];
				quickActions[index] = {
					id: existing.id,
					kind: "prompt",
					builtinId,
					prompt,
					...(label ? { label } : {}),
					...(icon ? { icon } : {}),
				};
				commit({ ...current, quickActions });
				return true;
			},

			resetBuiltinQuickAction: (builtinId) => {
				if (!isBuiltinQuickActionId(builtinId)) return false;
				const current = extractPrefs(get());
				const index = current.quickActions.findIndex(
					(action) =>
						isBuiltinQuickAction(action) && action.builtinId === builtinId,
				);
				if (index === -1) return false;
				const quickActions = [...current.quickActions];
				quickActions[index] = createBuiltinQuickAction(builtinId);
				commit({ ...current, quickActions });
				return true;
			},

			setQuickBarVisible: (visible) => {
				const current = extractPrefs(get());
				const nextVisible = Boolean(visible);
				if (current.quickBarVisible === nextVisible) return;
				commit({ ...current, quickBarVisible: nextVisible });
			},

			resetDefaults: () => {
				const defaults = createDefaultComposerQuickActionsPrefs();
				writeComposerQuickActionsPrefs(defaults);
				set(defaults);
			},
		};
	},
);

export function reloadComposerQuickActions(
	storage?: StorageLike | null,
): ComposerQuickActionsPrefs {
	const next = readComposerQuickActionsPrefs(storage);
	const current = extractPrefs(composerQuickActionsStore.getState());
	if (!samePrefs(current, next)) {
		composerQuickActionsStore.setState(next);
	}
	return next;
}

/**
 * Subscribe to cross-window `storage` updates and i18n language switches so
 * untouched built-in quick actions re-resolve in the active locale.
 * Started explicitly from app bootstrap (zero import-time side effects).
 */
export function startComposerQuickActionsSync(): () => void {
	const onStorage = (event: StorageEvent) => {
		if (
			event.key === COMPOSER_QUICK_ACTIONS_STORAGE_KEY ||
			event.key === null
		) {
			reloadComposerQuickActions();
		}
	};
	const onLanguageChanged = () => {
		reloadComposerQuickActions();
	};
	const hasWindow =
		typeof window !== "undefined" &&
		typeof window.addEventListener === "function";
	if (hasWindow) {
		window.addEventListener("storage", onStorage);
	}
	i18n.on("languageChanged", onLanguageChanged);
	return () => {
		if (hasWindow) {
			window.removeEventListener("storage", onStorage);
		}
		i18n.off("languageChanged", onLanguageChanged);
	};
}
