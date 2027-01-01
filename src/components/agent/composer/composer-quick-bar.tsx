/**
 * Below-composer Quick Actions bar. Renders user-configured prompts, skills,
 * commands, and pinned built-in "+" entries in a single compact horizontally
 * scrollable pill row shared across rail and Zen/workspace tabs.
 */

import {
	ArrowLeft,
	ArrowRight,
	Bookmark,
	BookOpenText,
	Brain,
	ClipboardCheck,
	Code2,
	Compass,
	EyeOff,
	FileCodeCorner,
	FileText,
	FlaskConical,
	Languages,
	Lightbulb,
	ListChecks,
	type LucideIcon,
	MessageSquare,
	NotebookPen,
	Pencil,
	PenLine,
	PinOff,
	Plus,
	Quote,
	RotateCcw,
	ScanText,
	Search,
	SlidersHorizontal,
	Sparkles,
	Tag,
	Target,
	Telescope,
	Trash2,
	WandSparkles,
	Zap,
} from "lucide-react";
import { memo, type ReactNode, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import {
	COMPOSER_ADD_BUILTIN_META,
	ComposerAddSectionPopover,
} from "@/components/agent/composer/composer-add-menu";
import { Button } from "@/components/ui/button";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuSeparator,
	ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Spinner } from "@/components/ui/spinner";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { useComposerQuickActions } from "@/hooks/use-app-stores";
import type { AgentSkill } from "@/lib/agent";
import {
	type ComposerAddMenuData,
	isComposerAddSection,
} from "@/lib/agent/composer-add-menu";
import {
	type BuiltinQuickActionId,
	builtinQuickActionDef,
	type ComposerPromptQuickAction,
	type ComposerQuickAction,
	isBuiltinQuickAction,
	isBuiltinQuickActionModified,
	type QuickActionIconId,
} from "@/lib/agent/composer-quick-actions";
import type { AcpCommand } from "@/lib/agent/slash-commands";
import { cn } from "@/lib/core/utils";
import { importLocalPdf } from "@/lib/paper/import-actions";

export const QUICK_ACTION_ICON_MAP: Record<QuickActionIconId, LucideIcon> = {
	sparkles: Sparkles,
	bookOpenText: BookOpenText,
	fileCodeCorner: FileCodeCorner,
	lightbulb: Lightbulb,
	scanText: ScanText,
	clipboardCheck: ClipboardCheck,
	telescope: Telescope,
	penLine: PenLine,
	search: Search,
	fileText: FileText,
	notebookPen: NotebookPen,
	listChecks: ListChecks,
	quote: Quote,
	compass: Compass,
	flaskConical: FlaskConical,
	brain: Brain,
	code2: Code2,
	languages: Languages,
	messageSquare: MessageSquare,
	bookmark: Bookmark,
	tag: Tag,
	target: Target,
	zap: Zap,
	wandSparkles: WandSparkles,
};

const BUILTIN_QUICK_ACTION_ICON_IDS: Record<
	BuiltinQuickActionId,
	QuickActionIconId
> = {
	paperRead: "bookOpenText",
	paperHtmlExplainer: "fileCodeCorner",
	ideaEvaluation: "lightbulb",
	paperSummary: "scanText",
	evidenceCheck: "clipboardCheck",
	literatureReview: "telescope",
	writingPolish: "penLine",
};

/** Resolve the selected icon id for a prompt quick action (or its default). */
export function quickActionIconId(
	action: ComposerPromptQuickAction,
): QuickActionIconId {
	if (action.icon) return action.icon;
	if (isBuiltinQuickAction(action)) {
		return BUILTIN_QUICK_ACTION_ICON_IDS[action.builtinId];
	}
	return "sparkles";
}

/** Resolve a distinct Lucide icon for built-in "+" tools, shipped prompt actions, or custom prompts. */
export function quickActionIcon(action: ComposerQuickAction): LucideIcon {
	if (action.kind === "builtin") {
		return COMPOSER_ADD_BUILTIN_META[action.builtinId].icon;
	}
	return QUICK_ACTION_ICON_MAP[quickActionIconId(action)];
}

export function builtinQuickActionIcon(id: BuiltinQuickActionId): LucideIcon {
	return QUICK_ACTION_ICON_MAP[BUILTIN_QUICK_ACTION_ICON_IDS[id]];
}

export type ComposerQuickBarProps = {
	className?: string;
	dockToggle?: ReactNode;
	disabled?: boolean;
	compact?: boolean;
	getData: () => ComposerAddMenuData;
	directoryPaths: ReadonlySet<string>;
	paperPaths: ReadonlySet<string>;
	imagePicking?: boolean;
	onAttachImage: () => void;
	onAttachPath: (path: string) => void;
	onAttachSkill: (skill: AgentSkill) => void;
	onAttachCommand: (command: AcpCommand) => void;
	onRunQuickAction: (action: ComposerPromptQuickAction) => void;
	onOpenCustomize: (
		tab: "quickActions" | "addMenu",
		editActionId?: string | "new" | null,
	) => void;
};

export const ComposerQuickBar = memo(function ComposerQuickBar({
	className,
	dockToggle,
	disabled,
	compact = false,
	getData,
	directoryPaths,
	paperPaths,
	imagePicking = false,
	onAttachImage,
	onAttachPath,
	onAttachSkill,
	onAttachCommand,
	onRunQuickAction,
	onOpenCustomize,
}: ComposerQuickBarProps) {
	const { t } = useTranslation("agent");
	const quickActions = useComposerQuickActions((s) => s.quickActions);
	const quickBarVisible = useComposerQuickActions((s) => s.quickBarVisible);
	const removeQuickAction = useComposerQuickActions((s) => s.removeQuickAction);
	const moveQuickAction = useComposerQuickActions((s) => s.moveQuickAction);
	const resetBuiltinQuickAction = useComposerQuickActions(
		(s) => s.resetBuiltinQuickAction,
	);
	const setQuickBarVisible = useComposerQuickActions(
		(s) => s.setQuickBarVisible,
	);
	const scrollRef = useRef<HTMLDivElement>(null);
	const showScrollRow = quickBarVisible && quickActions.length > 0;

	// Map vertical wheel scrolling to horizontal scroll when chips overflow.
	useEffect(() => {
		if (!showScrollRow) return;
		const el = scrollRef.current;
		if (!el) return;
		const onWheel = (event: WheelEvent) => {
			if (event.ctrlKey) return;
			const max = el.scrollWidth - el.clientWidth;
			if (max <= 1) return;
			if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
			// Leave vertical scrolling to the page at either end of the row.
			if (event.deltaY > 0 ? el.scrollLeft >= max - 1 : el.scrollLeft <= 1) {
				return;
			}
			event.preventDefault();
			el.scrollLeft = Math.max(0, Math.min(max, el.scrollLeft + event.deltaY));
		};
		el.addEventListener("wheel", onWheel, { passive: false });
		return () => el.removeEventListener("wheel", onWheel);
	}, [showScrollRow]);

	if (!quickBarVisible) {
		return dockToggle ? (
			<div className={cn("flex justify-end", className)}>{dockToggle}</div>
		) : null;
	}

	const barMenuItems = (
		<>
			<ContextMenuItem onSelect={() => onOpenCustomize("quickActions", null)}>
				<SlidersHorizontal />
				{t("composer.quickBar.customize")}
			</ContextMenuItem>
			<ContextMenuItem onSelect={() => setQuickBarVisible(false)}>
				<EyeOff />
				{t("composer.quickBar.hideBar")}
			</ContextMenuItem>
		</>
	);
	const showEmptyAddButton = !dockToggle && !showScrollRow;

	return (
		<div
			role="toolbar"
			aria-label={t("composer.quickBar.label")}
			className={cn("flex min-h-7 w-full items-center gap-1", className)}
		>
			{showScrollRow && (
				<div
					ref={scrollRef}
					className="no-scrollbar flex min-w-0 flex-1 scroll-px-5 items-center gap-1 overflow-x-auto overscroll-x-contain p-0.5 [--scroll-fade-reveal:1.5rem] [--scroll-fade-size:1rem] supports-[animation-timeline:scroll()]:scroll-fade-x"
				>
					{quickActions.map((action, index) => {
						const isBuiltin = action.kind === "builtin";
						const isFirst = index === 0;
						const isLast = index === quickActions.length - 1;

						const label = isBuiltin
							? action.label?.trim() ||
								t(COMPOSER_ADD_BUILTIN_META[action.builtinId].labelKey)
							: isBuiltinQuickAction(action)
								? action.label?.trim() ||
									t(builtinQuickActionDef(action.builtinId).labelKey)
								: action.label;

						const picking =
							isBuiltin && action.builtinId === "image" && imagePicking;
						const ActionIcon = picking ? Spinner : quickActionIcon(action);
						const trigger = (
							<ContextMenuTrigger asChild>
								<Button
									type="button"
									size="xs"
									variant="outline"
									title={label}
									disabled={disabled || picking}
									onClick={() => {
										if (!isBuiltin) onRunQuickAction(action);
										else if (action.builtinId === "image") onAttachImage();
										else if (action.builtinId === "importPdf")
											void importLocalPdf();
									}}
									className={cn(
										"gap-1.5 rounded-full text-muted-foreground font-normal",
										compact ? "max-w-[8.5rem]" : "max-w-[11.5rem] px-2.5",
									)}
								>
									<ActionIcon className="size-3" aria-hidden />
									<span className="truncate">{label}</span>
								</Button>
							</ContextMenuTrigger>
						);

						return (
							<ContextMenu key={action.id}>
								{isBuiltin && isComposerAddSection(action.builtinId) ? (
									<ComposerAddSectionPopover
										section={action.builtinId}
										disabled={disabled}
										getData={getData}
										directoryPaths={directoryPaths}
										paperPaths={paperPaths}
										onAttachPath={onAttachPath}
										onAttachSkill={onAttachSkill}
										onAttachCommand={onAttachCommand}
									>
										{trigger}
									</ComposerAddSectionPopover>
								) : (
									trigger
								)}
								<ContextMenuContent className="w-44">
									{!isBuiltin ? (
										<ContextMenuItem
											onSelect={() =>
												onOpenCustomize("quickActions", action.id)
											}
										>
											<Pencil className="size-3.5" />
											{t("composer.quickBar.edit")}
										</ContextMenuItem>
									) : null}
									{isBuiltinQuickAction(action) &&
									isBuiltinQuickActionModified(action) ? (
										<ContextMenuItem
											onSelect={() => resetBuiltinQuickAction(action.builtinId)}
										>
											<RotateCcw className="size-3.5" />
											{t("composer.customize.revertBuiltin")}
										</ContextMenuItem>
									) : null}
									<ContextMenuItem
										disabled={isFirst}
										onSelect={() => moveQuickAction(action.id, -1)}
									>
										<ArrowLeft className="size-3.5" />
										{t("composer.quickBar.moveLeft")}
									</ContextMenuItem>
									<ContextMenuItem
										disabled={isLast}
										onSelect={() => moveQuickAction(action.id, 1)}
									>
										<ArrowRight className="size-3.5" />
										{t("composer.quickBar.moveRight")}
									</ContextMenuItem>
									<ContextMenuSeparator />
									<ContextMenuItem
										onSelect={() => removeQuickAction(action.id)}
									>
										{isBuiltin ? (
											<PinOff className="size-3.5" />
										) : (
											<Trash2 className="size-3.5" />
										)}
										{isBuiltin
											? t("composer.quickBar.unpin")
											: t("composer.quickBar.remove")}
									</ContextMenuItem>
									<ContextMenuSeparator />
									{barMenuItems}
								</ContextMenuContent>
							</ContextMenu>
						);
					})}
				</div>
			)}
			<div
				className={cn(
					"flex shrink-0 items-center gap-0.5",
					dockToggle && "ml-auto",
				)}
			>
				<ContextMenu>
					<ContextMenuTrigger asChild>
						<div className="flex items-center gap-0.5">
							{showEmptyAddButton ? (
								<Button
									type="button"
									variant="ghost"
									size="xs"
									disabled={disabled}
									onClick={() => onOpenCustomize("quickActions", null)}
									className="rounded-full text-muted-foreground"
								>
									<Plus className="size-3.5" />
									{t("composer.quickBar.add")}
								</Button>
							) : (
								<Tooltip>
									<TooltipTrigger asChild>
										<Button
											type="button"
											variant="ghost"
											size="icon-xs"
											disabled={disabled}
											onClick={() => onOpenCustomize("quickActions", null)}
											aria-label={t("composer.quickBar.customize")}
											className="rounded-full text-muted-foreground"
										>
											<SlidersHorizontal />
										</Button>
									</TooltipTrigger>
									<TooltipContent side="top">
										{t("composer.quickBar.customize")}
									</TooltipContent>
								</Tooltip>
							)}
						</div>
					</ContextMenuTrigger>
					<ContextMenuContent className="w-44">
						{barMenuItems}
					</ContextMenuContent>
				</ContextMenu>
				{dockToggle}
			</div>
		</div>
	);
});
