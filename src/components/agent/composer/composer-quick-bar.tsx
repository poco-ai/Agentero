import { useComposerQuickActions } from "@/hooks/use-app-stores";
/**
 * Below-composer Quick Actions bar. Renders user-configured prompts, skills,
 * commands, and pinned built-in "+" entries in a single compact horizontally
 * scrollable pill row shared across rail and Zen/workspace tabs.
 */

import {
	ArrowLeft,
	ArrowRight,
	BookOpenText,
	ClipboardCheck,
	EyeOff,
	FileCodeCorner,
	Lightbulb,
	type LucideIcon,
	Pencil,
	PenLine,
	PinOff,
	Plus,
	RotateCcw,
	SlidersHorizontal,
	Sparkles,
	Telescope,
	Trash2,
} from "lucide-react";
import {
	type ReactNode,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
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
} from "@/lib/agent/composer-quick-actions";
import type { AcpCommand } from "@/lib/agent/slash-commands";
import { cn } from "@/lib/core/utils";
import { importLocalPdf } from "@/lib/paper/import-actions";

const BUILTIN_QUICK_ACTION_ICONS: Record<BuiltinQuickActionId, LucideIcon> = {
	paperRead: BookOpenText,
	paperHtmlExplainer: FileCodeCorner,
	ideaEvaluation: Lightbulb,
	evidenceCheck: ClipboardCheck,
	literatureReview: Telescope,
	writingPolish: PenLine,
};

/** Resolve a distinct Lucide icon for built-in "+" tools, shipped prompt actions, or custom prompts. */
export function quickActionIcon(action: ComposerQuickAction): LucideIcon {
	if (action.kind === "builtin") {
		return COMPOSER_ADD_BUILTIN_META[action.builtinId].icon;
	}
	if (isBuiltinQuickAction(action)) {
		return BUILTIN_QUICK_ACTION_ICONS[action.builtinId];
	}
	return Sparkles;
}

export function builtinQuickActionIcon(id: BuiltinQuickActionId): LucideIcon {
	return BUILTIN_QUICK_ACTION_ICONS[id];
}

export type ComposerQuickBarProps = {
	className?: string;
	dockToggle?: ReactNode;
	disabled?: boolean;
	compact?: boolean;
	data: ComposerAddMenuData;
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

export function ComposerQuickBar({
	className,
	dockToggle,
	disabled,
	compact = false,
	data,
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
	const trackRef = useRef<HTMLDivElement>(null);
	const showScrollRow = quickBarVisible && quickActions.length > 0;
	const [scrollEdges, setScrollEdges] = useState({ start: false, end: false });

	// Track hidden overflow on each side so the row can fade only the edges
	// that still have chips to scroll into view.
	useLayoutEffect(() => {
		if (!showScrollRow) return;
		const el = scrollRef.current;
		const track = trackRef.current;
		if (!el || !track) return;
		const update = () => {
			const max = el.scrollWidth - el.clientWidth;
			const start = el.scrollLeft > 1;
			const end = max - el.scrollLeft > 1;
			setScrollEdges((prev) =>
				prev.start === start && prev.end === end ? prev : { start, end },
			);
		};
		update();
		el.addEventListener("scroll", update, { passive: true });
		const observer = new ResizeObserver(update);
		observer.observe(el);
		observer.observe(track);
		return () => {
			el.removeEventListener("scroll", update);
			observer.disconnect();
		};
	}, [showScrollRow]);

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

	const chipClassName = cn(
		"apple-press inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full bg-card/80 text-muted-foreground text-xs ring-1 ring-(--hairline-ring) transition-[background-color,color,box-shadow,transform] duration-(--motion-duration-micro) ease-(--motion-ease-out) hover:bg-muted/75 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45 disabled:pointer-events-none disabled:opacity-50",
		compact ? "max-w-[8.5rem] px-2" : "max-w-[11.5rem] px-2.5",
	);

	const edgeFade = scrollEdges.start
		? scrollEdges.end
			? "linear-gradient(to right, transparent, black 1.5rem, black calc(100% - 1.5rem), transparent)"
			: "linear-gradient(to right, transparent, black 1.5rem)"
		: scrollEdges.end
			? "linear-gradient(to right, black calc(100% - 1.5rem), transparent)"
			: undefined;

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

	if (!dockToggle && quickActions.length === 0) {
		return (
			<div
				role="toolbar"
				aria-label={t("composer.quickBar.label")}
				className={cn("flex min-h-7 w-full items-center", className)}
			>
				<ContextMenu>
					<ContextMenuTrigger asChild>
						<button
							type="button"
							disabled={disabled}
							onClick={() => onOpenCustomize("quickActions", "new")}
							aria-label={t("composer.quickBar.add")}
							className={cn(
								"apple-press inline-flex h-6 shrink-0 items-center gap-1 rounded-full text-muted-foreground/75 text-xs transition-[background-color,color,box-shadow,transform] duration-(--motion-duration-micro) ease-(--motion-ease-out) hover:bg-muted/60 hover:text-foreground hover:ring-1 hover:ring-(--hairline-ring) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45 disabled:pointer-events-none disabled:opacity-50",
								compact ? "size-6 justify-center p-0" : "px-2",
							)}
						>
							<Plus className="size-3 shrink-0" />
							{compact ? null : (
								<span className="truncate">{t("composer.quickBar.add")}</span>
							)}
						</button>
					</ContextMenuTrigger>
					{renderBarContextMenu()}
				</ContextMenu>
			</div>
		);
	}

	return (
		<div
			role="toolbar"
			aria-label={t("composer.quickBar.label")}
			className={cn("flex min-h-7 w-full items-center gap-1", className)}
		>
			<div
				ref={scrollRef}
				style={
					edgeFade
						? { maskImage: edgeFade, WebkitMaskImage: edgeFade }
						: undefined
				}
				className="flex min-w-0 flex-1 items-center overflow-x-auto overscroll-x-contain py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
			>
				<div ref={trackRef} className="flex w-max shrink-0 items-center gap-1">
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

						const icon = (() => {
							if (isBuiltin && action.builtinId === "image" && imagePicking) {
								return <Spinner className="size-3 shrink-0" />;
							}
							const ActionIcon = quickActionIcon(action);
							return <ActionIcon className="size-3 shrink-0" aria-hidden />;
						})();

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
											<button
												type="button"
												disabled={disabled}
												className={chipClassName}
											>
												{icon}
												<span className="truncate">{label}</span>
											</button>
										</ContextMenuTrigger>
									</ComposerAddSectionPopover>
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
								<ContextMenuTrigger asChild>
									<button
										type="button"
										disabled={disabled || (isImageBuiltin && imagePicking)}
										onClick={handleClick}
										className={chipClassName}
									>
										{icon}
										<span className="truncate">{label}</span>
									</button>
								</ContextMenuTrigger>
								{contextMenuContent}
							</ContextMenu>
						);
					})}
				</div>
			</div>

			<div className="flex shrink-0 items-center gap-0.5">
				{!dockToggle && (
					<ContextMenu>
						<ContextMenuTrigger asChild>
							<button
								type="button"
								disabled={disabled}
								onClick={() => onOpenCustomize("quickActions", "new")}
								aria-label={t("composer.quickBar.add")}
								className="apple-press flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground/75 transition-[background-color,color,transform] duration-(--motion-duration-micro) ease-(--motion-ease-out) hover:bg-muted/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45 disabled:pointer-events-none disabled:opacity-50"
							>
								<Plus className="size-3.5" />
							</button>
						</ContextMenuTrigger>
						{renderBarContextMenu()}
					</ContextMenu>
				)}

				<ContextMenu>
					<ContextMenuTrigger asChild>
						<button
							type="button"
							disabled={disabled}
							onClick={() => onOpenCustomize("quickActions", null)}
							aria-label={t("composer.quickBar.customize")}
							className="apple-press flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground/75 transition-[background-color,color,transform] duration-(--motion-duration-micro) ease-(--motion-ease-out) hover:bg-muted/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45 disabled:pointer-events-none disabled:opacity-50"
						>
							<SlidersHorizontal className="size-3" />
						</button>
					</ContextMenuTrigger>
					{renderBarContextMenu()}
				</ContextMenu>
				{dockToggle}
			</div>
		</div>
	);
}
