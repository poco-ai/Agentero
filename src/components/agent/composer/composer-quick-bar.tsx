/**
 * Below-composer Quick Actions bar. Renders user-configured prompts, skills,
 * commands, and pinned built-in "+" entries in a single compact horizontally
 * scrollable pill row shared across rail and Zen/workspace tabs.
 */

import {
	ArrowLeft,
	ArrowRight,
	EyeOff,
	MessageSquareText,
	Pencil,
	PinOff,
	Plus,
	SlidersHorizontal,
	Trash2,
} from "lucide-react";
import { useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import {
	COMPOSER_ADD_BUILTIN_META,
	ComposerAddSectionPopover,
} from "@/components/agent/composer/composer-add-menu";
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
import type { AgentSkill } from "@/lib/agent";
import {
	type ComposerAddMenuData,
	isComposerAddSection,
} from "@/lib/agent/composer-add-menu";
import { inlineMarkupToPlain } from "@/lib/agent/composer-inline-tokens";
import {
	type ComposerCustomQuickAction,
	type ComposerQuickAction,
	useComposerQuickActions,
} from "@/lib/agent/composer-quick-actions";
import type { AcpCommand } from "@/lib/agent/slash-commands";
import { cn } from "@/lib/core/utils";
import { importLocalPdf } from "@/lib/paper/import-actions";

export type ComposerQuickBarProps = {
	disabled?: boolean;
	compact?: boolean;
	data: ComposerAddMenuData;
	directoryPaths: ReadonlySet<string>;
	paperPaths: ReadonlySet<string>;
	labelForPath: (path: string) => string;
	skills: readonly AgentSkill[];
	imagePicking?: boolean;
	onAttachImage: () => void;
	onAttachPath: (path: string) => void;
	onAttachSkill: (skill: AgentSkill) => void;
	onAttachCommand: (command: AcpCommand) => void;
	onRunQuickAction: (action: ComposerCustomQuickAction) => void;
	onOpenCustomize: (
		tab: "quickActions" | "addMenu",
		editActionId?: string | "new" | null,
	) => void;
};

function chipTooltipDetail(
	action: ComposerQuickAction,
	formatPrompt: (markup: string) => string,
): { title: string; detail?: string } | null {
	if (action.kind === "prompt") {
		const preview = formatPrompt(action.prompt);
		return { title: action.label, detail: preview || undefined };
	}
	return null;
}

export function ComposerQuickBar({
	disabled,
	compact = false,
	data,
	directoryPaths,
	paperPaths,
	labelForPath,
	skills,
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
			if (el.scrollWidth <= el.clientWidth) return;
			if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
				event.preventDefault();
				el.scrollLeft += event.deltaY;
			}
		};
		el.addEventListener("wheel", onWheel, { passive: false });
		return () => el.removeEventListener("wheel", onWheel);
	}, [showScrollRow]);

	const formatPrompt = useMemo(() => {
		const skillMap = new Map(skills.map((skill) => [skill.id, skill]));
		return (markup: string) =>
			inlineMarkupToPlain(markup, {
				labelForPath,
				skillLabel: (skillId) => skillMap.get(skillId)?.name ?? skillId,
				prefixSkill: true,
			});
	}, [labelForPath, skills]);

	if (!quickBarVisible) return null;

	const chipClassName = cn(
		"inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border border-border/60 bg-card/75 text-muted-foreground text-xs transition-colors hover:border-border hover:bg-muted/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
		compact ? "max-w-[8.5rem] px-2" : "max-w-[11.5rem] px-2.5",
	);

	const renderBarContextMenu = () => (
		<ContextMenuContent className="w-44">
			<ContextMenuItem onSelect={() => onOpenCustomize("quickActions", null)}>
				<SlidersHorizontal className="size-3.5" />
				{t("composer.quickBar.customize")}
			</ContextMenuItem>
			<ContextMenuItem onSelect={() => setQuickBarVisible(false)}>
				<EyeOff className="size-3.5" />
				{t("composer.quickBar.hideBar")}
			</ContextMenuItem>
		</ContextMenuContent>
	);

	if (quickActions.length === 0) {
		return (
			<div
				role="toolbar"
				aria-label={t("composer.quickBar.label")}
				className="flex min-h-7 w-full items-center"
			>
				<ContextMenu>
					<Tooltip>
						<ContextMenuTrigger asChild>
							<TooltipTrigger asChild>
								<button
									type="button"
									disabled={disabled}
									onClick={() => onOpenCustomize("quickActions", "new")}
									aria-label={t("composer.quickBar.add")}
									className={cn(
										"inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-transparent text-muted-foreground/65 text-xs transition-colors hover:border-border/60 hover:bg-muted/50 hover:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
										compact ? "size-6 justify-center p-0" : "px-2",
									)}
								>
									<Plus className="size-3 shrink-0" />
									{compact ? null : (
										<span className="truncate">
											{t("composer.quickBar.add")}
										</span>
									)}
								</button>
							</TooltipTrigger>
						</ContextMenuTrigger>
						<TooltipContent side="top" className="text-xs">
							{t("composer.quickBar.add")}
						</TooltipContent>
					</Tooltip>
					{renderBarContextMenu()}
				</ContextMenu>
			</div>
		);
	}

	return (
		<div
			role="toolbar"
			aria-label={t("composer.quickBar.label")}
			className="flex min-h-7 w-full items-center gap-1"
		>
			<div
				ref={scrollRef}
				className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
			>
				{quickActions.map((action, index) => {
					const isBuiltin = action.kind === "builtin";
					const isFirst = index === 0;
					const isLast = index === quickActions.length - 1;

					const label = isBuiltin
						? action.label?.trim() ||
							t(COMPOSER_ADD_BUILTIN_META[action.builtinId].labelKey)
						: action.label;

					const icon = (() => {
						if (isBuiltin) {
							if (action.builtinId === "image" && imagePicking) {
								return <Spinner className="size-3 shrink-0" />;
							}
							const BuiltinIcon =
								COMPOSER_ADD_BUILTIN_META[action.builtinId].icon;
							return <BuiltinIcon className="size-3 shrink-0" />;
						}
						return <MessageSquareText className="size-3 shrink-0" />;
					})();

					const tooltipInfo = chipTooltipDetail(action, formatPrompt);

					const tooltipBody = tooltipInfo ? (
						<div className="flex max-w-64 flex-col gap-0.5">
							<span className="font-medium">{tooltipInfo.title}</span>
							{tooltipInfo.detail &&
							tooltipInfo.detail !== tooltipInfo.title ? (
								<span className="line-clamp-3 whitespace-pre-wrap text-background/80">
									{tooltipInfo.detail}
								</span>
							) : null}
						</div>
					) : (
						label
					);

					const contextMenuContent = (
						<ContextMenuContent className="w-44">
							{!isBuiltin ? (
								<ContextMenuItem
									onSelect={() => onOpenCustomize("quickActions", action.id)}
								>
									<Pencil className="size-3.5" />
									{t("composer.quickBar.edit")}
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
							<ContextMenuItem onSelect={() => removeQuickAction(action.id)}>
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
							<ContextMenuItem
								onSelect={() => onOpenCustomize("quickActions", null)}
							>
								<SlidersHorizontal className="size-3.5" />
								{t("composer.quickBar.customize")}
							</ContextMenuItem>
							<ContextMenuItem onSelect={() => setQuickBarVisible(false)}>
								<EyeOff className="size-3.5" />
								{t("composer.quickBar.hideBar")}
							</ContextMenuItem>
						</ContextMenuContent>
					);

					if (isBuiltin && isComposerAddSection(action.builtinId)) {
						return (
							<ContextMenu key={action.id}>
								<Tooltip>
									<ComposerAddSectionPopover
										section={action.builtinId}
										disabled={disabled}
										data={data}
										directoryPaths={directoryPaths}
										paperPaths={paperPaths}
										onAttachPath={onAttachPath}
										onAttachSkill={onAttachSkill}
										onAttachCommand={onAttachCommand}
									>
										<ContextMenuTrigger asChild>
											<TooltipTrigger asChild>
												<button
													type="button"
													disabled={disabled}
													className={chipClassName}
												>
													{icon}
													<span className="truncate">{label}</span>
												</button>
											</TooltipTrigger>
										</ContextMenuTrigger>
									</ComposerAddSectionPopover>
									<TooltipContent side="top" className="text-xs">
										{tooltipBody}
									</TooltipContent>
								</Tooltip>
								{contextMenuContent}
							</ContextMenu>
						);
					}

					const isImageBuiltin = isBuiltin && action.builtinId === "image";
					const handleClick = () => {
						if (isBuiltin) {
							if (action.builtinId === "image") {
								onAttachImage();
							} else if (action.builtinId === "importPdf") {
								void importLocalPdf();
							}
							return;
						}
						onRunQuickAction(action);
					};

					return (
						<ContextMenu key={action.id}>
							<Tooltip>
								<ContextMenuTrigger asChild>
									<TooltipTrigger asChild>
										<button
											type="button"
											disabled={disabled || (isImageBuiltin && imagePicking)}
											onClick={handleClick}
											className={chipClassName}
										>
											{icon}
											<span className="truncate">{label}</span>
										</button>
									</TooltipTrigger>
								</ContextMenuTrigger>
								<TooltipContent side="top" className="text-xs">
									{tooltipBody}
								</TooltipContent>
							</Tooltip>
							{contextMenuContent}
						</ContextMenu>
					);
				})}
			</div>

			<div className="flex shrink-0 items-center gap-0.5">
				<ContextMenu>
					<Tooltip>
						<ContextMenuTrigger asChild>
							<TooltipTrigger asChild>
								<button
									type="button"
									disabled={disabled}
									onClick={() => onOpenCustomize("quickActions", "new")}
									aria-label={t("composer.quickBar.add")}
									className="flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground/75 transition-colors hover:bg-muted/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
								>
									<Plus className="size-3.5" />
								</button>
							</TooltipTrigger>
						</ContextMenuTrigger>
						<TooltipContent side="top" className="text-xs">
							{t("composer.quickBar.add")}
						</TooltipContent>
					</Tooltip>
					{renderBarContextMenu()}
				</ContextMenu>

				<ContextMenu>
					<Tooltip>
						<ContextMenuTrigger asChild>
							<TooltipTrigger asChild>
								<button
									type="button"
									disabled={disabled}
									onClick={() => onOpenCustomize("quickActions", null)}
									aria-label={t("composer.quickBar.customize")}
									className="flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground/75 transition-colors hover:bg-muted/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
								>
									<SlidersHorizontal className="size-3" />
								</button>
							</TooltipTrigger>
						</ContextMenuTrigger>
						<TooltipContent side="top" className="text-xs">
							{t("composer.quickBar.customize")}
						</TooltipContent>
					</Tooltip>
					{renderBarContextMenu()}
				</ContextMenu>
			</div>
		</div>
	);
}
