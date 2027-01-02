import {
	ChevronDown,
	MessageCircle,
	PanelBottom,
	PanelRight,
} from "lucide-react";
import type {
	KeyboardEvent as ReactKeyboardEvent,
	PointerEvent as ReactPointerEvent,
} from "react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	AgentAskUserSurface,
	isAskUserSurfaceActive,
} from "@/components/agent/agent-ask-user-surface";
import { AgentComposer } from "@/components/agent/agent-composer";
import {
	AgentConfigBar,
	ComposerContextMeter,
	useDockAddMenuSections,
} from "@/components/agent/agent-config-bar";
import { SidebarHistoryTrailing } from "@/components/agent/agent-history";
import { AgentPermissionDialog } from "@/components/agent/agent-permission-dialog";
import { AgentRelatedSessions } from "@/components/agent/agent-related-sessions";
import { AgentSessionHeader } from "@/components/agent/agent-session-header";
import {
	AgentSwitcher,
	getAgentCycleDirection,
} from "@/components/agent/agent-switcher";
import {
	BottomChatSessionBar,
	ChatAction,
	useBottomChat,
} from "@/components/agent/bottom-chat";
import { ChatTranscript } from "@/components/agent/chat-transcript";
import { useAgentPanelActions } from "@/components/agent/hooks/use-agent-panel-actions";
import { useSwarmChatBridge } from "@/components/agent/hooks/use-swarm-chat-bridge";
import {
	MessageSelectionBar,
	type MessageSelectionBarProps,
} from "@/components/agent/message-selection-bar";
import { PiProjectTrustNotice } from "@/components/agent/pi-project-trust-notice";
import { SaveToNoteDialog } from "@/components/agent/save-to-note-dialog";
import { SwarmChatTrigger } from "@/components/agent/swarm";
import type { AgentPanelProps } from "@/components/agent/types";
import { useAgentPanel } from "@/components/agent/use-agent-panel";
import { AgentWorkStatusPanel } from "@/components/agent/work-status/agent-work-status-panel";
import { useWideWorkStatusPanel } from "@/components/agent/work-status/use-work-status-visibility";
import {
	useWorkStatusCardHidden,
	workStatusPrefsStore,
} from "@/components/agent/work-status/work-status-prefs";
import { ZenWelcome } from "@/components/agent/zen/zen-welcome";
import { PaneHeader } from "@/components/shell/pane-header";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import {
	useActiveChatLines,
	useAgentSessionScope,
	useAgentSessionStore,
} from "@/hooks/use-agent-scope";
import { useMessageSelectionStore } from "@/hooks/use-app-stores";
import { useStableCallback } from "@/hooks/use-stable-callback";
import type { PromptImage } from "@/lib/agent";
import { type AgentOption, SUGGESTION_WORKFLOW } from "@/lib/agent/chat-state";
import {
	extractLeadingSlashCommand,
	formatSwarmInput,
} from "@/lib/agent/prompt-references";
import { cn } from "@/lib/core/utils";
import { preparePaperReview } from "@/lib/workspace/agent/paper-review";

const COMPOSER_MIN_HEIGHT_PX = 84;
const COMPOSER_MAX_HEIGHT_PX = 360;
const TRANSCRIPT_MIN_HEIGHT_PX = 160;

// PERF: memoized at the usage site (definition file shared) — every prop is a
// primitive, stable state, or an identity-stable handler, so the config bar
// bails out on unrelated panel re-renders (streaming phase flips, typing).
const AgentConfigBarMemo = memo(AgentConfigBar);

function toggleWorkStatusCard() {
	const prefs = workStatusPrefsStore.getState();
	if (prefs.cardHidden) prefs.showCard();
	else prefs.hideCard();
}

/** Isolated selection bar subscriber mounted only when multi-message selection is active. */
const AgentSelectionBarSlot = memo(function AgentSelectionBarSlot({
	scopeKey,
	wide,
	onCopySelected,
	onSaveSelectedToNote,
}: Omit<MessageSelectionBarProps, "allLineIds"> & { wide: boolean }) {
	const lines = useActiveChatLines();
	const allIds = useMemo(
		() =>
			lines
				.filter((l) => l.kind === "user" || l.kind === "agent")
				.map((l) => l.id),
		[lines],
	);
	return (
		<div
			className={cn(
				"shrink-0 px-3 pt-1 pb-3",
				wide && "px-5 pb-4 @min-[42rem]/chat:px-11",
			)}
		>
			<MessageSelectionBar
				scopeKey={scopeKey}
				allLineIds={allIds}
				onCopySelected={onCopySelected}
				onSaveSelectedToNote={onSaveSelectedToNote}
			/>
		</div>
	);
});

export type { AgentPanelProps } from "@/components/agent/types";

export const AgentPanel = memo(function AgentPanel({
	vaultPath,
	selectedPath = null,
	selectedPaperTitle = null,
	vaultFilePaths = [],
	vaultDirectoryPaths = [],
	vaultPaperPaths = [],
	paperMetaByRelPath = null,
	paperTreeLabelMode = "title-author",
	className,
	headerActions,
	bottomDock = false,
	onToggleDock,
	autoFocus = false,
	title = "Chat",
	onOpenAgentSettings,
	onOpenSource,
	onOpenArtifact,
	initialAgentId = null,
	onAgentChange,
	openHistoryItem = null,
	onOpenHistoryHandled,
	onOpenHistoryError,
	restoringHistory = false,
	suppressHistoryImport = false,
	wide = false,
	workspace = false,
}: AgentPanelProps) {
	const { t } = useTranslation("agent");
	const panel = useAgentPanel({
		vaultPath,
		selectedPath,
		vaultFilePaths,
		vaultDirectoryPaths,
		vaultPaperPaths,
		paperMetaByRelPath,
		paperTreeLabelMode,
		initialAgentId,
		onAgentChange,
		openHistoryItem,
		onOpenHistoryHandled,
		onOpenHistoryError,
		suppressHistoryImport,
	});
	const bodyRef = useRef<HTMLDivElement>(null);
	// By default the editor grows with the draft. A rail drag opts into a
	// manual height until the user resets it via double-click or Home.
	const [composerHeightPx, setComposerHeightPx] = useState<number>();
	const composerShell = useCallback(
		() =>
			bodyRef.current?.querySelector<HTMLElement>("[data-composer-drop-shell]"),
		[],
	);
	const measuredComposerHeight = () =>
		composerShell()?.offsetHeight ?? COMPOSER_MIN_HEIGHT_PX;
	const clampComposerHeight = useCallback(
		(height: number) => {
			const shell = composerShell();
			// Reserve one line of input plus the actual footer and attachments.
			const editor = shell?.querySelector<HTMLElement>(
				'[data-slot="input-group-control"][contenteditable]',
			);
			const minimum =
				shell && editor
					? shell.offsetHeight -
						editor.offsetHeight +
						(Number.parseFloat(getComputedStyle(editor).minHeight) || 28)
					: COMPOSER_MIN_HEIGHT_PX;
			const body = bodyRef.current;
			const transcript = body?.querySelector<HTMLElement>(
				'[data-slot="message-scroller-viewport"],[data-agent-start]',
			);
			const available =
				body && shell && transcript
					? shell.offsetHeight +
						transcript.offsetHeight -
						TRANSCRIPT_MIN_HEIGHT_PX
					: COMPOSER_MAX_HEIGHT_PX;
			return Math.max(
				minimum,
				Math.min(height, available, COMPOSER_MAX_HEIGHT_PX),
			);
		},
		[composerShell],
	);

	const manualHeight = composerHeightPx !== undefined && !wide && !bottomDock;
	useEffect(() => {
		const body = bodyRef.current;
		if (!body || !manualHeight) return;
		const observer = new ResizeObserver(() => {
			setComposerHeightPx((current) =>
				current === undefined ? current : clampComposerHeight(current),
			);
		});
		observer.observe(body);
		const shell = composerShell();
		// The footer and the attachment row can change without resizing the panel.
		const editor = shell?.querySelector<HTMLElement>(
			'[data-slot="input-group-control"][contenteditable]',
		);
		if (editor) observer.observe(editor);
		return () => observer.disconnect();
	}, [clampComposerHeight, composerShell, manualHeight]);

	// Capture belongs to the button and ends on pointerup, cancellation or unmount.
	const composerResizeOrigin = useRef(0);
	function onComposerResizePointerDown(
		event: ReactPointerEvent<HTMLButtonElement>,
	) {
		if (event.button !== 0 || !event.isPrimary) return;
		event.preventDefault();
		event.currentTarget.setPointerCapture(event.pointerId);
		composerResizeOrigin.current = measuredComposerHeight() + event.clientY;
	}
	function onComposerResizePointerMove(
		event: ReactPointerEvent<HTMLButtonElement>,
	) {
		if (
			!event.isPrimary ||
			!(event.buttons & 1) ||
			!event.currentTarget.hasPointerCapture(event.pointerId)
		)
			return;
		setComposerHeightPx(
			clampComposerHeight(composerResizeOrigin.current - event.clientY),
		);
	}
	function onComposerResizeKeyDown(
		event: ReactKeyboardEvent<HTMLButtonElement>,
	) {
		const step = event.shiftKey ? 32 : 16;
		const delta: Record<string, number> = {
			ArrowUp: step,
			ArrowDown: -step,
			PageUp: 64,
			PageDown: -64,
		};
		if (event.key === "Home" || event.key === "Enter" || event.key === " ") {
			setComposerHeightPx(undefined);
		} else if (event.key === "End") {
			setComposerHeightPx(clampComposerHeight(COMPOSER_MAX_HEIGHT_PX));
		} else if (delta[event.key]) {
			setComposerHeightPx(
				clampComposerHeight(measuredComposerHeight() + delta[event.key]),
			);
		} else return;
		event.preventDefault();
	}

	const {
		selectedPaperMeta,
		activeTabId,
		hydratingSessionId,
		selected,
		activeTabIsRunning,
		activePhase,
		submitting,
		switching,
		editingLineId,
		editingText,
		editTextareaRef,
		editCompositionProps,
		isEditBlockedByIme,
		setEditingText,
		cancelEditingMessage,
		resendEditedMessage,
		startEditingMessage,
		openSelectedAgentLogin,
		selectedLogin,
		submitComposer,
		messageQueue,
		handleQueueAction,
		historyOpen,
		setHistoryOpen,
		newConversation,
		openHistorySession,
		removeHistorySession,
		refreshHistory,
		historyStatus,
		options,
		selectedAgentId,
		selectedAgentHasRunningSessions,
		selectAgent,
		agentListenersReady,
		draftKey,
		composerText,
		setComposerCaret,
		onComposerTextChangeFromUser,
		composerInputRef,
		setComposerMenuDismissed,
		setMentionActiveIndex,
		setSkillActiveIndex,
		handleComposerMenuKeyDown,
		handleComposerDragOver,
		handleComposerDrop,
		currentFilePath,
		registryReady,
		starter,
		mentionChipPaths,
		visualDrafts,
		removeVisualDraft,
		updateVisualDraftComment,
		directoryPathSet,
		paperPathSet,
		labelForPath,
		selectedSkills,
		plazaMentionEntries,
		recentMentionPaths,
		skills,
		slashCommands,
		showMentionMenu,
		mentionBrowseRoot,
		mentionOptions,
		mentionActiveIndex,
		mentionCandidates,
		leaveMentionFolder,
		enterMentionFolder,
		attachMention,
		showSkillMenu,
		skillOptions,
		skillActiveIndex,
		attachSkill,
		removeSkill,
		showSlashMenu,
		slashOptions,
		slashActiveIndex,
		setSlashActiveIndex,
		attachSlashCommand,
		insertPromptText,
		modelSelectorOpen,
		setModelSelectorOpen,
		models,
		groupedModels,
		modelId,
		selectedModelName,
		favoriteIds,
		warming,
		pickModel,
		toggleFavorite,
		effortOptions,
		reasoningEffort,
		pickReasoningEffort,
		activeUsage,
		fastAvailable,
		fastEnabled,
		setFastEnabled,
		cancelCurrentRun,
		canSteerCurrentRun,
		steering,
		steerComposer,
		steerQueued,
		permissionRequest,
		setPermissionRequest,
		elicitationRequest,
		setElicitationRequest,
		askUserRequest,
		setAskUserRequest,
		toolAskUserRequest,
		setToolAskUserRequest,
		answerToolAskUser,
		recordAskUserAnswers,
		switchingRef,
		submittingRef,
	} = panel;

	const actions = useAgentPanelActions({
		vaultPath,
		selectedPath,
		selectedPaperTitle,
		workspace,
		activeTabId,
		selected,
		selectedAgentId,
		modelId,
		options,
		selectAgent,
		onComposerTextChange: onComposerTextChangeFromUser,
		removeHistorySession,
		newConversation,
		onOpenSource,
	});

	const selectionModeActive = useMessageSelectionStore(
		(s) => s.scopeKey === actions.selectionScopeKey,
	);

	// Questionnaire and free-text composer are mutually exclusive.
	const askUserActive = isAskUserSurfaceActive({
		elicitationRequest,
		askUserRequest,
		toolAskUserRequest,
	});

	// PERF: latest-ref wrappers keep memoized children (ChatTranscript,
	// AgentConfigBar) props identity-stable — the sub-hooks return plain
	// functions whose identity changes every render. Wrappers always call
	// the freshest handler, so stability never means stale closures.
	const latestTranscriptHandlersRef = useRef({
		cancelEditingMessage,
		resendEditedMessage,
		startEditingMessage,
	});
	latestTranscriptHandlersRef.current = {
		cancelEditingMessage,
		resendEditedMessage,
		startEditingMessage,
	};
	const handleCancelEditing = useCallback(
		() => latestTranscriptHandlersRef.current.cancelEditingMessage(),
		[],
	);
	const handleResendEdited = useCallback((lineId: string) => {
		void latestTranscriptHandlersRef.current.resendEditedMessage(lineId);
	}, []);
	const handleStartEditing = useCallback(
		(lineId: string, text: string) =>
			latestTranscriptHandlersRef.current.startEditingMessage(lineId, text),
		[],
	);
	// editCompositionProps is a fresh object literal per render while its
	// callbacks are useCallback-stable — rewrap so memo shallow-equality holds.
	const { onCompositionStart, onCompositionEnd, onKeyUp } =
		editCompositionProps;
	const stableEditCompositionProps = useMemo(
		() => ({ onCompositionStart, onCompositionEnd, onKeyUp }),
		[onCompositionStart, onCompositionEnd, onKeyUp],
	);

	const latestPickModelRef = useRef(pickModel);
	latestPickModelRef.current = pickModel;
	const handlePickModel = useCallback(
		(id: string) => latestPickModelRef.current(id),
		[],
	);
	const toggleFastEnabled = useCallback(
		() => setFastEnabled((current) => !current),
		[setFastEnabled],
	);

	// Workspace home for a conversation that has not started. `options` is
	// rebuilt by every registry / catalog refresh, so the home element is
	// memoized on content-keyed props: a refresh with the same rows must not
	// re-render it (and its heatmap) or the memoized transcript.
	const optionsKey = JSON.stringify(
		options.map((option) => [
			option.key,
			option.id,
			option.templateId,
			option.name,
			option.isDefault,
		]),
	);
	// biome-ignore lint/correctness/useExhaustiveDependencies: options is keyed by its serialized rows on purpose
	const welcomeOptions = useMemo(() => options, [optionsKey]);
	const agentSwitchDisabled = activeTabIsRunning || switching || submitting;
	const latestSelectAgentRef = useRef(selectAgent);
	latestSelectAgentRef.current = selectAgent;
	const handleSelectAgent = useCallback(
		(option: AgentOption) => void latestSelectAgentRef.current(option),
		[],
	);
	const selectedOption = welcomeOptions.find(
		(opt) => opt.key === selected?.key,
	);
	const hasContext = Boolean(currentFilePath || mentionChipPaths.length);
	const handleCycleAgent = useStableCallback((direction: 1 | -1 = 1) => {
		actions.handleCycleAgent(direction);
	});
	const welcome = useMemo(
		() => (
			<ZenWelcome
				workspace={workspace}
				vaultPath={vaultPath}
				options={welcomeOptions}
				selectedAgentId={selectedAgentId}
				selected={selectedOption}
				ready={registryReady}
				hasContext={hasContext}
				agentDisabled={agentSwitchDisabled}
				onSelectAgent={handleSelectAgent}
				onCycleAgent={handleCycleAgent}
				onOpenAgentSettings={onOpenAgentSettings}
			/>
		),
		[
			workspace,
			vaultPath,
			welcomeOptions,
			selectedAgentId,
			selectedOption,
			registryReady,
			hasContext,
			agentSwitchDisabled,
			handleSelectAgent,
			handleCycleAgent,
			onOpenAgentSettings,
		],
	);

	// Durable provider id keys the telemetry index the work-status rail reads.
	const providerSessionId = useAgentSessionStore(
		useCallback(
			(state) =>
				state.sessions.find((item) => item.id === activeTabId)
					?.providerSessionId ?? null,
			[activeTabId],
		),
	);
	const { store: reviewSession } = useAgentSessionScope();
	const swarmBridge = useSwarmChatBridge({
		vaultPath,
		activeTabId,
		providerSessionId,
		selectedAgentId,
		selectedAgentName: selected?.name ?? t("defaultName"),
		modelId,
	});
	const swarmTranscriptFooter = useMemo(
		() =>
			swarmBridge.boundSwarm ? (
				<SwarmChatTrigger
					swarm={swarmBridge.boundSwarm}
					isOpen={swarmBridge.isSwarmPaneOpen}
					onToggle={swarmBridge.toggleSwarmPane}
				/>
			) : undefined,
		[
			swarmBridge.boundSwarm,
			swarmBridge.isSwarmPaneOpen,
			swarmBridge.toggleSwarmPane,
		],
	);
	const workStatusEnabled = Boolean(wide || workspace);
	const { sectionRef: workStatusSectionRef, visible: workStatusVisible } =
		useWideWorkStatusPanel(workStatusEnabled, Boolean(workspace));
	const workStatusCardHidden = useWorkStatusCardHidden();
	const showWorkStatusRestore = workStatusVisible && workStatusCardHidden;
	const workStatusPanel =
		workStatusVisible && activeTabId !== "draft" && !workStatusCardHidden ? (
			<AgentWorkStatusPanel
				agentId={selectedAgentId}
				sessionId={activeTabId === "draft" ? null : activeTabId}
				providerSessionId={providerSessionId}
				modelName={selectedModelName}
				vaultPath={vaultPath}
				liveUsage={activeUsage ?? null}
				running={activeTabIsRunning}
				onOpenChildSession={actions.handleOpenChildSession}
				className={workspace ? "w-full min-w-0 pt-11" : undefined}
			/>
		) : null;

	// Passed to the memoized composer, so the element itself must be stable.
	const composerConfig = useMemo(
		() => (
			<AgentConfigBarMemo
				modelSelectorOpen={modelSelectorOpen}
				onModelSelectorOpenChange={setModelSelectorOpen}
				models={models}
				groupedModels={groupedModels}
				modelId={modelId}
				selectedModelName={selectedModelName}
				favoriteIds={favoriteIds}
				warming={warming}
				onPickModel={handlePickModel}
				onToggleFavorite={toggleFavorite}
				effortOptions={effortOptions}
				reasoningEffort={reasoningEffort}
				onReasoningEffortChange={pickReasoningEffort}
				fastAvailable={fastAvailable}
				fastEnabled={fastEnabled}
				onFastEnabledToggle={toggleFastEnabled}
				usage={activeUsage ?? null}
			/>
		),
		[
			activeUsage,
			effortOptions,
			fastAvailable,
			fastEnabled,
			favoriteIds,
			groupedModels,
			handlePickModel,
			modelId,
			modelSelectorOpen,
			models,
			pickReasoningEffort,
			reasoningEffort,
			selectedModelName,
			setModelSelectorOpen,
			toggleFastEnabled,
			toggleFavorite,
			warming,
		],
	);

	const sessionHeader =
		activeTabId === "draft" ? null : (
			<AgentSessionHeader
				key={activeTabId}
				sessionId={activeTabId}
				compact={!workspace}
				menuSide={bottomDock ? "left" : "bottom"}
				agentId={selectedAgentId}
				agentName={selected?.name ?? t("defaultName")}
				agentTemplate={selected?.template ?? null}
				onRename={actions.handleRenameSession}
				onFork={actions.handleForkSession}
				onCopyMarkdown={actions.handleCopySessionMarkdown}
				onSaveToNote={actions.handleSaveSessionToNote}
				onEnterSelectMode={actions.handleEnterSelectMode}
				onArchive={actions.handleArchiveSession}
				onUnarchive={actions.handleUnarchiveSession}
				onDelete={actions.handleDeleteActiveSession}
				onOpenChildSession={actions.handleOpenChildSession}
				onReturnToParent={actions.handleReturnToParent}
				workStatusHidden={workStatusCardHidden}
				onToggleWorkStatus={
					workStatusVisible ? toggleWorkStatusCard : undefined
				}
			/>
		);
	const bottom = useBottomChat(
		bottomDock,
		bodyRef,
		activeTabIsRunning,
		activeTabId,
	);
	const expanded =
		bottomDock &&
		(bottom.mode === "conversation" || askUserActive || selectionModeActive);
	const floating = bottomDock && !expanded;
	const bottomMode = bottomDock
		? expanded
			? "conversation"
			: bottom.mode
		: undefined;
	const positionButton = onToggleDock ? (
		<ChatAction
			label={t(bottomDock ? "dock.toSide" : "dock.toBottom")}
			onClick={onToggleDock}
		>
			{bottomDock ? (
				<PanelRight className="size-4" />
			) : (
				<PanelBottom className="size-4" />
			)}
		</ChatAction>
	) : null;
	const dockMenuSections = useDockAddMenuSections({
		models,
		groupedModels,
		modelId,
		selectedModelName,
		favoriteIds,
		warming,
		onPickModel: handlePickModel,
		onToggleFavorite: toggleFavorite,
		effortOptions,
		reasoningEffort,
		onReasoningEffortChange: pickReasoningEffort,
		fastAvailable,
		fastEnabled,
		onFastEnabledToggle: toggleFastEnabled,
		onToggleDock: floating ? onToggleDock : undefined,
	});
	const dockRightControls = useMemo(
		() =>
			bottomDock && activeUsage && activeUsage.size > 0 ? (
				<ComposerContextMeter usage={activeUsage} />
			) : null,
		[activeUsage, bottomDock],
	);

	const handleComposerTextChange = useCallback(
		(text: string) => {
			onComposerTextChangeFromUser(text);
			setComposerMenuDismissed(false);
			setMentionActiveIndex(0);
			setSkillActiveIndex(0);
			setSlashActiveIndex(0);
		},
		[
			onComposerTextChangeFromUser,
			setComposerMenuDismissed,
			setMentionActiveIndex,
			setSkillActiveIndex,
			setSlashActiveIndex,
		],
	);
	const handleDismissComposerMenu = useCallback(
		() => setComposerMenuDismissed(true),
		[setComposerMenuDismissed],
	);
	const handleComposerSubmit = useStableCallback(
		async (text: string, images?: PromptImage[]) => {
			const fork = extractLeadingSlashCommand(text, "fork");
			if (fork.matched) {
				await actions.handleForkSession();
				onComposerTextChangeFromUser(fork.restRaw);
				return;
			}
			const review = extractLeadingSlashCommand(text, "paper-review");
			if (review.matched) {
				void preparePaperReview({
					focus: formatSwarmInput(review.restRaw, t),
					agentId: selectedAgentId,
					modelId,
					session: reviewSession,
					onOpen: () => onComposerTextChangeFromUser(""),
				});
				return;
			}
			const swarm = extractLeadingSlashCommand(text, "swarm");
			if (swarm.matched) {
				const goal = formatSwarmInput(swarm.restRaw, t);
				const handled = await swarmBridge.handleSwarmSlashCommand(goal, {
					rawMarkup: text,
				});
				if (handled) {
					onComposerTextChangeFromUser("");
				} else if (!goal) {
					onComposerTextChangeFromUser("/swarm ");
					setComposerMenuDismissed(true);
					composerInputRef.current?.focusAtEnd();
				}
				return;
			}
			const swarmFollowUp = swarmBridge.canHandleFollowUp
				? formatSwarmInput(text, t)
				: "";
			if (
				swarmBridge.canHandleFollowUp &&
				swarmFollowUp.length > 0 &&
				(!images || images.length === 0)
			) {
				const ok = await swarmBridge.handleSwarmFollowUp(swarmFollowUp, {
					rawMarkup: text,
				});
				if (ok) {
					onComposerTextChangeFromUser("");
				}
				return;
			}
			if (switchingRef.current || submittingRef.current) {
				// Keep PromptInput attachments when the submit is rejected.
				throw new Error("composer busy");
			}
			const ok = await submitComposer(
				text,
				starter ? SUGGESTION_WORKFLOW[starter] : undefined,
				images,
			);
			if (!ok) {
				// Preserve pasted/picked images when send early-returns (e.g. no agent).
				throw new Error("composer submit rejected");
			}
			if (floating) bottom.collapse();
		},
	);
	const handlePanelKeyDown = useStableCallback(
		(event: ReactKeyboardEvent<HTMLElement>) => {
			if (
				event.defaultPrevented ||
				agentSwitchDisabled ||
				options.length <= 1
			) {
				return;
			}
			const direction = getAgentCycleDirection(event);
			if (direction === null) return;
			event.preventDefault();
			handleCycleAgent(direction);
		},
	);
	const handleComposerKeyDown = useStableCallback(
		(event: ReactKeyboardEvent<HTMLElement>) => {
			handleComposerMenuKeyDown(event);
		},
	);
	const handleCancelRun = useStableCallback(() => void cancelCurrentRun());
	const handleSteer = useStableCallback(() => void steerComposer(composerText));
	const handleSteerQueued = useStableCallback(
		(id: string) => void steerQueued(id),
	);

	if (bottomDock && bottomMode === "minimized") {
		return (
			<section
				ref={workStatusSectionRef}
				data-agent-panel
				data-bottom-chat="minimized"
				aria-label={title}
				className="flex items-center justify-center"
			>
				<Tooltip>
					<TooltipTrigger asChild>
						<button
							type="button"
							aria-label={t("dock.expand")}
							onClick={bottom.activate}
							className="apple-press group flex size-9 items-center justify-center rounded-full bg-card p-[3px] text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45"
						>
							<span className="flex size-full items-center justify-center rounded-full bg-transparent transition-colors duration-(--motion-duration-fast) ease-(--motion-ease-out) group-hover:bg-muted/85 group-hover:text-foreground dark:group-hover:bg-muted">
								<MessageCircle className="size-4" aria-hidden />
							</span>
						</button>
					</TooltipTrigger>
					<TooltipContent side="left">{t("dock.expand")}</TooltipContent>
				</Tooltip>
			</section>
		);
	}
	return (
		<section
			ref={workStatusSectionRef}
			data-agent-panel
			data-bottom-chat={bottomMode}
			onKeyDown={handlePanelKeyDown}
			onPointerEnter={floating ? bottom.onDockPointerEnter : undefined}
			onPointerLeave={floating ? bottom.onDockPointerLeave : undefined}
			className={cn(
				"relative flex min-h-0 min-w-0 select-none flex-col bg-background",
				bottomDock ? "h-auto" : "h-full",
				workspace && "agent-workspace-panel",
				className,
				bottomDock && "bg-card",
				expanded && "max-h-[min(620px,78dvh)]",
			)}
			aria-label={title}
		>
			<div
				className={cn(
					"min-h-0 min-w-0",
					bottomDock ? "flex flex-col" : "flex-1",
					workspace ? "agent-workspace-layout" : "flex justify-center gap-2",
				)}
			>
				<div
					className={cn(
						"@container/chat relative flex min-h-0 w-full min-w-0 flex-col",
						!bottomDock && "h-full",
						workspace && "agent-workspace-chat",
					)}
				>
					{bottom.showHoverBar && (
						<BottomChatSessionBar
							activeTabId={activeTabId}
							agentId={selectedAgentId}
							menuOpen={bottom.sessionMenuOpen}
							onMenuOpenChange={bottom.onSessionMenuOpenChange}
							onNewConversation={newConversation}
							onOpenSession={openHistorySession}
							onMinimize={bottom.minimize}
						/>
					)}
					{workspace ? (
						sessionHeader
					) : (
						<PaneHeader
							className={floating ? "hidden" : undefined}
							trailing={
								<div className="flex items-center gap-0.5">
									{showWorkStatusRestore && (
										<ChatAction
											label={t("workStatus.show")}
											onClick={toggleWorkStatusCard}
										>
											<PanelRight className="size-3.5" />
										</ChatAction>
									)}
									{sessionHeader}
									<SidebarHistoryTrailing
										historyOpen={historyOpen}
										separateHistory={suppressHistoryImport}
										agentId={selectedAgentId}
										agentName={selected?.name ?? "Agent"}
										vaultPath={vaultPath}
										onHistoryOpenChange={setHistoryOpen}
										activeTabId={activeTabId}
										submitting={submitting}
										headerActions={headerActions}
										onNewConversation={newConversation}
										onOpenSession={openHistorySession}
										onDeleteSession={removeHistorySession}
										onRefreshHistory={refreshHistory}
										historyStatus={historyStatus}
									/>
									{positionButton}
									{expanded && !askUserActive && !selectionModeActive && (
										<ChatAction
											label={t("dock.collapse")}
											onClick={bottom.minimize}
										>
											<ChevronDown className="size-4" />
										</ChatAction>
									)}
								</div>
							}
						>
							<AgentSwitcher
								options={welcomeOptions}
								selected={selected}
								selectedAgentId={selectedAgentId}
								disabled={agentSwitchDisabled}
								onSelect={handleSelectAgent}
								onCycleAgent={handleCycleAgent}
								onOpenAgentSettings={onOpenAgentSettings}
								side={bottomDock ? "right" : "bottom"}
							/>
						</PaneHeader>
					)}

					<div
						ref={bodyRef}
						className={cn(
							"flex min-h-0 flex-col",
							!bottomDock && "flex-1",
							workspace && "agent-workspace-body",
						)}
					>
						<div className={floating ? "hidden" : "contents"}>
							<ChatTranscript
								collapsed={floating}
								wide={wide}
								activeTabId={activeTabId}
								hydratingSessionId={hydratingSessionId}
								restoring={restoringHistory}
								activeTabIsRunning={activeTabIsRunning}
								phase={activePhase}
								welcome={welcome}
								submitting={submitting}
								switching={switching}
								editingLineId={editingLineId}
								editingText={editingText}
								editTextareaRef={editTextareaRef}
								editCompositionProps={stableEditCompositionProps}
								isEditBlockedByIme={isEditBlockedByIme}
								onEditingTextChange={setEditingText}
								onCancelEditing={handleCancelEditing}
								onResendEdited={handleResendEdited}
								onStartEditing={handleStartEditing}
								onAgentLogin={
									selectedLogin ? openSelectedAgentLogin : undefined
								}
								onOpenSource={onOpenSource}
								onOpenArtifact={onOpenArtifact}
								onForkFromMessage={actions.handleForkFromMessage}
								onSaveMessageToNote={actions.handleSaveMessageToNote}
								onEnterSelectMode={actions.handleEnterSelectMode}
								onOpenChildSession={actions.handleOpenChildSession}
								selectionScopeKey={actions.selectionScopeKey}
								labelForPath={labelForPath}
								skills={skills}
								slashCommands={slashCommands}
								transcriptFooter={swarmTranscriptFooter}
							/>

							<AgentRelatedSessions
								paperId={selectedPaperMeta?.id ?? null}
								vaultPath={vaultPath}
								activeTabId={activeTabId}
								selectedAgentId={selectedAgentId}
								options={welcomeOptions}
								submitting={submitting}
								switching={switching}
								agentReady={agentListenersReady}
								onSelectAgent={selectAgent}
								onOpenSession={openHistorySession}
							/>
						</div>
						{/* Questionnaire replaces the composer until submit/cancel. */}
						<AgentAskUserSurface
							elicitationRequest={elicitationRequest}
							onElicitationResolved={() => setElicitationRequest(null)}
							askUserRequest={askUserRequest}
							onAskUserResolved={() => setAskUserRequest(null)}
							toolAskUserRequest={toolAskUserRequest}
							onToolAskUserResolved={() => setToolAskUserRequest(null)}
							onAnswerToolAskUser={answerToolAskUser}
							onRecordAskUserAnswers={recordAskUserAnswers}
							disabled={switching}
						/>

						{selectionModeActive ? (
							<AgentSelectionBarSlot
								scopeKey={actions.selectionScopeKey}
								wide={wide}
								onCopySelected={actions.handleCopySelectedMarkdown}
								onSaveSelectedToNote={actions.handleSaveSelectedToNote}
							/>
						) : !askUserActive ? (
							<>
								<PiProjectTrustNotice
									vaultPath={vaultPath}
									agentId={selected?.id}
									template={selected?.template}
									disabled={selectedAgentHasRunningSessions}
								/>
								{wide || bottomDock ? null : (
									<button
										type="button"
										aria-label={t("composer.resizeHandle")}
										title={t("composer.resizeHandle")}
										className="group relative h-2 shrink-0 cursor-row-resize touch-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
										onDoubleClick={() => setComposerHeightPx(undefined)}
										onPointerDown={onComposerResizePointerDown}
										onPointerMove={onComposerResizePointerMove}
										onKeyDown={onComposerResizeKeyDown}
									>
										<div className="-translate-x-1/2 -translate-y-1/2 absolute top-1/2 left-1/2 h-px w-12 rounded-full bg-border transition-colors group-hover:bg-foreground/35 group-active:bg-foreground/45" />
									</button>
								)}

								<AgentComposer
									wide={wide}
									seamless={workspace}
									config={composerConfig}
									autoFocus={autoFocus}
									heightPx={composerHeightPx}
									bottomMode={bottomMode}
									onEdit={
										bottomMode === "compact" ? bottom.activate : undefined
									}
									dockRightControls={dockRightControls}
									dockMenuSections={dockMenuSections}
									activeTabIsRunning={activeTabIsRunning}
									switching={switching}
									submitting={submitting}
									draftKey={draftKey}
									composerText={composerText}
									onComposerCaretChange={setComposerCaret}
									onComposerTextChange={handleComposerTextChange}
									onSubmit={handleComposerSubmit}
									onComposerKeyDown={handleComposerKeyDown}
									onComposerDragOver={handleComposerDragOver}
									onComposerDrop={handleComposerDrop}
									onDismissComposerMenu={handleDismissComposerMenu}
									messageQueue={messageQueue}
									onQueueAction={handleQueueAction}
									currentFilePath={currentFilePath}
									mentionChipPaths={mentionChipPaths}
									visualDrafts={visualDrafts}
									onRemoveVisualDraft={removeVisualDraft}
									onUpdateVisualDraftComment={updateVisualDraftComment}
									directoryPathSet={directoryPathSet}
									paperPathSet={paperPathSet}
									labelForPath={labelForPath}
									selectedSkills={selectedSkills}
									onRemoveSkill={removeSkill}
									skills={skills}
									plazaMentionEntries={plazaMentionEntries}
									recentMentionPaths={recentMentionPaths}
									slashCommands={slashCommands}
									showMentionMenu={showMentionMenu}
									mentionBrowseRoot={mentionBrowseRoot}
									mentionOptions={mentionOptions}
									mentionActiveIndex={mentionActiveIndex}
									mentionCandidates={mentionCandidates}
									onLeaveMentionFolder={leaveMentionFolder}
									onEnterMentionFolder={enterMentionFolder}
									onAttachMention={attachMention}
									onMentionActiveIndexChange={setMentionActiveIndex}
									showSkillMenu={showSkillMenu}
									skillOptions={skillOptions}
									skillActiveIndex={skillActiveIndex}
									onAttachSkill={attachSkill}
									onSkillActiveIndexChange={setSkillActiveIndex}
									showSlashMenu={showSlashMenu}
									slashOptions={slashOptions}
									slashActiveIndex={slashActiveIndex}
									onAttachSlashCommand={attachSlashCommand}
									onSlashActiveIndexChange={setSlashActiveIndex}
									onInsertPromptText={insertPromptText}
									composerInputRef={composerInputRef}
									onCancelRun={handleCancelRun}
									canSteerCurrentRun={canSteerCurrentRun}
									steering={steering}
									onSteer={handleSteer}
									onSteerQueued={handleSteerQueued}
								/>
							</>
						) : null}
					</div>
				</div>
				{workspace && workStatusPanel ? (
					<div className="agent-workspace-status flex min-w-0 justify-end">
						{workStatusPanel}
					</div>
				) : (
					workStatusPanel
				)}
			</div>

			<AgentPermissionDialog
				permissionRequest={permissionRequest ?? swarmBridge.permissionRequest}
				onDismiss={() => {
					if (permissionRequest) {
						setPermissionRequest(null);
					} else {
						swarmBridge.dismissPermissionRequest();
					}
				}}
			/>

			{actions.saveNoteDraft ? (
				<SaveToNoteDialog
					open={Boolean(actions.saveNoteDraft)}
					onOpenChange={(open) => {
						if (!open) actions.setSaveNoteDraft(null);
					}}
					defaultTitle={actions.saveNoteDraft.defaultTitle}
					content={actions.saveNoteDraft.content}
					showReasoningOption={actions.saveNoteDraft.showReasoningOption}
					vaultPath={vaultPath}
					onOpenSavedNote={actions.handleOpenSavedNote}
				/>
			) : null}
		</section>
	);
});
