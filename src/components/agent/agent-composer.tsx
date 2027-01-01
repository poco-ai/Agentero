import { ImageIcon } from "lucide-react";
import {
	type KeyboardEvent,
	memo,
	type DragEvent as ReactDragEvent,
	type ReactNode,
	type RefObject,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import type { BottomMode } from "@/components/agent/bottom-chat";
import {
	formatWorkingElapsed,
	useRunElapsedSeconds,
} from "@/components/agent/bottom-chat";
import {
	type ComposerAddExtraSection,
	ComposerAddMenu,
} from "@/components/agent/composer/composer-add-menu";
import {
	ComposerAnnotations,
	type SelectionHoverAnchor,
} from "@/components/agent/composer/composer-annotations";
import {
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
	PromptInputFooter,
	PromptInputTools,
	usePromptInputAttachments,
} from "@/components/agent/composer/prompt-input";
import {
	ImageReferenceCard,
	VisualReferenceCard,
} from "@/components/agent/composer/visual-reference-card";
import { useComposerFileDrag } from "@/components/agent/hooks/use-composer-file-drag";
import type { QueueAction, QueuedPrompt } from "@/components/agent/types";
import { Popover, PopoverAnchor } from "@/components/ui/popover";
import {
	useAgentSessionScope,
	useAgentSessionStore,
} from "@/hooks/use-agent-scope";
import type { AgentSkill, PromptImage } from "@/lib/agent";
import { annotationOrdinal } from "@/lib/agent/annotation-prompt";
import {
	buildComposerAddMenuData,
	type ComposerAddMenuData,
} from "@/lib/agent/composer-add-menu";
import {
	encodeImageToken,
	extractImageIds,
	extractVisualIds,
	insertTokensAt,
	referenceInsertionOffset,
	removeImageToken,
} from "@/lib/agent/composer-inline-tokens";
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
import {
	planVisualMarkerSync,
	type VisualMarkerBaseline,
} from "@/lib/agent/visual-marker-sync";
import { cn } from "@/lib/core/utils";
import { notifyError } from "@/lib/platform/notify";
import { openMentionTarget } from "@/lib/workspace/actions/mention-open";
import { registerAgentHandoffReaders } from "@/lib/workspace/workspace-broadcast";

/** Copies live attachments into the handoff snapshot (blob URLs die with this webview). */
function PublishHandoffImages() {
	const { files } = usePromptInputAttachments();
	const { scopeId } = useAgentSessionScope();
	const filesRef = useRef(files);
	filesRef.current = files;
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

/**
 * Syncs PromptInput's image attachments with inline `{{img:id}}` tokens in the
 * active session's draft and renders the floating preview card on chip hover.
 */
function ComposerImageBridge({
	sessionIdentity,
	composerText,
	onComposerTextChange,
	composerInputRef,
	imageHover,
	onHoverHold,
	onHoverRelease,
}: {
	sessionIdentity: string;
	composerText: string;
	onComposerTextChange: (text: string) => void;
	composerInputRef: RefObject<ComposerInlineInputHandle | null>;
	imageHover: { id: string; anchor: HTMLElement } | null;
	onHoverHold: () => void;
	onHoverRelease: () => void;
}) {
	const attachments = usePromptInputAttachments();
	const { scopeId } = useAgentSessionScope();
	const handoff = useAgentSessionStore((s) =>
		scopeId === null ? s.handoff : null,
	);
	const seeded = useRef<string | null>(null);
	const syncRef = useRef<VisualMarkerBaseline | null>(null);

	useLayoutEffect(() => {
		// A child layout effect can run before the form ref is attached. Restore
		// the original ids after the commit, before pruning unmatched tokens.
		if (
			handoff?.deliveryId &&
			handoff.images.length &&
			seeded.current !== handoff.deliveryId
		) {
			let cancelled = false;
			queueMicrotask(() => {
				if (cancelled) return;
				seeded.current = handoff.deliveryId;
				attachments.add(
					handoff.images.map(promptImageToFile),
					handoff.images.map((image) => image.id),
				);
			});
			return () => {
				cancelled = true;
			};
		}
		const textIds = extractImageIds(composerText);
		const storeIds = attachments.allFileIds;
		const plan = planVisualMarkerSync({
			identity: sessionIdentity,
			textIds,
			storeIds,
			prev: syncRef.current,
		});
		syncRef.current = { identity: sessionIdentity, textIds, storeIds };

		for (const id of plan.removeDraftIds) {
			attachments.remove(id);
		}

		let next = composerText;
		if (plan.stripMarkerIds.length > 0) {
			next = plan.stripMarkerIds.reduce(
				(text, id) => removeImageToken(text, id),
				next,
			);
		}
		if (plan.insertDraftIds.length > 0) {
			const have = new Set(extractImageIds(next));
			const tokens = plan.insertDraftIds
				.filter((id) => !have.has(id))
				.map((id) => encodeImageToken(id))
				.join("");
			if (tokens) {
				const caret = composerInputRef.current?.getCaretOffset() ?? null;
				const result = insertTokensAt(
					next,
					referenceInsertionOffset(next, caret),
					tokens,
				);
				next = result.text;
				composerInputRef.current?.setPendingCaret(result.caret, result.text);
			}
		}
		if (next !== composerText) {
			onComposerTextChange(next);
		}
	}, [
		attachments,
		composerInputRef,
		composerText,
		handoff,
		onComposerTextChange,
		sessionIdentity,
	]);

	const hoveredImage = imageHover
		? (attachments.files.find((file) => file.id === imageHover.id) ?? null)
		: null;
	useEffect(() => {
		if (imageHover && !hoveredImage) onHoverRelease();
	}, [hoveredImage, imageHover, onHoverRelease]);

	if (!imageHover || !hoveredImage) return null;
	return (
		<ImageReferenceCard
			image={hoveredImage}
			anchor={imageHover.anchor}
			onHoverHold={onHoverHold}
			onHoverRelease={onHoverRelease}
			onRemove={(id) => {
				attachments.remove(id);
				const next = removeImageToken(composerText, id);
				if (next !== composerText) onComposerTextChange(next);
			}}
		/>
	);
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
	draftKey: string;
	autoFocus: boolean;
	heightPx?: number;
	bottomMode?: BottomMode;
	dockRightControls?: ReactNode;
	dockMenuSections?: readonly ComposerAddExtraSection[];
	onEdit?: () => void;
	/** Full-page surface: extra horizontal inset around the input shell. */
	wide?: boolean;
	config: ReactNode;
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
	onQueueAction: (id: string, action: QueueAction) => void;
	currentFilePath: string | null;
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
	kind: "selection" | "visual" | "image";
	id: string;
	anchor: HTMLElement;
};

export const AgentComposer = memo(function AgentComposer(
	props: AgentComposerProps,
) {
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
	const elapsedSeconds = useRunElapsedSeconds(bottomDock && activeTabIsRunning);
	const workingPlaceholder =
		bottomDock && activeTabIsRunning
			? t("dock.workingElapsed", {
					duration: formatWorkingElapsed(elapsedSeconds, t),
				})
			: null;
	const baseId = useId();
	const skillInfo = (skillId: string) =>
		props.selectedSkills.find((skill) => skill.id === skillId) ??
		props.skills.find((skill) => skill.id === skillId) ??
		props.skillOptions.find((skill) => skill.id === skillId);
	const commandDescription = (name: string) =>
		findCommandDescription(props.slashCommands, name);
	// Keyed by content: these ids feed the attachments context, and a fresh array
	// per keystroke would re-render every consumer, including the "+" menu.
	const inlineImageKey = extractImageIds(composerText).join("\n");
	const inlineImageIds = useMemo(
		() => (inlineImageKey ? inlineImageKey.split("\n") : []),
		[inlineImageKey],
	);
	const hasComposerText = Boolean(composerText.trim());
	// IME text reaches `composerText` only once the composition ends. Until then
	// an otherwise empty draft is still sendable: pressing Send commits it first.
	const [isComposing, setIsComposing] = useState(false);
	const composingEmptyDraft = isComposing && !hasComposerText;
	const hasVisualDrafts = extractVisualIds(composerText).some((id) =>
		visualDrafts.some((draft) => draft.id === id),
	);
	/** IME text committed by the submit itself, newer than this render's draft. */
	const flushedTextRef = useRef<string | null>(null);
	// Attachments live inside PromptInput; base gate ignores them (see ComposerSubmitControl).
	const canSubmitBase =
		hasComposerText || hasVisualDrafts || composingEmptyDraft;
	const composerMenuOpen = showMentionMenu || showSkillMenu || showSlashMenu;
	const hasQueuedMessages = props.messageQueue.length > 0;

	const isAcpCommand = useMemo(
		() => matchAcpCommandDraft(props.slashCommands, composerText) !== null,
		[composerText, props.slashCommands],
	);
	const submitControls = (
		<div className="ml-auto flex shrink-0 items-center gap-1">
			{bottomDock ? props.dockRightControls : null}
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
				hasQueuedMessages={hasQueuedMessages}
				onCancelRun={onCancelRun}
			/>
		</div>
	);
	// Labels and sorts every Vault path, so only an open section list reads it.
	const getAddMenuData = useMemo(() => {
		let data: ComposerAddMenuData | null = null;
		return () => {
			data ??= buildComposerAddMenuData({
				mentionCandidates: props.mentionCandidates,
				paperPathSet: props.paperPathSet,
				labelForPath: props.labelForPath,
				attachedPaths: props.mentionChipPaths,
				recentPaths: props.recentMentionPaths,
				plazaEntries: props.plazaMentionEntries,
				skills: props.skills,
				commands: props.slashCommands,
				selectedSkillIds: props.selectedSkills.map((skill) => skill.id),
			});
			return data;
		};
	}, [
		props.labelForPath,
		props.mentionCandidates,
		props.mentionChipPaths,
		props.paperPathSet,
		props.plazaMentionEntries,
		props.recentMentionPaths,
		props.selectedSkills,
		props.skills,
		props.slashCommands,
	]);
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

	const handleAttachmentError = useCallback(
		(err: { code: string; message: string }) => {
			notifyError(
				err.code === "accept" ? t("composer.imageAcceptError") : err.message,
			);
		},
		[t],
	);

	const addMenu = (
		<ComposerAddMenu
			disabled={switching}
			getData={getAddMenuData}
			directoryPaths={props.directoryPathSet}
			paperPaths={props.paperPathSet}
			labelForPath={props.labelForPath}
			skills={props.skills}
			onAttachPath={props.onAttachMention}
			onAttachSkill={props.onAttachSkill}
			onAttachCommand={props.onAttachSlashCommand}
			onRunQuickAction={handleRunQuickAction}
			onOpenCustomize={openCustomizeDialog}
			extraSections={bottomDock ? props.dockMenuSections : undefined}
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
	const imageHover = referenceHover?.kind === "image" ? referenceHover : null;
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
	const shellRadiusClass = seamless ? "rounded-[24px]" : "rounded-[22px]";

	const quickBar = (
		<ComposerQuickBar
			className={bottomMode === "compact" ? "hidden" : undefined}
			disabled={switching}
			compact
			getData={getAddMenuData}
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
	);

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
					onQueueAction={props.onQueueAction}
					disabled={switching}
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
			{bottomDock ? quickBar : null}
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
							"@container/composer h-auto min-h-0 flex-col border-border bg-card shadow-xs has-disabled:bg-card has-disabled:opacity-100 has-[[data-slot=input-group-control]:focus-visible]:border-border has-[[data-slot=input-group-control]:focus-visible]:ring-0 dark:bg-card dark:has-disabled:bg-card",
							shellRadiusClass,
							manualHeight && "h-full!",
							bottomDock &&
								"border-0 shadow-none has-[[data-slot=input-group-control]:focus-visible]:border-transparent",
							isFileDragOver &&
								"border-transparent bg-accent/40 ring-1 ring-ring/50",
						)}
						accept={COMPOSER_IMAGE_ACCEPT}
						multiple
						maxFiles={COMPOSER_IMAGE_MAX_FILES}
						maxFileSize={COMPOSER_IMAGE_MAX_BYTES}
						draftKey={props.draftKey}
						submitFileIds={inlineImageIds}
						onError={handleAttachmentError}
						onDragEnter={onFileDragEnter}
						onDragLeave={onFileDragLeave}
						onDragOver={onFileDragOver}
						onDrop={onFileDropHighlightEnd}
						onSubmitCapture={() => {
							flushedTextRef.current =
								props.composerInputRef.current?.flushComposition() ?? null;
						}}
						onSubmit={async ({ files }) => {
							const flushedText = flushedTextRef.current;
							flushedTextRef.current = null;
							const images = fileUiPartsToPromptImages(files);
							// Prefer controlled draft (includes inline token markers).
							await onSubmit(
								flushedText ?? composerText,
								images.length ? images : undefined,
							);
						}}
					>
						<PublishHandoffImages />
						<ComposerImageBridge
							sessionIdentity={props.draftKey}
							composerText={composerText}
							onComposerTextChange={onComposerTextChange}
							composerInputRef={props.composerInputRef}
							imageHover={imageHover}
							onHoverHold={holdReferenceHover}
							onHoverRelease={releaseReferenceHover}
						/>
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
											bottomDock
												? "min-h-8 flex-row items-end gap-1.5 px-2 py-1.5"
												: "min-h-0 flex-auto flex-col px-3 pt-2.5 pb-1",
										)}
										onVaultPathDragOver={onComposerDragOver}
										onVaultPathDrop={onComposerDrop}
									>
										{bottomDock ? addMenu : null}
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
												bottomDock
													? cn(
															"mb-0.5 h-auto min-h-6 flex-1 py-0.5 text-sm leading-5",
															compact
																? "max-h-[1lh]"
																: "max-h-[min(7lh,24dvh)] scroll-pb-1",
														)
													: cn(
															"min-h-8 scroll-pb-2 pt-0.5 pb-2 text-sm leading-6",
															!manualHeight &&
																"max-h-[min(11lh,30dvh)] flex-auto",
														),
											)}
											aria-label={t("composer.label")}
											placeholderClassName={
												bottomDock
													? "truncate py-0.5 text-sm leading-5"
													: "truncate pt-0.5 pb-2 text-sm leading-6"
											}
											autoFocus={Boolean(autoFocus)}
											compact={bottomDock}
											value={composerText}
											onValueChange={onComposerTextChange}
											onComposingChange={setIsComposing}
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
											onImagePointer={(phase, id, anchor) =>
												onReferencePointer("image", phase, id, anchor)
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
												workingPlaceholder
													? workingPlaceholder
													: activeTabIsRunning || hasQueuedMessages
														? t("composer.followUpPlaceholder")
														: t("composer.placeholder")
											}
										/>
										{bottomDock ? submitControls : null}
									</ComposerDropTarget>
								</PopoverAnchor>
							</Popover>
						</PromptInputBody>
						{!bottomDock && (
							<PromptInputFooter className="flex-nowrap gap-1 px-2.5 pt-2 pb-2.5">
								<PromptInputTools className="flex-nowrap">
									{addMenu}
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
			{!bottomDock ? quickBar : null}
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
});
