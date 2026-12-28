import { useComposerQuickActions } from "@/hooks/use-app-stores";
/**
 * Composer "+" menu. One surface for every input the triggers already accept:
 * images / library import, Vault papers and files, Plaza entries, skills,
 * agent commands, and optional custom quick actions. Hovering a group swaps
 * the searchable list on the right.
 */

import {
	Check,
	ChevronRight,
	FileText,
	FileUp,
	ImageIcon,
	type LucideIcon,
	MessageSquareText,
	Pin,
	Plus,
	ScrollText,
	Search,
	SlidersHorizontal,
	Sparkles,
	SquareTerminal,
	Telescope,
	Zap,
} from "lucide-react";
import type {
	ComponentProps,
	KeyboardEvent as ReactKeyboardEvent,
	ReactNode,
} from "react";
import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { PromptInputButton } from "@/components/agent/composer/prompt-input";
import { ContextPathIcon } from "@/components/agent/context-path-icon";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import type { AgentSkill } from "@/lib/agent";
import {
	type ComposerAddBuiltinId,
	type ComposerAddCommandItem,
	type ComposerAddMenuData,
	type ComposerAddPathItem,
	type ComposerAddSection,
	type ComposerAddSkillItem,
	filterComposerAddMenuItems,
	isComposerAddSection,
} from "@/lib/agent/composer-add-menu";
import {
	extractMentionPaths,
	extractSkillIds,
	inlineMarkupToPlain,
} from "@/lib/agent/composer-inline-tokens";
import {
	type ComposerCustomQuickAction,
	type ComposerQuickActionBuiltin,
	getAddMenuQuickActions,
	getVisibleAddMenuBuiltins,
} from "@/lib/agent/composer-quick-actions";
import type { AcpCommand } from "@/lib/agent/slash-commands";
import { cn } from "@/lib/core/utils";
import { importLocalPdf } from "@/lib/paper/import-actions";
import { useComposerImageAttach } from "./composer-attachments";
import { cleanSkillDisplayName } from "./composer-inline-dom";

type AddMenuBuiltinLabelKey =
	| "composer.addMenu.image"
	| "composer.addMenu.importPdf"
	| "composer.addMenu.papers"
	| "composer.addMenu.files"
	| "composer.addMenu.arxiv"
	| "composer.addMenu.skills"
	| "composer.addMenu.commands";

export const COMPOSER_ADD_BUILTIN_META: Record<
	ComposerAddBuiltinId,
	{ icon: LucideIcon; labelKey: AddMenuBuiltinLabelKey }
> = {
	image: { icon: ImageIcon, labelKey: "composer.addMenu.image" },
	importPdf: { icon: FileUp, labelKey: "composer.addMenu.importPdf" },
	papers: { icon: ScrollText, labelKey: "composer.addMenu.papers" },
	files: { icon: FileText, labelKey: "composer.addMenu.files" },
	arxiv: { icon: Telescope, labelKey: "composer.addMenu.arxiv" },
	skills: { icon: Sparkles, labelKey: "composer.addMenu.skills" },
	commands: { icon: SquareTerminal, labelKey: "composer.addMenu.commands" },
};

type AddMenuSubSection = ComposerAddSection | "quickActions";

type RootMenuItem =
	| { kind: "builtin"; builtinId: ComposerAddBuiltinId }
	| { kind: "quickActions" }
	| { kind: "customize" };

type ComposerAddQuickActionItem = {
	action: ComposerCustomQuickAction;
	label: string;
	hint: string | null;
	searchText: string;
};

function quickActionPreviewHint(
	action: ComposerCustomQuickAction,
	formatPrompt: (markup: string) => string,
): string | null {
	const singleLine = formatPrompt(action.prompt).replace(/\s+/g, " ").trim();
	return singleLine || null;
}

function MenuRow({
	className,
	active,
	...props
}: ComponentProps<"button"> & { active?: boolean }) {
	return (
		<button
			type="button"
			data-add-active={active ? "true" : undefined}
			className={cn(
				// Highlight is single-sourced from `active` (mouse enter, focus and
				// arrows all write it); a separate :hover / :focus-visible background
				// would leave a stale second highlight after keyboard moves.
				"flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm outline-none select-none disabled:pointer-events-none disabled:opacity-50",
				active && "bg-muted",
				className,
			)}
			{...props}
		/>
	);
}

function RowText({ label, hint }: { label: string; hint?: string | null }) {
	return (
		<span className="flex min-w-0 flex-1 flex-col">
			<span className="truncate">{label}</span>
			{hint ? (
				<span className="truncate text-muted-foreground text-xs">{hint}</span>
			) : null}
		</span>
	);
}

function PathRows({
	items,
	activeIndex,
	attachedLabel,
	directoryPaths,
	paperPaths,
	onActive,
	onPick,
}: {
	items: ComposerAddPathItem[];
	activeIndex: number;
	attachedLabel: string;
	directoryPaths: ReadonlySet<string>;
	paperPaths: ReadonlySet<string>;
	onActive: (index: number) => void;
	onPick: (item: ComposerAddPathItem) => void;
}) {
	return items.map((item, index) => (
		<MenuRow
			key={item.path}
			active={activeIndex === index}
			disabled={item.attached}
			onFocus={() => onActive(index)}
			onMouseEnter={() => onActive(index)}
			onClick={() => onPick(item)}
			title={item.attached ? attachedLabel : item.path}
		>
			<ContextPathIcon
				path={item.path}
				directoryPaths={directoryPaths}
				paperPaths={paperPaths}
			/>
			<RowText label={item.label} hint={item.hint} />
			{item.attached ? (
				<Check className="size-3.5 shrink-0 text-muted-foreground" />
			) : null}
		</MenuRow>
	));
}

function scrollActiveRowIntoView(list: HTMLDivElement | null) {
	window.requestAnimationFrame(() => {
		const active = list?.querySelector<HTMLElement>('[data-add-active="true"]');
		if (!list || !active) return;
		// Scroll the list only; scrollIntoView would also move the page and
		// make the anchored popover jump.
		const listRect = list.getBoundingClientRect();
		const activeRect = active.getBoundingClientRect();
		if (activeRect.top < listRect.top) {
			list.scrollTop -= listRect.top - activeRect.top;
		} else if (activeRect.bottom > listRect.bottom) {
			list.scrollTop += activeRect.bottom - listRect.bottom;
		}
	});
}

const EMPTY_FILTERED_SECTION_DATA = {
	papers: [] as ComposerAddPathItem[],
	files: [] as ComposerAddPathItem[],
	arxiv: [] as ComposerAddPathItem[],
	skills: [] as ComposerAddSkillItem[],
	commands: [] as ComposerAddCommandItem[],
	quickActionItems: [] as ComposerAddQuickActionItem[],
};

function useFilteredAddSectionData(
	data: ComposerAddMenuData,
	query: string,
	quickActions: readonly ComposerCustomQuickAction[] = [],
	formatPrompt: (markup: string) => string = inlineMarkupToPlain,
	enabled = true,
) {
	const papers = useMemo(
		() => (enabled ? filterComposerAddMenuItems(data.papers, query) : []),
		[data.papers, enabled, query],
	);
	const files = useMemo(
		() => (enabled ? filterComposerAddMenuItems(data.files, query) : []),
		[data.files, enabled, query],
	);
	const arxiv = useMemo(
		() => (enabled ? filterComposerAddMenuItems(data.arxiv, query) : []),
		[data.arxiv, enabled, query],
	);
	const skills = useMemo(
		() => (enabled ? filterComposerAddMenuItems(data.skills, query) : []),
		[data.skills, enabled, query],
	);
	const commands = useMemo(
		() => (enabled ? filterComposerAddMenuItems(data.commands, query) : []),
		[data.commands, enabled, query],
	);
	const quickActionItems = useMemo<ComposerAddQuickActionItem[]>(() => {
		if (!enabled) return [];
		const mapped = quickActions.map((action) => {
			const hint = quickActionPreviewHint(action, formatPrompt);
			const tokensMeta = [
				...extractMentionPaths(action.prompt),
				...extractSkillIds(action.prompt),
			].join(" ");
			return {
				action,
				label: action.label,
				hint,
				searchText:
					`${action.label} ${hint ?? ""} ${tokensMeta}`.toLocaleLowerCase(),
			};
		});
		return filterComposerAddMenuItems(mapped, query);
	}, [enabled, formatPrompt, query, quickActions]);

	if (!enabled) return EMPTY_FILTERED_SECTION_DATA;
	return { papers, files, arxiv, skills, commands, quickActionItems };
}

function ComposerAddSectionList({
	section,
	filtered,
	activeIndex,
	directoryPaths,
	paperPaths,
	onActive,
	onPickPath,
	onPickSkill,
	onPickCommand,
	onPickQuickAction,
}: {
	section: AddMenuSubSection;
	filtered: ReturnType<typeof useFilteredAddSectionData>;
	activeIndex: number;
	directoryPaths: ReadonlySet<string>;
	paperPaths: ReadonlySet<string>;
	onActive: (index: number) => void;
	onPickPath: (item: ComposerAddPathItem) => void;
	onPickSkill: (item: ComposerAddSkillItem) => void;
	onPickCommand: (item: ComposerAddCommandItem) => void;
	onPickQuickAction?: (item: ComposerAddQuickActionItem) => void;
}) {
	const { t } = useTranslation("agent");
	const pathItems =
		section === "papers"
			? filtered.papers
			: section === "files"
				? filtered.files
				: section === "arxiv"
					? filtered.arxiv
					: null;
	const visibleCount = pathItems
		? pathItems.length
		: section === "skills"
			? filtered.skills.length
			: section === "commands"
				? filtered.commands.length
				: filtered.quickActionItems.length;

	if (visibleCount === 0) {
		return (
			<div className="px-2 py-3 text-muted-foreground text-xs">
				{t("composer.addMenu.empty")}
			</div>
		);
	}
	if (pathItems) {
		return (
			<PathRows
				items={pathItems}
				activeIndex={activeIndex}
				attachedLabel={t("composer.addMenu.attached")}
				directoryPaths={directoryPaths}
				paperPaths={paperPaths}
				onActive={onActive}
				onPick={onPickPath}
			/>
		);
	}
	if (section === "skills") {
		return filtered.skills.map((item, index) => (
			<MenuRow
				key={item.skill.id}
				active={activeIndex === index}
				disabled={item.attached}
				onFocus={() => onActive(index)}
				onMouseEnter={() => onActive(index)}
				onClick={() => onPickSkill(item)}
				title={item.attached ? t("composer.addMenu.attached") : item.label}
			>
				<Sparkles className="size-3.5 shrink-0 text-muted-foreground" />
				<RowText label={cleanSkillDisplayName(item.label)} hint={item.hint} />
				{item.attached ? (
					<Check className="size-3.5 shrink-0 text-muted-foreground" />
				) : null}
			</MenuRow>
		));
	}
	if (section === "commands") {
		return filtered.commands.map((item, index) => (
			<MenuRow
				key={item.command.id}
				active={activeIndex === index}
				onFocus={() => onActive(index)}
				onMouseEnter={() => onActive(index)}
				onClick={() => onPickCommand(item)}
				title={item.command.name}
			>
				<span className="shrink-0 font-mono text-muted-foreground">
					{item.prefix}
				</span>
				<RowText label={item.command.title} hint={item.hint} />
			</MenuRow>
		));
	}
	return filtered.quickActionItems.map((item, index) => (
		<MenuRow
			key={item.action.id}
			active={activeIndex === index}
			onFocus={() => onActive(index)}
			onMouseEnter={() => onActive(index)}
			onClick={() => onPickQuickAction?.(item)}
			title={item.hint ?? item.label}
		>
			<MessageSquareText className="size-3.5 shrink-0 text-muted-foreground" />
			<RowText label={item.label} hint={item.hint} />
		</MenuRow>
	));
}

type ComposerAddSectionPopoverProps = {
	section: ComposerAddSection;
	disabled?: boolean;
	data: ComposerAddMenuData;
	directoryPaths: ReadonlySet<string>;
	paperPaths: ReadonlySet<string>;
	onAttachPath: (path: string) => void;
	onAttachSkill: (skill: AgentSkill) => void;
	onAttachCommand: (command: AcpCommand) => void;
	/** Trigger element (must forward DOM props & ref for Radix `asChild`). */
	children: ReactNode;
};

/**
 * Reusable searchable section picker popover, used by pinned built-in section
 * chips in `ComposerQuickBar` so they share the exact list and keyboard
 * behavior as the "+" menu's second-level pane.
 */
export function ComposerAddSectionPopover({
	section,
	disabled,
	data,
	directoryPaths,
	paperPaths,
	onAttachPath,
	onAttachSkill,
	onAttachCommand,
	children,
}: ComposerAddSectionPopoverProps) {
	const { t } = useTranslation("agent");
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	const [activeIndex, setActiveIndex] = useState(0);
	const searchRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const pickedRef = useRef(false);

	const isOpen = !disabled && open;
	const filtered = useFilteredAddSectionData(
		data,
		query,
		undefined,
		undefined,
		isOpen,
	);
	const pathItems =
		section === "papers"
			? filtered.papers
			: section === "files"
				? filtered.files
				: section === "arxiv"
					? filtered.arxiv
					: null;
	const visibleCount = pathItems
		? pathItems.length
		: section === "skills"
			? filtered.skills.length
			: filtered.commands.length;
	const safeActiveIndex =
		visibleCount > 0 ? Math.min(activeIndex, visibleCount - 1) : 0;

	const close = (picked = false) => {
		pickedRef.current = picked;
		setOpen(false);
	};

	const pickPath = (item: ComposerAddPathItem) => {
		if (item.attached) return;
		close(true);
		onAttachPath(item.path);
	};

	const pickSkill = (item: ComposerAddSkillItem) => {
		if (item.attached) return;
		close(true);
		onAttachSkill(item.skill);
	};

	const pickCommand = (item: ComposerAddCommandItem) => {
		close(true);
		onAttachCommand(item.command);
	};

	const pickActive = () => {
		if (pathItems) {
			const item = pathItems[safeActiveIndex];
			if (item) pickPath(item);
			return;
		}
		if (section === "skills") {
			const item = filtered.skills[safeActiveIndex];
			if (item) pickSkill(item);
			return;
		}
		const item = filtered.commands[safeActiveIndex];
		if (item) pickCommand(item);
	};

	const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		switch (event.key) {
			case "ArrowDown":
				event.preventDefault();
				if (visibleCount === 0) return;
				setActiveIndex((index) => (index + 1) % visibleCount);
				scrollActiveRowIntoView(listRef.current);
				return;
			case "ArrowUp":
				event.preventDefault();
				if (visibleCount === 0) return;
				setActiveIndex((index) => (index - 1 + visibleCount) % visibleCount);
				scrollActiveRowIntoView(listRef.current);
				return;
			case "Enter":
				event.preventDefault();
				pickActive();
				return;
			case "Escape":
				event.preventDefault();
				close();
				return;
			default:
				return;
		}
	};

	const sectionLabel = t(COMPOSER_ADD_BUILTIN_META[section].labelKey);

	return (
		<Popover
			open={disabled ? false : open}
			modal={false}
			onOpenChange={(next) => {
				if (disabled && next) return;
				setOpen(next);
				if (next) {
					setQuery("");
					setActiveIndex(0);
				}
			}}
		>
			<PopoverTrigger asChild>{children}</PopoverTrigger>
			{isOpen ? (
				<PopoverContent
					side="top"
					align="start"
					sideOffset={6}
					collisionPadding={8}
					aria-label={sectionLabel}
					onKeyDown={onKeyDown}
					onOpenAutoFocus={(event) => {
						event.preventDefault();
						searchRef.current?.focus({ preventScroll: true });
					}}
					onCloseAutoFocus={(event) => {
						if (!pickedRef.current) return;
						pickedRef.current = false;
						event.preventDefault();
					}}
					className="w-72 max-w-[calc(100vw-1rem)] gap-0 overflow-hidden p-0"
				>
					<div className="flex shrink-0 items-center gap-2 border-border/60 border-b px-2.5 py-2">
						<Search className="size-3.5 shrink-0 text-muted-foreground" />
						<input
							ref={searchRef}
							value={query}
							onChange={(event) => {
								setQuery(event.target.value);
								setActiveIndex(0);
								scrollActiveRowIntoView(listRef.current);
							}}
							placeholder={t("composer.addMenu.search", {
								section: sectionLabel,
							})}
							className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
						/>
					</div>
					<div
						ref={listRef}
						className="max-h-64 min-h-0 flex-1 overflow-y-auto p-1"
					>
						<ComposerAddSectionList
							section={section}
							filtered={filtered}
							activeIndex={safeActiveIndex}
							directoryPaths={directoryPaths}
							paperPaths={paperPaths}
							onActive={setActiveIndex}
							onPickPath={pickPath}
							onPickSkill={pickSkill}
							onPickCommand={pickCommand}
						/>
					</div>
				</PopoverContent>
			) : null}
		</Popover>
	);
}

export function ComposerAddMenu({
	disabled,
	data,
	directoryPaths,
	paperPaths,
	labelForPath,
	skills,
	onAttachPath,
	onAttachSkill,
	onAttachCommand,
	onRunQuickAction,
	onOpenCustomize,
}: {
	disabled?: boolean;
	data: ComposerAddMenuData;
	directoryPaths: ReadonlySet<string>;
	paperPaths: ReadonlySet<string>;
	labelForPath?: (path: string) => string;
	skills?: readonly AgentSkill[];
	onAttachPath: (path: string) => void;
	onAttachSkill: (skill: AgentSkill) => void;
	onAttachCommand: (command: AcpCommand) => void;
	onRunQuickAction: (action: ComposerCustomQuickAction) => void;
	onOpenCustomize: (tab: "quickActions" | "addMenu") => void;
}) {
	const { t } = useTranslation("agent");
	const addMenuOrder = useComposerQuickActions((s) => s.addMenuOrder);
	const hiddenAddMenuIds = useComposerQuickActions((s) => s.hiddenAddMenuIds);
	const quickActions = useComposerQuickActions((s) => s.quickActions);
	const togglePinBuiltin = useComposerQuickActions((s) => s.togglePinBuiltin);

	const [open, setOpen] = useState(false);
	const [level, setLevel] = useState<"root" | "sub">("root");
	const [rootIndex, setRootIndex] = useState(0);
	const [section, setSection] = useState<AddMenuSubSection | null>(null);
	const [query, setQuery] = useState("");
	const [activeIndex, setActiveIndex] = useState(0);
	const menuRef = useRef<HTMLDivElement>(null);
	const searchRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const pickedRef = useRef(false);
	const { attachImages, picking } = useComposerImageAttach(disabled);

	const visibleBuiltins = useMemo(
		() => getVisibleAddMenuBuiltins({ addMenuOrder, hiddenAddMenuIds }),
		[addMenuOrder, hiddenAddMenuIds],
	);
	const addMenuQuickActions = useMemo(
		() => getAddMenuQuickActions({ quickActions }),
		[quickActions],
	);
	const pinnedBuiltins = useMemo(
		() =>
			new Set(
				quickActions
					.filter(
						(action): action is ComposerQuickActionBuiltin =>
							action.kind === "builtin",
					)
					.map((action) => action.builtinId),
			),
		[quickActions],
	);

	const rootItems = useMemo<RootMenuItem[]>(() => {
		const items: RootMenuItem[] = visibleBuiltins.map((builtinId) => ({
			kind: "builtin",
			builtinId,
		}));
		if (addMenuQuickActions.length > 0) {
			items.push({ kind: "quickActions" });
		}
		items.push({ kind: "customize" });
		return items;
	}, [addMenuQuickActions.length, visibleBuiltins]);

	// Keep a single subtle divider between a leading direct-action block
	// (image / importPdf) and sections when they aren't interleaved.
	const builtinDividerBeforeIndex = useMemo(() => {
		const firstSectionIdx = visibleBuiltins.findIndex((id) =>
			isComposerAddSection(id),
		);
		if (firstSectionIdx <= 0) return -1;
		const hasDirectAfterSection = visibleBuiltins
			.slice(firstSectionIdx)
			.some((id) => !isComposerAddSection(id));
		return hasDirectAfterSection ? -1 : firstSectionIdx;
	}, [visibleBuiltins]);

	const safeRootIndex =
		rootItems.length > 0 ? Math.min(rootIndex, rootItems.length - 1) : 0;

	const formatPrompt = useMemo(() => {
		const skillMap = new Map((skills ?? []).map((skill) => [skill.id, skill]));
		return (markup: string) =>
			inlineMarkupToPlain(markup, {
				labelForPath,
				skillLabel: (skillId) => skillMap.get(skillId)?.name ?? skillId,
				prefixSkill: true,
			});
	}, [labelForPath, skills]);

	const filtered = useFilteredAddSectionData(
		data,
		query,
		addMenuQuickActions,
		formatPrompt,
		open,
	);
	const pathItems =
		section === "papers"
			? filtered.papers
			: section === "files"
				? filtered.files
				: section === "arxiv"
					? filtered.arxiv
					: null;
	const visibleCount = pathItems
		? pathItems.length
		: section === "skills"
			? filtered.skills.length
			: section === "commands"
				? filtered.commands.length
				: section === "quickActions"
					? filtered.quickActionItems.length
					: 0;
	const safeActiveIndex =
		visibleCount > 0 ? Math.min(activeIndex, visibleCount - 1) : 0;

	/**
	 * `picked` keeps Radix from restoring focus to the "+" trigger after an
	 * insertion — the composer's pending caret owns focus then.
	 */
	const close = (picked = false) => {
		pickedRef.current = picked;
		setOpen(false);
	};

	const showSection = (next: AddMenuSubSection) => {
		if (section !== next) {
			setQuery("");
			setActiveIndex(0);
			window.requestAnimationFrame(() => {
				if (listRef.current) listRef.current.scrollTop = 0;
			});
		}
		setSection(next);
	};

	const enterSection = (next: AddMenuSubSection, index: number) => {
		setRootIndex(index);
		showSection(next);
		setLevel("sub");
		window.requestAnimationFrame(() =>
			searchRef.current?.focus({ preventScroll: true }),
		);
	};

	const backToRoot = () => {
		setLevel("root");
		setSection(null);
		setQuery("");
		setActiveIndex(0);
		window.requestAnimationFrame(() => {
			menuRef.current
				?.querySelector<HTMLElement>(`[data-add-root-index="${safeRootIndex}"]`)
				?.focus({ preventScroll: true });
		});
	};

	const activateImage = () => {
		close();
		void attachImages();
	};

	const activateImportPdf = () => {
		close();
		void importLocalPdf();
	};

	const activateCustomize = () => {
		close();
		onOpenCustomize("addMenu");
	};

	const rootItemSubSection = (item: RootMenuItem): AddMenuSubSection | null => {
		if (item.kind === "quickActions") return "quickActions";
		if (item.kind === "builtin" && isComposerAddSection(item.builtinId)) {
			return item.builtinId;
		}
		return null;
	};

	const previewRoot = (index: number) => {
		setRootIndex(index);
		const item = rootItems[index];
		if (!item) return;
		const sub = rootItemSubSection(item);
		if (sub) {
			showSection(sub);
		} else if (level === "root") {
			setSection(null);
		}
	};

	const moveRoot = (delta: number) => {
		const count = rootItems.length;
		if (count === 0) return;
		const next = (safeRootIndex + delta + count) % count;
		setRootIndex(next);
		// Up/down only move the first-level selection; right/enter opens it.
		setSection(null);
		setQuery("");
		setActiveIndex(0);
		window.requestAnimationFrame(() => {
			menuRef.current
				?.querySelector<HTMLElement>(`[data-add-root-index="${next}"]`)
				?.focus({ preventScroll: true });
		});
	};

	const moveSub = (delta: number) => {
		if (visibleCount === 0) return;
		setActiveIndex(
			(index) =>
				(Math.min(index, visibleCount - 1) + delta + visibleCount) %
				visibleCount,
		);
		scrollActiveRowIntoView(listRef.current);
	};

	const activateRoot = () => {
		const item = rootItems[safeRootIndex];
		if (!item) return;
		if (item.kind === "customize") {
			activateCustomize();
			return;
		}
		if (item.kind === "quickActions") {
			enterSection("quickActions", safeRootIndex);
			return;
		}
		if (item.builtinId === "image") {
			activateImage();
			return;
		}
		if (item.builtinId === "importPdf") {
			activateImportPdf();
			return;
		}
		enterSection(item.builtinId, safeRootIndex);
	};

	const pickPath = (item: ComposerAddPathItem) => {
		if (item.attached) return;
		close(true);
		onAttachPath(item.path);
	};

	const pickSkill = (item: ComposerAddSkillItem) => {
		if (item.attached) return;
		close(true);
		onAttachSkill(item.skill);
	};

	const pickCommand = (item: ComposerAddCommandItem) => {
		close(true);
		onAttachCommand(item.command);
	};

	const pickQuickAction = (item: ComposerAddQuickActionItem) => {
		onRunQuickAction(item.action);
		close(true);
	};

	const pickActive = () => {
		if (pathItems) {
			const item = pathItems[safeActiveIndex];
			if (item) pickPath(item);
			return;
		}
		if (section === "skills") {
			const item = filtered.skills[safeActiveIndex];
			if (item) pickSkill(item);
			return;
		}
		if (section === "commands") {
			const item = filtered.commands[safeActiveIndex];
			if (item) pickCommand(item);
			return;
		}
		if (section === "quickActions") {
			const item = filtered.quickActionItems[safeActiveIndex];
			if (item) pickQuickAction(item);
		}
	};

	const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		const editingSearch = event.target === searchRef.current;
		switch (event.key) {
			case "ArrowDown":
				event.preventDefault();
				if (level === "root") moveRoot(1);
				else moveSub(1);
				return;
			case "ArrowUp":
				event.preventDefault();
				if (level === "root") moveRoot(-1);
				else moveSub(-1);
				return;
			case "ArrowRight":
				if (level === "root") {
					const item = rootItems[safeRootIndex];
					const sub = item ? rootItemSubSection(item) : null;
					if (sub) {
						event.preventDefault();
						enterSection(sub, safeRootIndex);
					}
				}
				return;
			case "ArrowLeft": {
				if (level !== "sub") return;
				const input = searchRef.current;
				if (editingSearch && input) {
					const start = input.selectionStart ?? 0;
					const end = input.selectionEnd ?? 0;
					// Keep the caret usable while filtering; leave at the edge.
					if (start !== end || start > 0) return;
				}
				event.preventDefault();
				backToRoot();
				return;
			}
			case "Enter":
				event.preventDefault();
				if (level === "root") activateRoot();
				else pickActive();
				return;
			case "Escape":
				event.preventDefault();
				close();
				return;
			default:
				return;
		}
	};

	const allItemsHidden =
		visibleBuiltins.length === 0 && addMenuQuickActions.length === 0;
	const quickActionsRootIndex =
		addMenuQuickActions.length > 0 ? visibleBuiltins.length : -1;
	const customizeRootIndex = rootItems.length - 1;
	const sectionSearchLabel =
		section === "quickActions"
			? t("composer.addMenu.quickActions")
			: section
				? t(COMPOSER_ADD_BUILTIN_META[section].labelKey)
				: "";

	return (
		<Popover
			open={open}
			modal={false}
			onOpenChange={(next) => {
				setOpen(next);
				if (next) {
					// First level only until the pointer or arrows pick a group.
					setLevel("root");
					setRootIndex(0);
					setQuery("");
					setActiveIndex(0);
					setSection(null);
				}
			}}
		>
			<PopoverTrigger asChild>
				<PromptInputButton
					className="size-7 text-foreground"
					disabled={disabled}
					aria-label={t("composer.addMenu.tooltip")}
					title={t("composer.addMenu.tooltip")}
				>
					<Plus className="size-3.5" />
				</PromptInputButton>
			</PopoverTrigger>
			{open ? (
				<PopoverContent
					side="top"
					align="start"
					sideOffset={8}
					collisionPadding={8}
					aria-label={t("composer.addMenu.tooltip")}
					onKeyDown={onMenuKeyDown}
					onOpenAutoFocus={(event) => {
						event.preventDefault();
						menuRef.current?.focus({ preventScroll: true });
					}}
					onCloseAutoFocus={(event) => {
						if (!pickedRef.current) return;
						pickedRef.current = false;
						event.preventDefault();
					}}
					className="group/add-popover pointer-events-none w-auto max-w-[calc(100vw-1rem)] gap-0 rounded-none border-0 bg-transparent p-0 shadow-none! ring-0"
				>
					<div
						ref={menuRef}
						tabIndex={-1}
						className="flex items-end outline-none group-data-[side=bottom]/add-popover:items-start"
					>
						<div className="pointer-events-auto w-44 shrink-0 rounded-lg bg-popover p-1 text-popover-foreground shadow-overlay ring-1 ring-foreground/10">
							{allItemsHidden ? (
								<div className="px-2 py-2.5 text-muted-foreground text-xs">
									{t("composer.addMenu.allHidden")}
								</div>
							) : null}
							{visibleBuiltins.map((builtinId, index) => {
								const meta = COMPOSER_ADD_BUILTIN_META[builtinId];
								const Icon = meta.icon;
								const isSection = isComposerAddSection(builtinId);
								const isImage = builtinId === "image";
								const isImportPdf = builtinId === "importPdf";
								const pinned = pinnedBuiltins.has(builtinId);
								const active = safeRootIndex === index;
								const rowDisabled = isImage
									? disabled || picking
									: isImportPdf
										? disabled
										: false;
								const pinLabel = pinned
									? t("composer.addMenu.unpinFromBar")
									: t("composer.addMenu.pinToBar");

								return (
									<div key={builtinId}>
										{index === builtinDividerBeforeIndex ? (
											<div className="mx-1 my-1 h-px bg-border/60" />
										) : null}
										<div
											className={cn(
												"group/add-row relative flex w-full items-center rounded-md",
												active && "bg-muted",
											)}
										>
											<button
												type="button"
												data-add-root-index={index}
												data-add-active={active ? "true" : undefined}
												disabled={rowDisabled}
												onFocus={() => setRootIndex(index)}
												onMouseEnter={() => previewRoot(index)}
												onClick={() => {
													if (isImage) activateImage();
													else if (isImportPdf) activateImportPdf();
													else enterSection(builtinId, index);
												}}
												className={cn(
													"flex w-full items-center py-1.5 pl-2 text-left text-sm outline-none select-none disabled:pointer-events-none disabled:opacity-50",
													isSection ? "pr-1.5" : "pr-1",
												)}
											>
												<span className="flex min-w-0 flex-1 items-center gap-2 pr-1">
													{isImage && picking ? (
														<Spinner className="size-3.5 shrink-0" />
													) : (
														<Icon className="size-3.5 shrink-0 text-muted-foreground" />
													)}
													<span className="min-w-0 flex-1 truncate">
														{t(meta.labelKey)}
													</span>
												</span>
												<span className="size-5 shrink-0" aria-hidden="true" />
												{isSection ? (
													<ChevronRight className="size-3.5 shrink-0 text-muted-foreground/70" />
												) : null}
											</button>
											<button
												type="button"
												tabIndex={-1}
												aria-label={pinLabel}
												aria-pressed={pinned}
												title={pinLabel}
												onMouseEnter={() => previewRoot(index)}
												onClick={(event) => {
													event.stopPropagation();
													togglePinBuiltin(builtinId);
												}}
												className={cn(
													"absolute top-1/2 flex size-5 shrink-0 -translate-y-1/2 items-center justify-center rounded transition-opacity hover:bg-foreground/[0.08] focus-visible:opacity-100 focus-visible:outline-none",
													isSection ? "right-5" : "right-1",
													pinned
														? "text-primary opacity-100"
														: "text-muted-foreground opacity-0 group-hover/add-row:opacity-100",
												)}
											>
												<Pin
													className={cn("size-3", pinned && "fill-primary/20")}
												/>
											</button>
										</div>
									</div>
								);
							})}

							{quickActionsRootIndex !== -1 ? (
								<>
									{visibleBuiltins.length > 0 ? (
										<div className="mx-1 my-1 h-px bg-border/60" />
									) : null}
									<MenuRow
										active={safeRootIndex === quickActionsRootIndex}
										data-add-root-index={quickActionsRootIndex}
										onMouseEnter={() => previewRoot(quickActionsRootIndex)}
										onFocus={() => setRootIndex(quickActionsRootIndex)}
										onClick={() =>
											enterSection("quickActions", quickActionsRootIndex)
										}
									>
										<Zap className="size-3.5 shrink-0 text-muted-foreground" />
										<span className="min-w-0 flex-1 truncate">
											{t("composer.addMenu.quickActions")}
										</span>
										<ChevronRight className="size-3.5 shrink-0 text-muted-foreground/70" />
									</MenuRow>
								</>
							) : null}

							<div className="mx-1 my-1 h-px bg-border/60" />
							<MenuRow
								active={safeRootIndex === customizeRootIndex}
								data-add-root-index={customizeRootIndex}
								onMouseEnter={() => previewRoot(customizeRootIndex)}
								onFocus={() => setRootIndex(customizeRootIndex)}
								onClick={activateCustomize}
								className={cn(
									"text-muted-foreground hover:text-foreground",
									safeRootIndex === customizeRootIndex && "text-foreground",
								)}
							>
								<SlidersHorizontal className="size-3.5 shrink-0" />
								<span className="min-w-0 flex-1 truncate">
									{t("composer.addMenu.customize")}
								</span>
							</MenuRow>
						</div>
						{section ? (
							<div className="pointer-events-auto pl-1.5">
								<div className="flex max-h-72 min-h-40 w-[min(18rem,calc(100vw-13rem))] flex-col overflow-hidden rounded-lg bg-popover text-popover-foreground shadow-overlay ring-1 ring-foreground/10">
									<div className="flex shrink-0 items-center gap-2 border-border/60 border-b px-2.5 py-2">
										<Search className="size-3.5 shrink-0 text-muted-foreground" />
										<input
											ref={searchRef}
											value={query}
											onFocus={() => setLevel("sub")}
											onChange={(event) => {
												setQuery(event.target.value);
												setActiveIndex(0);
												scrollActiveRowIntoView(listRef.current);
											}}
											placeholder={t("composer.addMenu.search", {
												section: sectionSearchLabel,
											})}
											className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
										/>
									</div>
									<div
										ref={listRef}
										className="min-h-0 flex-1 overflow-y-auto p-1"
									>
										<ComposerAddSectionList
											section={section}
											filtered={filtered}
											activeIndex={safeActiveIndex}
											directoryPaths={directoryPaths}
											paperPaths={paperPaths}
											onActive={setActiveIndex}
											onPickPath={pickPath}
											onPickSkill={pickSkill}
											onPickCommand={pickCommand}
											onPickQuickAction={pickQuickAction}
										/>
									</div>
								</div>
							</div>
						) : null}
					</div>
				</PopoverContent>
			) : null}
		</Popover>
	);
}
