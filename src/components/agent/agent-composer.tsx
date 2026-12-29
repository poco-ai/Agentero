import { FilePlus2, ImageIcon } from "lucide-react";
import {
	type KeyboardEvent,
	type DragEvent as ReactDragEvent,
	type ReactNode,
	type RefObject,
	useCallback,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import type { BottomMode } from "@/components/agent/bottom-chat";
import { ComposerAddMenu } from "@/components/agent/composer/composer-add-menu";
import {
	ComposerAnnotations,
	type SelectionHoverAnchor,
} from "@/components/agent/composer/composer-annotations";
import {
	ComposerAttachments,
	ComposerSteerControl,
	ComposerSubmitControl,
	useComposerImageAttach,
} from "@/components/agent/composer/composer-attachments";
import {
	ComposerCustomizeDialog,
	type ComposerCustomizeTab,
} from "@/components/agent/composer/composer-customize-dialog";
import { ComposerDropTarget } from "@/components/agent/composer/composer-drop-target";
import type { ComposerInlineInputHandle } from "@/components/agent/composer/composer-inline-input";
import { ComposerInlineInput } from "@/components/agent/composer/composer-inline-input";
import { ComposerMentionMenu } from "@/components/agent/composer/composer-mention-menu";
import { ComposerQueue } from "@/components/agent/composer/composer-queue";
import { ComposerQuickBar } from "@/components/agent/composer/composer-quick-bar";
import {
	ComposerSkillMenu,
	ComposerSlashMenu,
} from "@/components/agent/composer/composer-quick-menus";
import {
	PromptInput,
	PromptInputBody,
	PromptInputButton,
	PromptInputFooter,
	PromptInputTools,
	usePromptInputAttachments,
} from "@/components/agent/composer/prompt-input";
import { VisualReferenceCard } from "@/components/agent/composer/visual-reference-card";
import { useComposerFileDrag } from "@/components/agent/hooks/use-composer-file-drag";
import type { QueuedPrompt } from "@/components/agent/types";
import { Popover, PopoverAnchor } from "@/components/ui/popover";
import {
	useAgentSessionScope,
	useAgentSessionStore,
} from "@/hooks/use-agent-scope";
import type { AgentSkill, PromptImage } from "@/lib/agent";
import { annotationOrdinal } from "@/lib/agent/annotation-prompt";
import type { SuggestionKey } from "@/lib/agent/chat-state";
import { buildComposerAddMenuData } from "@/lib/agent/composer-add-menu";
import { extractVisualIds } from "@/lib/agent/composer-inline-tokens";
import type { ComposerPromptQuickAction } from "@/lib/agent/composer-quick-actions";
import type { PlazaMentionEntry } from "@/lib/agent/plaza-mention";
import {
	COMPOSER_IMAGE_ACCEPT,
	COMPOSER_IMAGE_MAX_BYTES,
	COMPOSER_IMAGE_MAX_FILES,
	fileUiPartsToPromptImages,
	fileUiPartToPromptImage,
	promptImageToFile,
} from "@/lib/agent/prompt-image";
import { matchAcpCommandDraft } from "@/lib/agent/prompt-references";
import {
	type AcpCommand,
	findCommandDescription,
} from "@/lib/agent/slash-commands";
import type { VisualDraft } from "@/lib/agent/visual-context-store";
import { cn } from "@/lib/core/utils";
import { notifyError } from "@/lib/platform/notify";
import { openMentionTarget } from "@/lib/workspace/actions/mention-open";
import { registerAgentHandoffReaders } from "@/lib/workspace/workspace-broadcast";

/** Copies live attachments into the handoff snapshot (blob URLs die with this webview). */
function PublishHandoffImages() {
	const attachments = usePromptInputAttachments();
	const { scopeId } = useAgentSessionScope();
	const filesRef = useRef(attachments.files);
	filesRef.current = attachments.files;
	useEffect(() => {
		if (scopeId !== null) return;
		return registerAgentHandoffReaders({
			images: async () => {
				const images: PromptImage[] = [];
				for (const file of filesRef.current) {
					const image = await fileUiPartToPromptImage(file);
					if (image) images.push(image);
				}
				return images;
			},
		});
	}, [scopeId]);
	return null;
}

/** Restores snapshot images into this webview's composer. */
function SeedHandoffImages() {
	const attachments = usePromptInputAttachments();
	const { scopeId } = useAgentSessionScope();
	const images = useAgentSessionStore((s) => s.handoff?.images);
	const deliveryId = useAgentSessionStore((s) => s.handoff?.deliveryId);
	const seededRef = useRef<string | null>(null);
	useEffect(() => {
		if (scopeId !== null || !deliveryId || !images?.length) return;
		if (seededRef.current === deliveryId) return;
		seededRef.current = deliveryId;
		attachments.add(
			images.map((image, index) => promptImageToFile(image, index)),
		);
	}, [attachments, deliveryId, images, scopeId]);
	return null;
}

/** Bridges PromptInput's image-attach action to controls outside the form card. */
function BindComposerImageAttach({
	disabled,
	attachRef,
	onPickingChange,
}: {
	disabled?: boolean;
	attachRef: RefObject<(() => Promise<void>) | null>;
	onPickingChange: (picking: boolean) => void;
}) {
	const { attachImages, picking } = useComposerImageAttach(disabled);
	useEffect(() => {
		attachRef.current = attachImages;
		return () => {
			attachRef.current = null;
		};
	}, [attachImages, attachRef]);
	useEffect(() => {
		onPickingChange(picking);
	}, [onPickingChange, picking]);
	return null;
}

export type AgentComposerProps = {
	autoFocus: boolean;
	heightPx?: number;
	bottomMode?: BottomMode;
	dockActions?: ReactNode;
	dockToggle?: ReactNode;
	onEdit?: () => void;
	/** Full-page surface: extra horizontal inset around the input shell. */
	wide?: boolean;
	config: ReactNode;
	starter?: SuggestionKey;
	onClearStarter: () => void;
	/** Workspace tab: drop the outer tinted band / top rule; only the input card remains. */
	seamless?: boolean;
	activeTabIsRunning: boolean;
	switching: boolean;
	submitting: boolean;
	composerText: string;
	onComposerTextChange: (text: string) => void;
	onComposerCaretChange: (offset: number | null) => void;
	onSubmit: (text: string, images?: PromptImage[]) => Promise<void>;
	onComposerKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
	onComposerDragOver: (e: ReactDragEvent) => void;
	onComposerDrop: (e: ReactDragEvent) => void;
	onDismissComposerMenu: () => void;
	messageQueue: QueuedPrompt[];
	onRemoveQueuedMessage: (id: string) => void;
	onUpdateQueuedMessage?: (id: string, text: string) => void;
	currentFilePath: string | null;
	contextFile: string | null;
	onIncludeFileChange: (include: boolean) => void;
	mentionChipPaths: string[];
	visualDrafts: VisualDraft[];
	onRemoveVisualDraft: (id: string) => void;
	onUpdateVisualDraftComment: (id: string, comment: string) => void;
	directoryPathSet: ReadonlySet<string>;
	paperPathSet: ReadonlySet<string>;
	labelForPath: (path: string) => string;
	selectedSkills: AgentSkill[];
	onRemoveSkill: (skillId: string) => void;
	skills: AgentSkill[];
	plazaMentionEntries: PlazaMentionEntry[];
	recentMentionPaths: string[];
	slashCommands: AcpCommand[];
	showMentionMenu: boolean;
	mentionBrowseRoot: string | null;
	mentionOptions: string[];
	mentionActiveIndex: number;
	mentionCandidates: string[];
	onLeaveMentionFolder: () => void;
	onEnterMentionFolder: (path: string) => void;
	onAttachMention: (path: string) => void;
	onMentionActiveIndexChange: (index: number) => void;
	showSkillMenu: boolean;
	skillOptions: AgentSkill[];
	skillActiveIndex: number;
	onAttachSkill: (skill: AgentSkill) => void;
	onSkillActiveIndexChange: (index: number) => void;
	showSlashMenu: boolean;
	slashOptions: AcpCommand[];
	slashActiveIndex: number;
	onAttachSlashCommand: (command: AcpCommand) => void;
	onSlashActiveIndexChange: (index: number) => void;
	onInsertPromptText: (text: string) => void;
	onCancelRun: () => void;
	canSteerCurrentRun?: boolean;
	steering?: boolean;
	onSteer?: () => void;
	onSteerQueued?: (id: string) => void;
	composerInputRef: RefObject<ComposerInlineInputHandle | null>;
};

type ReferenceHover = {
	kind: "selection" | "visual";
	id: string;
	anchor: HTMLElement;
};

export function AgentComposer(props: AgentComposerProps) {
	const {
		autoFocus,
		heightPx,
		bottomMode,
		wide = false,
		seamless = false,
		activeTabIsRunning,
		switching,
		submitting,
		composerText,
		onComposerTextChange,
		onSubmit,
		onComposerKeyDown,
		onComposerDragOver,
		onComposerDrop,
		onDismissComposerMenu,
		visualDrafts,
		showMentionMenu,
		showSkillMenu,
		showSlashMenu,
		mentionActiveIndex,
		skillActiveIndex,
		slashActiveIndex,
		onCancelRun,
	} = props;
	const { t } = useTranslation("agent");
	const bottomDock = bottomMode !== undefined;
	const manualHeight = heightPx != null && !bottomDock && !wide;
	const compact = bottomMode === "compact";
	const expandedDock = bottomMode === "conversation";
	const baseId = useId();
	const skillInfo = (skillId: string) =>
		props.selectedSkills.find((skill) => skill.id === skillId) ??
		props.skills.find((skill) => skill.id === skillId) ??
		props.skillOptions.find((skill) => skill.id === skillId);
	const commandDescription = (name: string) =>
		findCommandDescription(props.slashCommands, name);
	const hasComposerText = Boolean(composerText.trim());
	const hasVisualDrafts = extractVisualIds(composerText).some((id) =>
		visualDrafts.some((draft) => draft.id === id),
	);
	// Attachments live inside PromptInput; base gate ignores them (see ComposerSubmitControl).
	const canSubmitBase = hasComposerText || hasVisualDrafts;
	const composerMenuOpen = showMentionMenu || showSkillMenu || showSlashMenu;
	const hasQueuedMessages = props.messageQueue.length > 0;

	const isAcpCommand = useMemo(
		() => matchAcpCommandDraft(props.slashCommands, composerText) !== null,
		[composerText, props.slashCommands],
	);
	const restoreFile =
		!isAcpCommand && props.contextFile && !props.currentFilePath
			? t("composer.includeContext", {
					file: props.labelForPath(props.contextFile),
				})
			: null;
	const submitControls = (
		<div className="ml-auto flex shrink-0 items-center gap-1">
			{props.dockActions}
			{props.onSteer ? (
				<ComposerSteerControl
					canSteerRun={Boolean(props.canSteerCurrentRun)}
					composerText={composerText}
					hasMentionedPaths={props.mentionChipPaths.length > 0}
					hasSelectedSkills={props.selectedSkills.length > 0}
					hasVisualDrafts={hasVisualDrafts}
					isAcpCommand={isAcpCommand}
					steering={Boolean(props.steering)}
					onSteer={props.onSteer}
				/>
			) : null}
			<ComposerSubmitControl
				canSubmitBase={canSubmitBase}
				switching={switching}
				submitting={submitting}
				activeTabIsRunning={activeTabIsRunning}
				onCancelRun={onCancelRun}
			/>
		</div>
	);
	const addMenuData = useMemo(
		() =>
			buildComposerAddMenuData({
				mentionCandidates: props.mentionCandidates,
				paperPathSet: props.paperPathSet,
				labelForPath: props.labelForPath,
				attachedPaths: props.mentionChipPaths,
				recentPaths: props.recentMentionPaths,
				plazaEntries: props.plazaMentionEntries,
				skills: props.skills,
				commands: props.slashCommands,
				selectedSkillIds: props.selectedSkills.map((skill) => skill.id),
			}),
		[
			props.labelForPath,
			props.mentionCandidates,
			props.mentionChipPaths,
			props.paperPathSet,
			props.plazaMentionEntries,
			props.recentMentionPaths,
			props.selectedSkills,
			props.skills,
			props.slashCommands,
		],
	);
	const [customizeOpen, setCustomizeOpen] = useState(false);
	const [customizeTab, setCustomizeTab] =
		useState<ComposerCustomizeTab>("quickActions");
	const [customizeEditActionId, setCustomizeEditActionId] = useState<
		string | "new" | null
	>(null);
	const [customizeEditorOnly, setCustomizeEditorOnly] = useState(false);
	const openCustomizeDialog = useCallback(
		(tab: ComposerCustomizeTab, editActionId: string | "new" | null = null) => {
			setCustomizeTab(tab);
			setCustomizeEditActionId(editActionId);
			setCustomizeEditorOnly(Boolean(editActionId));
			setCustomizeOpen(true);
		},
		[],
	);

	const imageAttachRef = useRef<(() => Promise<void>) | null>(null);
	const [imagePicking, setImagePicking] = useState(false);
	const handleQuickBarAttachImage = useCallback(() => {
		void imageAttachRef.current?.();
	}, []);

	const { onInsertPromptText } = props;
	const handleRunQuickAction = useCallback(
		(action: ComposerPromptQuickAction) => {
			onInsertPromptText(action.prompt);
		},
		[onInsertPromptText],
	);

	const addMenu = (
		<ComposerAddMenu
			disabled={switching}
			data={addMenuData}
			directoryPaths={props.directoryPathSet}
			paperPaths={props.paperPathSet}
			labelForPath={props.labelForPath}
			skills={props.skills}
			onAttachPath={props.onAttachMention}
			onAttachSkill={props.onAttachSkill}
			onAttachCommand={props.onAttachSlashCommand}
			onRunQuickAction={handleRunQuickAction}
			onOpenCustomize={openCustomizeDialog}
		/>
	);
	const [referenceHover, setReferenceHover] = useState<ReferenceHover | null>(
		null,
	);
	const hoverOpenTimer = useRef<number | null>(null);
	const hoverCloseTimer = useRef<number | null>(null);
	const referenceHoverRef = useRef(referenceHover);
	referenceHoverRef.current = referenceHover;
	const pendingHoverRef = useRef<ReferenceHover | null>(null);
	const clearHoverTimers = useCallback(() => {
		if (hoverOpenTimer.current != null) {
			window.clearTimeout(hoverOpenTimer.current);
			hoverOpenTimer.current = null;
		}
		if (hoverCloseTimer.current != null) {
			window.clearTimeout(hoverCloseTimer.current);
			hoverCloseTimer.current = null;
		}
	}, []);
	const onReferencePointer = useCallback(
		(
			kind: ReferenceHover["kind"],
			phase: "enter" | "leave",
			id: string,
			anchor: HTMLElement,
		) => {
			if (phase === "enter") {
				if (hoverCloseTimer.current != null) {
					window.clearTimeout(hoverCloseTimer.current);
					hoverCloseTimer.current = null;
				}
				const next = { kind, id, anchor };
				pendingHoverRef.current = next;
				const current = referenceHoverRef.current;
				if (current?.kind === kind && current.id === id) {
					if (current.anchor !== anchor) setReferenceHover(next);
					return;
				}
				// A move between chips keeps the timer already running and opens
				// whichever reference the pointer settled on.
				if (hoverOpenTimer.current != null) return;
				hoverOpenTimer.current = window.setTimeout(() => {
					hoverOpenTimer.current = null;
					const pending = pendingHoverRef.current;
					if (pending) setReferenceHover(pending);
				}, 150);
				return;
			}
			const pending = pendingHoverRef.current;
			if (pending?.kind === kind && pending.id === id) {
				pendingHoverRef.current = null;
			}
			if (hoverOpenTimer.current != null && pendingHoverRef.current == null) {
				window.clearTimeout(hoverOpenTimer.current);
				hoverOpenTimer.current = null;
			}
			if (hoverCloseTimer.current != null) {
				window.clearTimeout(hoverCloseTimer.current);
			}
			hoverCloseTimer.current = window.setTimeout(() => {
				hoverCloseTimer.current = null;
				pendingHoverRef.current = null;
				setReferenceHover(null);
			}, 180);
		},
		[],
	);
	const holdReferenceHover = useCallback(() => {
		if (hoverCloseTimer.current != null) {
			window.clearTimeout(hoverCloseTimer.current);
			hoverCloseTimer.current = null;
		}
	}, []);
	const releaseReferenceHover = useCallback(() => {
		clearHoverTimers();
		pendingHoverRef.current = null;
		setReferenceHover(null);
	}, [clearHoverTimers]);
	useEffect(() => clearHoverTimers, [clearHoverTimers]);
	const selectionHover: SelectionHoverAnchor | null =
		referenceHover?.kind === "selection" ? referenceHover : null;
	const visualHover = referenceHover?.kind === "visual" ? referenceHover : null;
	const hoveredVisual = visualHover
		? (visualDrafts.find((draft) => draft.id === visualHover.id) ?? null)
		: null;
	useEffect(() => {
		if (visualHover && !hoveredVisual) releaseReferenceHover();
	}, [hoveredVisual, releaseReferenceHover, visualHover]);
	const {
		shellRef,
		isFileDragOver,
		onFileDragEnter,
		onFileDragLeave,
		onFileDragOver,
		onFileDropHighlightEnd,
	} = useComposerFileDrag();
	const shellRadiusClass = seamless ? "rounded-2xl" : "rounded-xl";

	return (
		<div
			className={cn(
				"flex min-w-0 shrink-0 flex-col gap-1.5 px-3 pt-1 pb-2",
				wide && "px-5 pb-4 @min-[42rem]/chat:px-11",
				bottomDock && "gap-1 bg-transparent p-1.5",
				expandedDock && "border-t pt-1",
			)}
		>
			{hasQueuedMessages ? (
				<ComposerQueue
					className={shellRadiusClass}
					compact={compact}
					messageQueue={props.messageQueue}
					onRemoveQueuedMessage={props.onRemoveQueuedMessage}
					onUpdateQueuedMessage={props.onUpdateQueuedMessage}
					canSteer={props.canSteerCurrentRun}
					steering={props.steering}
					onSteerQueued={props.onSteerQueued}
					slashCommands={props.slashCommands}
					skills={props.skills}
					labelForPath={props.labelForPath}
					onOpenMention={openMentionTarget}
					passiveFilePath={props.currentFilePath}
				/>
			) : null}
			<div
				ref={shellRef}
				data-composer-drop-shell
				className="relative flex min-h-0 flex-col"
				style={manualHeight ? { height: heightPx } : undefined}
			>
				{visualHover && hoveredVisual ? (
					<VisualReferenceCard
						draft={hoveredVisual}
						index={
							annotationOrdinal(composerText, "visual", hoveredVisual.id) ??
							visualDrafts.findIndex((draft) => draft.id === hoveredVisual.id) +
								1
						}
						anchor={visualHover.anchor}
						labelForPath={props.labelForPath}
						paperPaths={props.paperPathSet}
						onHoverHold={holdReferenceHover}
						onHoverRelease={releaseReferenceHover}
						onRemove={props.onRemoveVisualDraft}
						onUpdateComment={props.onUpdateVisualDraftComment}
					/>
				) : null}
				<div className="relative min-h-0 flex-1">
					<PromptInput
						className={cn("w-full", manualHeight && "h-full")}
						inputGroupClassName={cn(
							"@container/composer h-auto min-h-0 flex-col border-border bg-card shadow-xs has-disabled:bg-card has-disabled:opacity-100 dark:bg-card dark:has-disabled:bg-card",
							shellRadiusClass,
							manualHeight && "h-full!",
							bottomDock && "border-0 shadow-none",
							isFileDragOver &&
								"border-transparent bg-accent/40 ring-1 ring-ring/50",
						)}
						accept={COMPOSER_IMAGE_ACCEPT}
						multiple
						maxFiles={COMPOSER_IMAGE_MAX_FILES}
						maxFileSize={COMPOSER_IMAGE_MAX_BYTES}
						onError={(err) => {
							if (err.code === "accept") {
								notifyError(t("composer.imageAcceptError"));
								return;
							}
							notifyError(err.message);
						}}
						onDragEnter={onFileDragEnter}
						onDragLeave={onFileDragLeave}
						onDragOver={onFileDragOver}
						onDrop={onFileDropHighlightEnd}
						onSubmit={async ({ files }) => {
							const images = fileUiPartsToPromptImages(files);
							// Prefer controlled draft (includes inline token markers).
							await onSubmit(composerText, images.length ? images : undefined);
						}}
					>
						<PublishHandoffImages />
						<SeedHandoffImages />
						<BindComposerImageAttach
							disabled={switching}
							attachRef={imageAttachRef}
							onPickingChange={setImagePicking}
						/>
						<ComposerAnnotations
							value={composerText}
							hover={selectionHover}
							onHoverHold={holdReferenceHover}
							onHoverRelease={releaseReferenceHover}
							labelForPath={props.labelForPath}
							paperPaths={props.paperPathSet}
						/>
						<PromptInputBody>
							<Popover
								open={composerMenuOpen}
								modal={false}
								onOpenChange={(open) => {
									if (!open) onDismissComposerMenu();
								}}
							>
								<PopoverAnchor asChild>
									<ComposerDropTarget
										className={cn(
											"relative flex w-full overflow-hidden *:min-w-0",
											compact
												? "min-h-0 flex-row items-end gap-1 px-2 py-1.5"
												: "min-h-0 flex-auto flex-col px-3 pt-2.5",
											expandedDock &&
												"pt-1 @min-[30rem]/composer:flex-row @min-[30rem]/composer:items-baseline @min-[30rem]/composer:gap-2",
										)}
										onVaultPathDragOver={onComposerDragOver}
										onVaultPathDrop={onComposerDrop}
									>
										{compact ? addMenu : null}
										<ComposerAttachments
											compact={compact}
											inline={expandedDock}
											path={
												isAcpCommand || !props.currentFilePath
													? null
													: props.contextFile
											}
											starter={
												isAcpCommand
													? undefined
													: props.starter && t(`suggestions.${props.starter}`)
											}
											onClearStarter={props.onClearStarter}
											onRemoveFile={() => props.onIncludeFileChange(false)}
											labelForPath={props.labelForPath}
											directoryPaths={props.directoryPathSet}
											paperPaths={props.paperPathSet}
										/>
										{/* The three menus stay in this Popover subtree on purpose — PopoverContent needs its context. */}
										{showMentionMenu ? (
											<ComposerMentionMenu
												baseId={baseId}
												mentionBrowseRoot={props.mentionBrowseRoot}
												mentionOptions={props.mentionOptions}
												mentionActiveIndex={mentionActiveIndex}
												directoryPathSet={props.directoryPathSet}
												paperPathSet={props.paperPathSet}
												labelForPath={props.labelForPath}
												onLeaveMentionFolder={props.onLeaveMentionFolder}
												onEnterMentionFolder={props.onEnterMentionFolder}
												onAttachMention={props.onAttachMention}
												onMentionActiveIndexChange={
													props.onMentionActiveIndexChange
												}
											/>
										) : null}
										{showSkillMenu ? (
											<ComposerSkillMenu
												baseId={baseId}
												skillOptions={props.skillOptions}
												skillActiveIndex={skillActiveIndex}
												onAttachSkill={props.onAttachSkill}
												onSkillActiveIndexChange={
													props.onSkillActiveIndexChange
												}
											/>
										) : null}
										{showSlashMenu ? (
											<ComposerSlashMenu
												baseId={baseId}
												slashOptions={props.slashOptions}
												slashActiveIndex={slashActiveIndex}
												onAttachSlashCommand={props.onAttachSlashCommand}
												onSlashActiveIndexChange={
													props.onSlashActiveIndexChange
												}
											/>
										) : null}
										<ComposerInlineInput
											ref={props.composerInputRef}
											onFocus={props.onEdit}
											className={cn(
												"wrap-anywhere",
												compact
													? "mb-1 h-auto max-h-[1lh] flex-none"
													: cn(
															"min-h-7 py-0.5 text-sm leading-6",
															!manualHeight &&
																"max-h-[min(11lh,30dvh)] flex-auto",
														),
											)}
											aria-label={t("composer.label")}
											placeholderClassName={
												compact
													? "truncate"
													: "truncate py-0.5 text-sm leading-6"
											}
											autoFocus={Boolean(autoFocus)}
											compact={compact}
											value={composerText}
											onValueChange={onComposerTextChange}
											onCaretChange={props.onComposerCaretChange}
											onKeyDown={onComposerKeyDown}
											disabled={switching}
											labelForPath={props.labelForPath}
											directoryPaths={props.directoryPathSet}
											paperPaths={props.paperPathSet}
											visualDrafts={visualDrafts}
											onSelectionPointer={(phase, id, anchor) =>
												onReferencePointer("selection", phase, id, anchor)
											}
											onVisualPointer={(phase, id, anchor) =>
												onReferencePointer("visual", phase, id, anchor)
											}
											onOpenMention={openMentionTarget}
											skillLabel={(skillId) =>
												skillInfo(skillId)?.name ?? skillId
											}
											skillDescription={(skillId) =>
												skillInfo(skillId)?.description || undefined
											}
											commandDescription={commandDescription}
											aria-expanded={
												showMentionMenu || showSkillMenu || showSlashMenu
											}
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
												showMentionMenu && props.mentionOptions.length > 0
													? `${baseId}-mention-option-${mentionActiveIndex}`
													: showSkillMenu
														? `${baseId}-skill-option-${skillActiveIndex}`
														: showSlashMenu
															? `${baseId}-slash-option-${slashActiveIndex}`
															: undefined
											}
											placeholder={
												activeTabIsRunning
													? t("composer.followUpPlaceholder")
													: t("composer.placeholder")
											}
										/>
										{compact ? submitControls : null}
									</ComposerDropTarget>
								</PopoverAnchor>
							</Popover>
						</PromptInputBody>
						{!compact && (
							<PromptInputFooter
								className={cn(
									"flex-nowrap gap-1 px-2 pt-2 pb-2",
									expandedDock && "py-1",
								)}
							>
								<PromptInputTools className="flex-nowrap">
									{addMenu}
									{restoreFile && (
										<PromptInputButton
											type="button"
											className="size-7 shrink-0"
											aria-label={restoreFile}
											tooltip={restoreFile}
											onClick={() => props.onIncludeFileChange(true)}
										>
											<FilePlus2 />
										</PromptInputButton>
									)}
									{props.config}
								</PromptInputTools>
								{submitControls}
							</PromptInputFooter>
						)}
					</PromptInput>
					{isFileDragOver ? (
						<div
							className={cn(
								"pointer-events-none absolute inset-0 z-20 flex items-center justify-center",
								shellRadiusClass,
								"border border-ring/50 border-dashed bg-accent/40 backdrop-blur-[1px]",
							)}
							aria-hidden
						>
							<div className="flex items-center gap-2 rounded-full bg-card/95 px-3 py-1.5 font-medium text-foreground text-xs shadow-raised ring-1 ring-(--hairline-ring)">
								<ImageIcon className="size-3.5 shrink-0" />
								<span>{t("composer.dropImageHint")}</span>
							</div>
						</div>
					) : null}
				</div>
			</div>
			<ComposerQuickBar
				className={bottomMode === "compact" ? "hidden" : undefined}
				dockToggle={props.dockToggle}
				disabled={switching}
				compact
				data={addMenuData}
				directoryPaths={props.directoryPathSet}
				paperPaths={props.paperPathSet}
				imagePicking={imagePicking}
				onAttachImage={handleQuickBarAttachImage}
				onAttachPath={props.onAttachMention}
				onAttachSkill={props.onAttachSkill}
				onAttachCommand={props.onAttachSlashCommand}
				onRunQuickAction={handleRunQuickAction}
				onOpenCustomize={openCustomizeDialog}
			/>
			{customizeOpen ? (
				<ComposerCustomizeDialog
					open={customizeOpen}
					onOpenChange={(open) => {
						setCustomizeOpen(open);
						if (!open) setCustomizeEditActionId(null);
					}}
					initialTab={customizeTab}
					initialEditActionId={customizeEditActionId}
					editorOnly={customizeEditorOnly}
					mentionCandidates={props.mentionCandidates}
					directoryPathSet={props.directoryPathSet}
					paperPathSet={props.paperPathSet}
					labelForPath={props.labelForPath}
					plazaMentionEntries={props.plazaMentionEntries}
					recentMentionPaths={props.recentMentionPaths}
					skills={props.skills}
					commands={props.slashCommands}
				/>
			) : null}
		</div>
	);
}
