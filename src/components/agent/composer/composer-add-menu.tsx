/**
 * Composer "+" menu. One surface for every input the triggers already accept:
 * images / library import, Vault papers and files, Plaza entries, skills,
 * agent commands, and optional custom quick actions. Hovering a group swaps
 * the searchable list on the right. Narrow windows drill into one list at a time.
 */

import {
	ChevronLeft,
	ChevronRight,
	FileText,
	FileUp,
	ImageIcon,
	type LucideIcon,
	MessageSquareText,
	Pin,
	Plus,
	ScrollText,
	SlidersHorizontal,
	Sparkles,
	SquareTerminal,
	Telescope,
	Zap,
} from "lucide-react";
import type {
	KeyboardEvent as ReactKeyboardEvent,
	ReactNode,
	RefObject,
} from "react";
import { memo, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { PromptInputButton } from "@/components/agent/composer/prompt-input";
import { ContextPathIcon } from "@/components/agent/context-path-icon";
import { Button } from "@/components/ui/button";
import {
	Command,
	CommandEmpty,
	CommandInput,
	CommandItem,
	CommandList,
} from "@/components/ui/command";
import {
	Item,
	ItemContent,
	ItemDescription,
	ItemTitle,
} from "@/components/ui/item";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";
import { Spinner } from "@/components/ui/spinner";
import { useComposerQuickActions } from "@/hooks/use-app-stores";
import type { AgentSkill } from "@/lib/agent";
import {
	type ComposerAddBuiltinId,
	type ComposerAddCommandItem,
	type ComposerAddMenuData,
	type ComposerAddPathItem,
	type ComposerAddSection,
	type ComposerAddSkillItem,
	filterComposerAddMenuItems,
	isComposerAddBuiltinId,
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

const ROOT_ITEM_META = {
	...COMPOSER_ADD_BUILTIN_META,
	quickActions: { icon: Zap, labelKey: "composer.addMenu.quickActions" },
	customize: {
		icon: SlidersHorizontal,
		labelKey: "composer.addMenu.customize",
	},
} as const;

type RootMenuItem = keyof typeof ROOT_ITEM_META;

function rootItemSubSection(item: RootMenuItem): AddMenuSubSection | null {
	return item === "quickActions" || isComposerAddSection(item) ? item : null;
}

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

type SectionItem =
	| ComposerAddPathItem
	| ComposerAddSkillItem
	| ComposerAddCommandItem
	| ComposerAddQuickActionItem;

type SectionPickerProps = {
	section: ComposerAddSection;
	/** Built on first read, so a closed menu never pays for the sort. */
	getData: () => ComposerAddMenuData;
	directoryPaths: ReadonlySet<string>;
	paperPaths: ReadonlySet<string>;
	onAttachPath: (path: string) => void;
	onAttachSkill: (skill: AgentSkill) => void;
	onAttachCommand: (command: AcpCommand) => void;
};

/** The "+" submenu and pinned sections share one keyboard and search surface. */
function ComposerAddSectionList({
	section,
	getData,
	directoryPaths,
	paperPaths,
	searchRef,
	onFocus,
	onBack,
	onPick,
	onAttachPath,
	onAttachSkill,
	onAttachCommand,
	quickActions,
	formatPrompt = inlineMarkupToPlain,
	onRunQuickAction,
}: Omit<SectionPickerProps, "section"> & {
	section: AddMenuSubSection;
	searchRef: RefObject<HTMLInputElement | null>;
	onFocus?: () => void;
	onBack?: () => void;
	onPick: () => void;
	quickActions?: readonly ComposerCustomQuickAction[];
	formatPrompt?: (markup: string) => string;
	onRunQuickAction?: (action: ComposerCustomQuickAction) => void;
}) {
	const { t } = useTranslation(["agent", "app"]);
	const [query, setQuery] = useState("");
	const label =
		section === "quickActions"
			? t("composer.addMenu.quickActions")
			: t(COMPOSER_ADD_BUILTIN_META[section].labelKey);
	const items = useMemo<SectionItem[]>(() => {
		if (section !== "quickActions") return getData()[section];
		return (quickActions ?? []).map((action) => {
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
	}, [section, getData, quickActions, formatPrompt]);
	// Keep the Vault's recent-first order and the composer's @, $ and / prefixes.
	const visibleItems = useMemo(
		() => filterComposerAddMenuItems(items, query),
		[items, query],
	);

	const pick = (item: SectionItem) => {
		if ("attached" in item && item.attached) return;
		if ("action" in item) onRunQuickAction?.(item.action);
		onPick();
		if ("path" in item) onAttachPath(item.path);
		else if ("skill" in item) onAttachSkill(item.skill);
		else if ("command" in item) onAttachCommand(item.command);
	};

	return (
		<Command label={label} loop shouldFilter={false} className="h-auto min-h-0">
			<div className="flex shrink-0 items-center gap-0.5 *:data-[slot=command-input-wrapper]:min-w-0 *:data-[slot=command-input-wrapper]:flex-1">
				{onBack && (
					<Button
						type="button"
						variant="ghost"
						size="icon-sm"
						className="mt-1 hidden group-data-[layout=single]/add-popover:inline-flex max-[31rem]:inline-flex"
						aria-label={t("app:sidebarBrowser.back")}
						onClick={onBack}
						onKeyDown={(event) => {
							if (event.key === "Enter") event.stopPropagation();
						}}
					>
						<ChevronLeft />
					</Button>
				)}
				<CommandInput
					ref={searchRef}
					value={query}
					onValueChange={setQuery}
					onFocus={onFocus}
					placeholder={t("composer.addMenu.search", { section: label })}
					className="min-w-0"
					onKeyDown={(event) => {
						if (
							!onBack ||
							event.key !== "ArrowLeft" ||
							event.nativeEvent.isComposing
						)
							return;
						// Leave at the leading edge, otherwise let the user edit the search.
						const { selectionStart, selectionEnd } = event.currentTarget;
						if (selectionStart !== 0 || selectionEnd !== 0) return;
						event.preventDefault();
						onBack();
					}}
				/>
			</div>
			<CommandList label={label} className="mt-1 min-h-0 overscroll-contain">
				<CommandEmpty className="px-2 py-3 text-muted-foreground text-xs">
					{t("composer.addMenu.empty")}
				</CommandEmpty>
				{visibleItems.map((item) => {
					const attached = "attached" in item && item.attached;
					const id =
						"path" in item
							? item.path
							: "command" in item
								? item.command.id
								: "skill" in item
									? item.skill.id
									: item.action.id;
					const title =
						"command" in item
							? item.command.title
							: "skill" in item
								? cleanSkillDisplayName(item.label)
								: item.label;
					const tooltip =
						"path" in item
							? item.path
							: "command" in item
								? item.command.name
								: "action" in item
									? (item.hint ?? item.label)
									: item.label;
					return (
						<CommandItem
							key={id}
							value={id}
							disabled={attached}
							data-checked={attached}
							title={attached ? t("composer.addMenu.attached") : tooltip}
							onSelect={() => pick(item)}
							className="data-[checked=false]:[&>svg:last-child]:hidden"
						>
							{"path" in item ? (
								<ContextPathIcon
									path={item.path}
									directoryPaths={directoryPaths}
									paperPaths={paperPaths}
								/>
							) : "command" in item ? (
								<span className="shrink-0 font-mono text-muted-foreground">
									{item.prefix}
								</span>
							) : "skill" in item ? (
								<Sparkles className="size-3.5 text-muted-foreground" />
							) : (
								<MessageSquareText className="size-3.5 text-muted-foreground" />
							)}
							<ItemContent className="min-w-0 gap-0">
								<ItemTitle className="block w-full truncate font-normal">
									{title}
								</ItemTitle>
								{item.hint && (
									<ItemDescription className="block truncate text-xs">
										{item.hint}
									</ItemDescription>
								)}
							</ItemContent>
						</CommandItem>
					);
				})}
			</CommandList>
		</Command>
	);
}

export function ComposerAddSectionPopover({
	disabled,
	children,
	...picker
}: SectionPickerProps & {
	disabled?: boolean;
	/** Trigger element must forward DOM props and ref for Radix asChild. */
	children: ReactNode;
}) {
	const { t } = useTranslation("agent");
	const [open, setOpen] = useState(false);
	const searchRef = useRef<HTMLInputElement>(null);
	const pickedRef = useRef(false);
	const isOpen = !disabled && open;

	return (
		<Popover
			open={isOpen}
			modal={false}
			onOpenChange={(next) => {
				if (disabled && next) return;
				setOpen(next);
			}}
		>
			<PopoverTrigger asChild>{children}</PopoverTrigger>
			{isOpen && (
				<PopoverContent
					side="top"
					align="start"
					sideOffset={6}
					collisionPadding={8}
					aria-label={t(COMPOSER_ADD_BUILTIN_META[picker.section].labelKey)}
					onOpenAutoFocus={(event) => {
						event.preventDefault();
						searchRef.current?.focus({ preventScroll: true });
					}}
					onCloseAutoFocus={(event) => {
						if (!pickedRef.current) return;
						pickedRef.current = false;
						event.preventDefault();
					}}
					className="max-h-[min(18rem,var(--radix-popover-content-available-height))] w-72 max-w-[calc(100vw-1rem)] gap-0 overflow-hidden p-0"
				>
					<ComposerAddSectionList
						{...picker}
						searchRef={searchRef}
						onPick={() => {
							pickedRef.current = true;
							setOpen(false);
						}}
					/>
				</PopoverContent>
			)}
		</Popover>
	);
}

export type ComposerAddExtraSection = {
	id: string;
	panelClassName?: string;
	trigger: (props: {
		active: boolean;
		onHover: () => void;
		onSelect: () => void;
		close: () => void;
	}) => React.ReactNode;
	panel?: (props: { close: () => void }) => React.ReactNode;
};

export const ComposerAddMenu = memo(function ComposerAddMenu({
	disabled,
	getData,
	directoryPaths,
	paperPaths,
	labelForPath,
	skills,
	onAttachPath,
	onAttachSkill,
	onAttachCommand,
	onRunQuickAction,
	onOpenCustomize,
	extraSections,
}: {
	disabled?: boolean;
	getData: () => ComposerAddMenuData;
	directoryPaths: ReadonlySet<string>;
	paperPaths: ReadonlySet<string>;
	labelForPath?: (path: string) => string;
	skills?: readonly AgentSkill[];
	onAttachPath: (path: string) => void;
	onAttachSkill: (skill: AgentSkill) => void;
	onAttachCommand: (command: AcpCommand) => void;
	onRunQuickAction: (action: ComposerCustomQuickAction) => void;
	onOpenCustomize: (tab: "quickActions" | "addMenu") => void;
	/** Optional footer sections (e.g. bottom dock model & permission selectors) sharing the right-side panel. */
	extraSections?: readonly ComposerAddExtraSection[];
}) {
	const { t } = useTranslation("agent");
	const addMenuOrder = useComposerQuickActions((s) => s.addMenuOrder);
	const hiddenAddMenuIds = useComposerQuickActions((s) => s.hiddenAddMenuIds);
	const quickActions = useComposerQuickActions((s) => s.quickActions);
	const togglePinBuiltin = useComposerQuickActions((s) => s.togglePinBuiltin);

	const [layout, setLayout] = useState<"single" | "split" | null>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const [level, setLevel] = useState<"root" | "sub">("root");
	const [rootIndex, setRootIndex] = useState(0);
	const [section, setSection] = useState<AddMenuSubSection | null>(null);
	const [activeExtraId, setActiveExtraId] = useState<string | null>(null);
	const menuRef = useRef<HTMLDivElement>(null);
	const searchRef = useRef<HTMLInputElement>(null);
	const pickedRef = useRef(false);
	const { attachImages, picking } = useComposerImageAttach(disabled);
	const activeExtra = useMemo(
		() => extraSections?.find((entry) => entry.id === activeExtraId) ?? null,
		[extraSections, activeExtraId],
	);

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

	const rootItems: RootMenuItem[] = [...visibleBuiltins];
	if (addMenuQuickActions.length > 0) rootItems.push("quickActions");
	rootItems.push("customize");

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

	/**
	 * `picked` keeps Radix from restoring focus to the "+" trigger after an
	 * insertion — the composer's pending caret owns focus then.
	 */
	const close = (picked = false) => {
		pickedRef.current = picked;
		setActiveExtraId(null);
		setLayout(null);
	};

	const focusRoot = (index: number) => {
		window.requestAnimationFrame(() => {
			menuRef.current
				?.querySelector<HTMLElement>(`[data-add-root-index="${index}"]`)
				?.focus();
		});
	};

	const enterSection = (next: AddMenuSubSection, index: number) => {
		setActiveExtraId(null);
		setRootIndex(index);
		setSection(next);
		setLevel("sub");
		window.requestAnimationFrame(() =>
			searchRef.current?.focus({ preventScroll: true }),
		);
	};

	const backToRoot = () => {
		setLevel("root");
		setSection(null);
		setActiveExtraId(null);
		focusRoot(Math.max(safeRootIndex, 0));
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

	const previewRoot = (index: number) => {
		setActiveExtraId(null);
		setRootIndex(index);
		const item = rootItems[index];
		if (!item) return;
		const sub = rootItemSubSection(item);
		if (sub) {
			setSection(sub);
		} else if (level === "root") {
			setSection(null);
		}
	};

	const moveRoot = (delta: number) => {
		const count = rootItems.length;
		if (count === 0) return;
		const next =
			safeRootIndex < 0
				? delta > 0
					? 0
					: count - 1
				: (safeRootIndex + delta + count) % count;
		setActiveExtraId(null);
		setRootIndex(next);
		// Up/down only move the first-level selection; right/enter opens it.
		setSection(null);
		focusRoot(next);
	};

	const activateRoot = (index: number) => {
		const item = rootItems[index];
		if (!item) return;
		if (item === "customize") activateCustomize();
		else if (item === "image") activateImage();
		else if (item === "importPdf") activateImportPdf();
		else enterSection(item, index);
	};

	const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		// cmdk owns keyboard navigation while the section search is focused.
		if (
			event.defaultPrevented ||
			event.nativeEvent.isComposing ||
			level === "sub"
		)
			return;
		switch (event.key) {
			case "ArrowDown":
			case "ArrowUp":
				event.preventDefault();
				moveRoot(event.key === "ArrowDown" ? 1 : -1);
				return;
			case "ArrowRight": {
				const item = rootItems[safeRootIndex];
				const sub = item ? rootItemSubSection(item) : null;
				if (sub) {
					event.preventDefault();
					enterSection(sub, safeRootIndex);
				}
				return;
			}
			case "Enter":
				event.preventDefault();
				activateRoot(safeRootIndex);
				return;
		}
	};

	const allItemsHidden =
		visibleBuiltins.length === 0 && addMenuQuickActions.length === 0;

	return (
		<Popover
			open={layout !== null}
			modal={false}
			onOpenChange={(next) => {
				if (!next) {
					setActiveExtraId(null);
					setLayout(null);
					return;
				}
				// The root and search panels need 11rem + 18rem plus a gap and collision
				// padding. Avoid moving a right-docked menu out from under the pointer.
				const left = triggerRef.current?.getBoundingClientRect().left ?? 0;
				const rem = Number.parseFloat(
					getComputedStyle(document.documentElement).fontSize,
				);
				setLayout(window.innerWidth - left >= 30 * rem ? "split" : "single");
				setLevel("root");
				setRootIndex(0);
				setSection(null);
				setActiveExtraId(null);
			}}
		>
			<PopoverTrigger asChild>
				<PromptInputButton
					ref={triggerRef}
					className="size-7 text-foreground"
					disabled={disabled}
					aria-label={t("composer.addMenu.tooltip")}
					title={t("composer.addMenu.tooltip")}
				>
					<Plus className="size-3.5" />
				</PromptInputButton>
			</PopoverTrigger>
			{layout ? (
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
					data-layout={layout}
					className="group/add-popover pointer-events-none w-auto max-w-[calc(100vw-1rem)] gap-0 rounded-none border-0 bg-transparent p-0 shadow-none! ring-0 backdrop-filter-none!"
				>
					<div
						ref={menuRef}
						tabIndex={-1}
						className="flex items-end outline-none group-data-[side=bottom]/add-popover:items-start"
					>
						<div
							onFocusCapture={() => setLevel("root")}
							className={cn(
								"pointer-events-auto max-h-(--radix-popover-content-available-height) shrink-0 overflow-y-auto overscroll-contain rounded-lg bg-popover p-1 text-popover-foreground shadow-overlay ring-1 ring-foreground/10",
								extraSections?.length ? "w-52" : "w-44",
								level === "sub" &&
									(layout === "single" ? "hidden" : "max-[31rem]:hidden"),
							)}
						>
							{allItemsHidden ? (
								<div className="px-2 py-2.5 text-muted-foreground text-xs">
									{t("composer.addMenu.allHidden")}
								</div>
							) : null}
							{rootItems.map((item, index) => {
								const builtinId = isComposerAddBuiltinId(item) ? item : null;
								const meta = ROOT_ITEM_META[item];
								const Icon = meta.icon;
								const sub = rootItemSubSection(item);
								const pinned =
									builtinId !== null && pinnedBuiltins.has(builtinId);
								const active =
									activeExtraId === null && safeRootIndex === index;
								const rowDisabled =
									builtinId === "image"
										? disabled || picking
										: builtinId === "importPdf" && disabled;
								const divider =
									index === builtinDividerBeforeIndex ||
									item === "customize" ||
									(item === "quickActions" && index !== 0);
								const pinLabel = pinned
									? t("composer.addMenu.unpinFromBar")
									: t("composer.addMenu.pinToBar");
								return (
									<div key={item}>
										{divider && <Separator className="my-1 bg-border/60" />}
										<Item
											size="xs"
											className={cn(
												"relative flex-nowrap gap-0 rounded-md border-0 p-0",
												active
													? "bg-muted"
													: item === "customize" && "text-muted-foreground",
											)}
											onMouseEnter={() => previewRoot(index)}
										>
											<button
												type="button"
												data-add-root-index={index}
												data-add-active={active || undefined}
												disabled={rowDisabled}
												onFocus={() => {
													setActiveExtraId(null);
													setRootIndex(index);
												}}
												onClick={() => activateRoot(index)}
												className="flex w-full min-w-0 items-center gap-2 py-1.5 pr-1.5 pl-2 text-left outline-none disabled:pointer-events-none disabled:opacity-50"
											>
												{builtinId === "image" && picking ? (
													<Spinner className="size-3.5 shrink-0" />
												) : (
													<Icon className="size-3.5 shrink-0 text-muted-foreground" />
												)}
												<span
													className={cn(
														"min-w-0 flex-1 truncate",
														builtinId && "pr-6",
													)}
												>
													{t(meta.labelKey)}
												</span>
												{sub && (
													<ChevronRight className="size-3.5 shrink-0 text-muted-foreground/70" />
												)}
											</button>
											{builtinId && (
												<Button
													variant="ghost"
													size="icon-xs"
													type="button"
													tabIndex={-1}
													aria-label={pinLabel}
													aria-pressed={pinned}
													title={pinLabel}
													onClick={(event) => {
														event.stopPropagation();
														togglePinBuiltin(builtinId);
													}}
													className={cn(
														"absolute focus-visible:opacity-100 hover:bg-foreground/[0.08] dark:hover:bg-foreground/[0.08]",
														sub ? "right-5" : "right-1",
														pinned
															? "text-primary"
															: "text-muted-foreground opacity-0 group-hover/item:opacity-100 pointer-coarse:opacity-100",
													)}
												>
													<Pin
														className={cn(
															"size-3",
															pinned && "fill-primary/20",
														)}
													/>
												</Button>
											)}
										</Item>
									</div>
								);
							})}
							{extraSections?.length ? (
								<>
									<Separator className="my-1 bg-border/60" />
									{extraSections.map((entry) => (
										<div key={entry.id}>
											{entry.trigger({
												active: activeExtraId === entry.id,
												onHover: () => {
													setSection(null);
													setRootIndex(-1);
													setActiveExtraId(entry.id);
												},
												onSelect: () => {
													setSection(null);
													setRootIndex(-1);
													setActiveExtraId(entry.id);
													if (entry.panel) setLevel("sub");
												},
												close: () => close(),
											})}
										</div>
									))}
								</>
							) : null}
						</div>
						{section && (layout === "split" || level === "sub") && (
							<div
								className={cn(
									"pointer-events-auto",
									layout === "split" && "min-[31rem]:pl-1.5",
									level === "root" && "max-[31rem]:hidden",
								)}
							>
								<div className="flex max-h-[min(18rem,var(--radix-popover-content-available-height))] min-h-[min(10rem,var(--radix-popover-content-available-height))] w-72 max-w-[calc(100vw-1rem)] flex-col overflow-hidden rounded-lg bg-popover text-popover-foreground shadow-overlay ring-1 ring-foreground/10">
									<ComposerAddSectionList
										key={section}
										section={section}
										searchRef={searchRef}
										getData={getData}
										directoryPaths={directoryPaths}
										paperPaths={paperPaths}
										onFocus={() => setLevel("sub")}
										onBack={backToRoot}
										onPick={() => close(true)}
										onAttachPath={onAttachPath}
										onAttachSkill={onAttachSkill}
										onAttachCommand={onAttachCommand}
										quickActions={addMenuQuickActions}
										formatPrompt={formatPrompt}
										onRunQuickAction={onRunQuickAction}
									/>
								</div>
							</div>
						)}
						{!section &&
							activeExtra?.panel &&
							(layout === "split" || level === "sub") && (
								<div
									className={cn(
										"pointer-events-auto",
										layout === "split" && "min-[31rem]:pl-1.5",
										level === "root" && "max-[31rem]:hidden",
									)}
								>
									<div
										className={cn(
											"flex max-h-[min(22rem,var(--radix-popover-content-available-height))] max-w-[calc(100vw-1rem)] flex-col rounded-lg bg-popover text-popover-foreground shadow-overlay ring-1 ring-foreground/10",
											activeExtra.panelClassName,
										)}
									>
										{activeExtra.panel({ close: () => close(true) })}
									</div>
								</div>
							)}
					</div>
				</PopoverContent>
			) : null}
		</Popover>
	);
});
