import { ImageIcon } from "lucide-react";
import {
	type KeyboardEvent,
	type DragEvent as ReactDragEvent,
	type ReactNode,
	type RefObject,
	useCallback,
	useEffect,
	useLayoutEffect,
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
import { ComposerToolbar } from "@/components/agent/composer/composer-toolbar";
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
import type { QueuedPrompt } from "@/components/agent/types";
import { Popover, PopoverAnchor } from "@/components/ui/popover";
import {
	useAgentSessionScope,
	useAgentSessionStore,
} from "@/hooks/use-agent-scope";
import type { AgentSkill, PromptImage } from "@/lib/agent";
import { annotationOrdinal } from "@/lib/agent/annotation-prompt";
import { buildComposerAddMenuData } from "@/lib/agent/composer-add-menu";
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
function PublishHandoffImages({
	activeImageIds,
}: {
	activeImageIds: readonly string[];
}) {
	const attachments = usePromptInputAttachments();
	const { scopeId } = useAgentSessionScope();
	const filesRef = useRef(attachments.files);
	filesRef.current = attachments.files;
	const activeIdsRef = useRef(activeImageIds);
	activeIdsRef.current = activeImageIds;
	useEffect(() => {
		if (scopeId !== null) return;
		return registerAgentHandoffReaders({
			images: async () => {
				const byId = new Map(filesRef.current.map((file) => [file.id, file]));
				const ordered = activeIdsRef.current
					.map((id) => byId.get(id))
					.filter((file): file is (typeof filesRef.current)[number] =>
						Boolean(file),
					);
				const images: PromptImage[] = [];
				for (const file of ordered) {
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
function SeedHandoffImages({
	seededRef,
}: {
	seededRef: RefObject<string | null>;
}) {
	const attachments = usePromptInputAttachments();
	const { scopeId } = useAgentSessionScope();
	const images = useAgentSessionStore((s) => s.handoff?.images);
	const deliveryId = useAgentSessionStore((s) => s.handoff?.deliveryId);
	useLayoutEffect(() => {
		if (scopeId !== null || !deliveryId || !images?.length) return;
		if (seededRef.current === deliveryId) return;
		seededRef.current = deliveryId;
		attachments.add(
			images.map((image, index) => promptImageToFile(image, index)),
			images.map((image) => image.id),
		);
	}, [attachments, deliveryId, images, scopeId, seededRef]);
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
	handoffSeededRef,
}: {
	sessionIdentity: string;
	composerText: string;
	onComposerTextChange: (text: string) => void;
	composerInputRef: RefObject<ComposerInlineInputHandle | null>;
	imageHover: { id: string; anchor: HTMLElement } | null;
	onHoverHold: () => void;
	onHoverRelease: () => void;
	handoffSeededRef: RefObject<string | null>;
}) {
	const attachments = usePromptInputAttachments();
	const { scopeId } = useAgentSessionScope();
	const handoffDeliveryId = useAgentSessionStore((s) => s.handoff?.deliveryId);
	const handoffImageCount = useAgentSessionStore(
		(s) => s.handoff?.images?.length ?? 0,
	);
	const syncRef = useRef<VisualMarkerBaseline | null>(null);

	useLayoutEffect(() => {
		const textIds = extractImageIds(composerText);
		const storeIds = attachments.files.map((file) => file.id);
		const handoffPending =
			scopeId === null &&
			Boolean(
				handoffDeliveryId &&
					handoffImageCount > 0 &&
					handoffSeededRef.current !== handoffDeliveryId,
			);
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
		if (!handoffPending && plan.stripMarkerIds.length > 0) {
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
		handoffDeliveryId,
		handoffImageCount,
		handoffSeededRef,
		onComposerTextChange,
		scopeId,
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
	autoFocus: boolean;
	heightPx?: number;
	bottomMode?: BottomMode;
	dockActions?: ReactNode;
	dockToggle?: ReactNode;
	onEdit?: () => void;
	compact?: boolean;
	/** Full-page surface: extra horizontal inset around the input shell. */
	wide?: boolean;
	/** Workspace tab: model / fast controls just before the send button. */
	footerEnd?: ReactNode;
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
	const { scopeId } = useAgentSessionScope();
	const activeTabId = useAgentSessionStore((s) => s.activeTabId);
	const imageSessionIdentity = `${scopeId ?? "main"}::${activeTabId ?? "draft"}`;
	const handoffSeededRef = useRef<string | null>(null);
	const bottomDock = bottomMode !== undefined;
	const compact = bottomDock || (props.compact ?? false);
	const skillInfo = (skillId: string) =>
		props.selectedSkills.find((skill) => skill.id === skillId) ??
		props.skills.find((skill) => skill.id === skillId) ??
		props.skillOptions.find((skill) => skill.id === skillId);
	const commandDescription = (name: string) =>
		findCommandDescription(props.slashCommands, name);
	const inlineImageIds = useMemo(
		() => extractImageIds(composerText),
		[composerText],
	);
	const hasComposerText = Boolean(composerText.trim());
	const hasVisualDrafts = extractVisualIds(composerText).some((id) =>
		visualDrafts.some((draft) => draft.id === id),
	);
	// Attachments live inside PromptInput; base gate ignores them (see ComposerSubmitControl).
	const canSubmitBase = hasComposerText || hasVisualDrafts;
	const composerMenuOpen = showMentionMenu || showSkillMenu || showSlashMenu;
	const hasQueuedMessages = props.messageQueue.length > 0;
	const workspaceFooter = Boolean(props.footerEnd);
	const isAcpCommand = useMemo(
		() => matchAcpCommandDraft(props.slashCommands, composerText) !== null,
		[composerText, props.slashCommands],
	);
	const renderSubmitControls = (isCompact: boolean) => (
		<div
			className={cn(
				"flex shrink-0 items-center gap-1",
				!isCompact && "ml-auto",
			)}
		>
			{props.dockActions}
			{props.onSteer ? (
				<ComposerSteerControl
					canSteerRun={Boolean(props.canSteerCurrentRun)}
					composerText={composerText}
					activeImageIds={inlineImageIds}
					hasMentionedPaths={props.mentionChipPaths.length > 0}
					hasSelectedSkills={props.selectedSkills.length > 0}
					hasVisualDrafts={hasVisualDrafts}
					isAcpCommand={isAcpCommand}
					steering={Boolean(props.steering)}
					onSteer={props.onSteer}
				/>
			) : null}
			<ComposerSubmitControl
				showStopWhileQueuing={bottomDock}
				canSubmitBase={canSubmitBase}
				activeImageIds={inlineImageIds}
				switching={switching}
				submitting={submitting}
				activeTabIsRunning={activeTabIsRunning}
				compact={isCompact}
				className="ml-0 self-auto"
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
	// Dragging the rail across the compact threshold must keep the quick
	// actions and the toolbar above them anchored to the panel bottom.
	const compactQuickBar = compact && (wide || seamless);
	// Workspace tabs round the input shell more and float it a little higher
	// off the panel bottom (the rail keeps its tighter spacing).
	const shellRadiusClass = seamless ? "rounded-2xl" : "rounded-xl";

	return (
		<div
			className={cn(
				// Queue sits in normal flow above the shell; fixed height applies only
				// to the input shell so the waitlist never covers the composer.
				// Keep the same horizontal inset and bottom gap in both modes so
				// the InputGroup width / distance to the panel bottom do not jump
				// when crossing the compact height threshold.
				"flex shrink-0 flex-col",
				seamless
					? "border-t-0 bg-transparent pb-4.5"
					: "border-t bg-muted/10 pb-3",
				wide ? "px-5 lg:px-10" : "px-3",
				compactQuickBar ? "gap-1" : "gap-2",
				compact ? "pt-2" : "pt-3",
				bottomDock && "gap-1 bg-transparent p-1.5",
				bottomDock && (bottomMode === "conversation" ? "border-t" : "border-0"),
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
				className={cn(
					"relative flex min-h-0 flex-col gap-1.5 overflow-hidden",
					// Compact hugs the input row; a fixed height would leave empty
					// space under the field inside the shell.
					!compact && heightPx == null && "flex-1",
				)}
				style={!compact && heightPx != null ? { height: heightPx } : undefined}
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
				<div
					className={cn(
						"relative min-h-0",
						compact ? "flex items-end" : "flex-1",
					)}
				>
					<PromptInput
						className={cn("w-full", compact ? "flex items-end" : "h-full")}
						inputGroupClassName={cn(
							"!flex min-h-0 !flex-col overflow-hidden border border-border shadow-none transition-[background-color,box-shadow,border-color] duration-(--motion-duration-fast)",
							shellRadiusClass,
							compact ? "h-auto" : "!h-full",
							// Keep the same surface while any child is disabled or a run is
							// in progress — never dim / recolor the composer for "processing".
							"bg-card has-disabled:bg-card has-disabled:opacity-100",
							bottomDock && "border-0 dark:bg-card dark:has-disabled:bg-card",
							// No focus ring / border flash while typing.
							"has-[[data-slot=input-group-control]:focus-visible]:border-input has-[[data-slot=input-group-control]:focus-visible]:ring-0",
							isFileDragOver &&
								"border-transparent bg-accent/40 ring-1 ring-ring/50",
						)}
						accept={COMPOSER_IMAGE_ACCEPT}
						multiple
						maxFiles={COMPOSER_IMAGE_MAX_FILES}
						maxFileSize={COMPOSER_IMAGE_MAX_BYTES}
						submitFileIds={inlineImageIds}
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
						<PublishHandoffImages activeImageIds={inlineImageIds} />
						<SeedHandoffImages seededRef={handoffSeededRef} />
						<ComposerImageBridge
							sessionIdentity={imageSessionIdentity}
							composerText={composerText}
							onComposerTextChange={onComposerTextChange}
							composerInputRef={props.composerInputRef}
							imageHover={imageHover}
							onHoverHold={holdReferenceHover}
							onHoverRelease={releaseReferenceHover}
							handoffSeededRef={handoffSeededRef}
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
											"relative flex w-full overflow-hidden",
											compact
												? // Single-line, vertically centered. py-2.5 matches the
													// expanded footer pb-2.5 so the send button sits on the
													// same bottom inset when crossing the compact threshold.
													"min-h-0 flex-row items-center gap-1 px-3 py-2.5"
												: "min-h-0 flex-1 flex-col px-3 pt-3",
											bottomDock && "items-end px-2 py-1.5",
										)}
										onVaultPathDragOver={onComposerDragOver}
										onVaultPathDrop={onComposerDrop}
									>
										{compact && !workspaceFooter ? addMenu : null}
										{/* The three menus stay in this Popover subtree on purpose — PopoverContent needs its context. */}
										{showMentionMenu ? (
											<ComposerMentionMenu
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
											className={
												bottomDock
													? cn(
															"mb-1 h-auto flex-none [overflow-wrap:anywhere]",
															bottomMode === "compact"
																? "max-h-[1lh]"
																: "max-h-[7lh]",
														)
													: undefined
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
													? "agent-mention-menu"
													: showSkillMenu
														? "agent-skill-menu"
														: showSlashMenu
															? "agent-slash-menu"
															: undefined
											}
											aria-activedescendant={
												showMentionMenu && props.mentionOptions.length > 0
													? `agent-mention-option-${mentionActiveIndex}`
													: showSkillMenu
														? `agent-skill-option-${skillActiveIndex}`
														: showSlashMenu
															? `agent-slash-option-${slashActiveIndex}`
															: undefined
											}
											placeholder={
												activeTabIsRunning ? "" : t("composer.placeholder")
											}
										/>
										{compact ? renderSubmitControls(true) : null}
									</ComposerDropTarget>
								</PopoverAnchor>
							</Popover>
						</PromptInputBody>
						{compact ? (
							workspaceFooter ? (
								// Workspace tabs keep the model reachable even when the
								// composer is dragged down to the compact single-line shape.
								<PromptInputFooter className="flex-nowrap items-center gap-1 overflow-hidden px-3 pb-2">
									<PromptInputTools className="min-w-0 flex-1 flex-nowrap gap-1 overflow-hidden">
										<ComposerToolbar addButton={addMenu} />
									</PromptInputTools>
									{props.footerEnd}
								</PromptInputFooter>
							) : null
						) : (
							<PromptInputFooter
								className={cn(
									"items-end gap-x-2 gap-y-1.5 px-3 pb-2.5",
									workspaceFooter ? "flex-nowrap overflow-hidden" : "flex-wrap",
								)}
							>
								<PromptInputTools
									className={cn(
										"min-w-0 flex-1 gap-1",
										workspaceFooter
											? "flex-nowrap overflow-hidden"
											: "flex-wrap",
									)}
								>
									<ComposerToolbar addButton={addMenu} />
								</PromptInputTools>
								{props.footerEnd}
								{renderSubmitControls(false)}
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
				compact={compactQuickBar}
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
