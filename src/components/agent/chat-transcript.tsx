import {
	Activity,
	Bookmark,
	Check,
	CheckSquare,
	CircleAlert,
	Copy,
	FilePlus2,
	GitFork,
	Pencil,
	Terminal,
} from "lucide-react";
import type { RefObject } from "react";
import {
	memo,
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";

import { ArtifactCard } from "@/components/agent/artifact-card";
import {
	ChatAttachedImages,
	ChatVisualAnnotations,
	formatUserLineForCopy,
} from "@/components/agent/chat-visual-annotations";
import {
	type ComposerInlineImage,
	ComposerInlineInput,
} from "@/components/agent/composer/composer-inline-input";
import { ContextSourceLinks } from "@/components/agent/context-source-links";
import {
	Conversation,
	ConversationContent,
	ConversationEmptyState,
	ConversationScrollButton,
} from "@/components/agent/conversation";
import { Plan } from "@/components/agent/elements/plan";
import { Tool } from "@/components/agent/elements/tool";
import type { AgentMessageEdit } from "@/components/agent/hooks/use-agent-message-edit";
import {
	transcriptLineKey,
	useTranscriptVirtualizer,
} from "@/components/agent/hooks/use-transcript-virtualizer";
import { InlineChipText } from "@/components/agent/inline-chip-text";
import {
	Message,
	MessageAction,
	MessageActions,
	MessageContent,
	MessageResponse,
} from "@/components/agent/message";
import { TerminalTool } from "@/components/agent/rendering/terminal-tool";
import { UserMessageResponse } from "@/components/agent/rendering/user-message-response";
import {
	AnnotationMarkerText,
	LooseSelectionChips,
} from "@/components/agent/sent-annotation-chip";
import { SubagentToolCard } from "@/components/agent/subagent-card";
import { TurnChangesCard } from "@/components/agent/turn-changes-card";
import { ConversationToc } from "@/components/agent/zen/conversation-toc";
import {
	selectionSurfaceProps,
	useSelectionSource,
	useSelectionTranscript,
} from "@/components/selection/selection-surface";
import { Shimmer } from "@/components/shared/shimmer";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Marker, MarkerContent, MarkerIcon } from "@/components/ui/marker";
import {
	MessageScrollerContent,
	MessageScrollerItem,
	useMessageScroller,
} from "@/components/ui/message-scroller";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import {
	Trace,
	TraceCollapsible,
	TraceCollapsibleContent,
	TraceCollapsibleTrigger,
	TraceDescription,
	TraceIcon,
	TraceLine,
	TraceTitle,
} from "@/components/ui/trace";
import type { PresentedFile } from "@/generated/bindings";
import {
	useActiveChatLines,
	useAgentSessionStore,
	useAgentSessionStoreApi,
} from "@/hooks/use-agent-scope";
import {
	useMessageSelectionStore,
	useVaultStore,
} from "@/hooks/use-app-stores";
import {
	annotationSnapshotsForMarkers,
	formatAnnotationSnapshotsForCopy,
} from "@/lib/agent/annotation-snapshot";
import {
	type AgentPhaseState,
	type AgentSkill,
	isAgentAuthFailure,
} from "@/lib/agent/api";
import {
	type AgentPart,
	type AskUserQuestion,
	agentTextFromParts,
	type ChatLine,
	isPendingAskUserToolStatus,
	parseAskUserQuestions,
	streamingLabel,
	type ToolAskUserRecord,
} from "@/lib/agent/chat-state";
import {
	displaySkillName,
	extractImageIds,
	extractSelectionTokens,
	extractVisualIds,
	hasTranscriptChips,
	inlineMarkupToPlain,
	mentionChipLabel,
	stripInlineTokens,
} from "@/lib/agent/composer-inline-tokens";
import { toPathSet } from "@/lib/agent/context-path-icon";
import { messageSelectionStore } from "@/lib/agent/message-selection-store";
import { stripPromptEnvelopeForDisplay } from "@/lib/agent/prompt-display";
import { selectionNavigationStore } from "@/lib/agent/selection-navigation-state";
import { selectionsPromptBlock } from "@/lib/agent/selection-prompt";
import { formatDurationMs, formatTps } from "@/lib/agent/session-meta-store";
import {
	type AcpCommand,
	findCommandDescription,
} from "@/lib/agent/slash-commands";
import {
	type TerminalToolData,
	terminalToolData,
	toolFailed,
} from "@/lib/agent/terminal-tool";
import type { VisualDraft } from "@/lib/agent/visual-context-store";
import { cn } from "@/lib/core/utils";
import { copyTextToClipboard } from "@/lib/platform/clipboard";
import { openMentionTarget } from "@/lib/workspace/actions/mention-open";

/** Standalone inline-chip editor for editing a sent user bubble without losing chip positions. */
function InlineTranscriptEditBox({
	value,
	onValueChange,
	visualDrafts,
	attachedImages,
	labelForPath,
	skillLabel,
	skillDescription,
	commandDescription,
	onCancel,
	onResend,
	isEditBlockedByIme,
}: {
	value: string;
	onValueChange: (text: string) => void;
	visualDrafts: readonly VisualDraft[];
	attachedImages: readonly ComposerInlineImage[];
	labelForPath?: (path: string) => string;
	skillLabel: (skillId: string) => string;
	skillDescription: (skillId: string) => string | undefined;
	commandDescription: (name: string) => string | undefined;
	onCancel: () => void;
	onResend: () => void;
	isEditBlockedByIme: (event: React.KeyboardEvent) => boolean;
}) {
	const vaultDirPaths = useVaultStore((state) => state.vaultDirPaths);
	const vaultPaperPaths = useVaultStore((state) => state.vaultPaperPaths);
	const directoryPaths = useMemo(
		() => toPathSet(vaultDirPaths),
		[vaultDirPaths],
	);
	const paperPaths = useMemo(
		() => toPathSet(vaultPaperPaths),
		[vaultPaperPaths],
	);
	return (
		<ComposerInlineInput
			standalone
			autoFocus
			value={value}
			onValueChange={onValueChange}
			labelForPath={labelForPath ?? mentionChipLabel}
			skillLabel={skillLabel}
			skillDescription={skillDescription}
			commandDescription={commandDescription}
			onOpenMention={openMentionTarget}
			directoryPaths={directoryPaths}
			paperPaths={paperPaths}
			visualDrafts={visualDrafts}
			attachedImages={attachedImages}
			className="max-h-60 min-h-16 w-full text-sm leading-6"
			onKeyDown={(event) => {
				if (event.key === "Escape") {
					event.preventDefault();
					onCancel();
				} else if (
					event.key === "Enter" &&
					!event.shiftKey &&
					!isEditBlockedByIme(event)
				) {
					event.preventDefault();
					onResend();
				}
			}}
		/>
	);
}

/** Compact note: interactive form is docked below, not inside the tool card. */
function AskUserToolPendingNote() {
	const { t } = useTranslation("agent");
	return (
		<p className="text-xs text-muted-foreground">
			{t("askUserQuestion.pendingInComposer")}
		</p>
	);
}

/** Answered questionnaire shown in the transcript tool card (Grok / OpenCode / elicitation). */
function AskUserToolAnswers({
	record,
	questions,
}: {
	record?: ToolAskUserRecord;
	questions: AskUserQuestion[];
}) {
	const { t } = useTranslation("agent");
	return (
		<dl className="space-y-2">
			{questions.map((question, index) => {
				const raw = record?.answers[index];
				const answer = Array.isArray(raw) ? raw.join(", ") : raw;
				const text = answer?.trim();
				return (
					<div
						key={`${question.id ?? ""}:${question.question}`}
						className="space-y-0.5"
					>
						<dt className="text-xs text-muted-foreground">
							{question.question}
						</dt>
						<dd
							className={cn(
								"whitespace-pre-wrap text-sm",
								!text && "text-muted-foreground",
							)}
						>
							{text ||
								(record?.cancelled
									? t("askUserQuestion.cancelled")
									: t("askUserQuestion.noAnswer"))}
						</dd>
					</div>
				);
			})}
		</dl>
	);
}

function isProcessPart(part: AgentPart): boolean {
	return (
		part.type === "reasoning" || (part.type === "tool" && !part.tool.subagent)
	);
}

/**
 * PERF: parseAskUserQuestions JSON.parses tool input, and the streaming row
 * re-renders every flush — cache parsed results keyed by the input value.
 * mergeToolState keeps `input` referentially stable across status patches,
 * so one entry covers the whole streaming lifetime of a tool part. Bounded:
 * cleared wholesale on overflow (re-parsing on cache miss is cheap).
 */
const askUserQuestionsCache = new Map<unknown, AskUserQuestion[] | null>();
const ASK_USER_QUESTIONS_CACHE_MAX = 256;

function cachedAskUserQuestions(input: unknown): AskUserQuestion[] | null {
	if (askUserQuestionsCache.size >= ASK_USER_QUESTIONS_CACHE_MAX) {
		askUserQuestionsCache.clear();
	}
	if (!askUserQuestionsCache.has(input)) {
		askUserQuestionsCache.set(input, parseAskUserQuestions(input));
	}
	return askUserQuestionsCache.get(input) ?? null;
}

function HistorySessionShimmer() {
	const { t } = useTranslation("agent");
	return (
		<div className="flex w-full flex-col gap-6 pt-2" aria-live="polite">
			<div className="flex justify-end">
				<div className="flex w-[78%] max-w-[32rem] flex-col gap-2 rounded-lg bg-muted px-3 py-2.5">
					<Skeleton className="h-4 w-11/12 bg-muted-foreground/15" />
					<Skeleton className="h-4 w-7/12 bg-muted-foreground/15" />
				</div>
			</div>
			<div className="flex w-full max-w-[38rem] flex-col gap-3">
				<Shimmer className="text-sm" as="p">
					{t("history.restoring")}
				</Shimmer>
				<div className="flex flex-col gap-2">
					<Skeleton className="h-4 w-10/12" />
					<Skeleton className="h-4 w-full" />
					<Skeleton className="h-4 w-8/12" />
				</div>
			</div>
		</div>
	);
}

/** Isolate the elapsed clock from token updates and the live status announcement. */
function ElapsedTime() {
	const { t } = useTranslation("agent");
	const [elapsed, setElapsed] = useState(0);
	useEffect(() => {
		const start = Date.now();
		const timer = setInterval(
			() => setElapsed(Math.floor((Date.now() - start) / 1000)),
			1000,
		);
		return () => clearInterval(timer);
	}, []);
	return (
		<TraceDescription className="text-xs">
			{t("streaming.elapsed", { count: elapsed })}
		</TraceDescription>
	);
}

/** One controlled disclosure survives the transition from streaming to complete. */
function ProcessTrace({
	parts,
	calls = 0,
	failed = 0,
	streaming,
	phase,
	open,
	onOpenChange,
	children,
}: {
	parts: AgentPart[];
	calls?: number;
	failed?: number;
	streaming: boolean;
	phase?: AgentPhaseState | null;
	open?: boolean;
	onOpenChange?: (next: boolean) => void;
	children?: ReactNode;
}) {
	const { t } = useTranslation("agent");
	const { t: ai } = useTranslation("aiElements");
	const last = parts.at(-1);
	const label = streaming
		? !phase && last?.type === "reasoning"
			? t("streaming.reasoning")
			: streamingLabel(phase, parts, t)
		: calls
			? ai("chainOfThought.calls", { count: calls })
			: ai("chainOfThought.title");
	const line = (
		<TraceLine
			status={streaming ? "running" : failed ? "error" : undefined}
			className="text-[13px]"
		>
			<TraceIcon>
				{streaming ? (
					<Spinner className="motion-reduce:animate-none" />
				) : failed ? (
					<CircleAlert />
				) : (
					<Activity />
				)}
			</TraceIcon>
			<TraceTitle aria-live={streaming ? "polite" : undefined} title={label}>
				{label}
			</TraceTitle>
			{streaming ? <ElapsedTime /> : null}
			{failed > 0 ? (
				<TraceDescription className="text-xs text-destructive">
					{ai("chainOfThought.failed", { count: failed })}
				</TraceDescription>
			) : null}
		</TraceLine>
	);
	if (!onOpenChange || open === undefined) return <Trace>{line}</Trace>;
	return (
		<Trace className="not-prose">
			<TraceCollapsible open={open} onOpenChange={onOpenChange}>
				<TraceCollapsibleTrigger className="py-1">
					{line}
				</TraceCollapsibleTrigger>
				<TraceCollapsibleContent className="mt-1 pl-3">
					<Trace className="gap-2">{children}</Trace>
				</TraceCollapsibleContent>
			</TraceCollapsible>
		</Trace>
	);
}

/**
 * Row callbacks bundled behind one identity-stable object so memoized rows
 * bail out during streaming. Wrappers read the latest handler from a ref, so
 * stability never means stale closures.
 */
type RowHandlers = {
	isEditBlockedByIme: AgentMessageEdit["isEditBlockedByIme"];
	onEditingTextChange: (text: string) => void;
	onCancelEditing: () => void;
	onResendEdited: (lineId: string) => void;
	onStartEditing: (lineId: string, text: string) => void;
	onAgentLogin?: () => void;
	onOpenSource?: (source: string) => void;
	onOpenArtifact?: (file: PresentedFile) => void;
	onForkFromMessage?: (lineId: string, kind: "user" | "agent") => void;
	onSaveMessageToNote?: (lineId: string) => void;
	onEnterSelectMode?: (lineId: string) => void;
	onOpenChildSession?: (childSessionId: string, label: string) => void;
	selectionScopeKey?: string;
	editCompositionProps: AgentMessageEdit["editCompositionProps"];
	labelForPath?: (path: string) => string;
	skillLabel: (skillId: string) => string;
	skillDescription: (skillId: string) => string | undefined;
	commandDescription: (name: string) => string | undefined;
};

/** Narrowly subscribed checkbox gutter so toggling selection never re-renders the whole transcript. */
function RowSelectionCheckbox({
	scopeKey,
	lineId,
}: {
	scopeKey?: string;
	lineId: string;
}) {
	const active = useMessageSelectionStore(
		(s) => Boolean(scopeKey) && s.scopeKey === scopeKey,
	);
	const checked = useMessageSelectionStore((s) =>
		scopeKey && s.scopeKey === scopeKey ? s.selectedIds.has(lineId) : false,
	);
	if (!active || !scopeKey) return null;
	return (
		<div className="flex shrink-0 items-start pt-1.5 pr-2">
			<Checkbox
				checked={checked}
				onCheckedChange={() =>
					messageSelectionStore.getState().toggle(scopeKey, lineId)
				}
				aria-label="Select message"
			/>
		</div>
	);
}

/**
 * Copy button with a brief checkmark feedback state. Takes a lazy getter so
 * heavy payload assembly (full-text joins, selection quote blocks) only runs
 * on click instead of on every row render.
 */
function CopyAction({ getText }: { getText: () => string }) {
	const { t } = useTranslation("agent");
	const [copied, setCopied] = useState(false);

	const handleCopy = useCallback(async () => {
		if (
			await copyTextToClipboard(getText(), { errorMessage: t("copyFailed") })
		) {
			setCopied(true);
		}
	}, [getText, t]);

	useEffect(() => {
		if (!copied) return;
		const timer = setTimeout(() => setCopied(false), 2000);
		return () => clearTimeout(timer);
	}, [copied]);

	return (
		<MessageAction
			tooltip={copied ? t("copied") : t("copy")}
			label={copied ? t("copied") : t("copy")}
			onClick={handleCopy}
		>
			{copied ? (
				<Check className="size-3.5 text-green-600" />
			) : (
				<Copy className="size-3.5" />
			)}
		</MessageAction>
	);
}

type OpenPartsByRow = Record<string, Record<string, boolean>>;
type PartOpenChange = (row: string, key: string, open: boolean) => void;

/**
 * One transcript line. Memoized so a streaming update to the last line does
 * not re-render the whole history: `updateSessionLines` keeps unchanged line
 * references stable, and every other prop is either a primitive or the
 * identity-stable handlers object.
 */

const ChatTranscriptRow = memo(function ChatTranscriptRow({
	line,
	rowKey,
	activeTabId,
	activeTabIsRunning,
	submitting,
	switching,
	isEditing,
	editingText,
	editTextareaRef,
	handlers,
	partOpenState = {},
	onPartOpenChange: updateRow,
	phase = null,
}: {
	line: ChatLine;
	rowKey: string;
	activeTabId: string;
	activeTabIsRunning: boolean;
	submitting: boolean;
	switching: boolean;
	isEditing: boolean;
	/** Empty string for non-editing rows so keystrokes only re-render the edited row. */
	editingText: string;
	editTextareaRef: RefObject<HTMLTextAreaElement | null>;
	handlers: RowHandlers;
	/**
	 * Lifted Reasoning/Tool/Plan open state (key = `${rowKey}:${part.id}`) so
	 * virtualized rows keep their fold state across unmount/remount.
	 */
	partOpenState?: Record<string, boolean>;
	onPartOpenChange: PartOpenChange;
	/** Loading phase, only passed to the last streaming agent row. */
	phase?: AgentPhaseState | null;
}) {
	const { t } = useTranslation(["agent", "viewer"]);
	const { onOpenSource } = handlers;

	if (line.kind === "user") {
		const visuals = line.visualAnnotations ?? [];
		const attachedImages = line.images ?? [];
		const markupVisualIds = new Set(extractVisualIds(line.markup ?? ""));
		const looseVisuals = visuals.filter(
			(visual) => !markupVisualIds.has(visual.id),
		);
		const markupImageIds = new Set(extractImageIds(line.markup ?? ""));
		const looseImages = attachedImages.filter(
			(image) => !image.id || !markupImageIds.has(image.id),
		);
		const chipMarkup =
			line.markup && hasTranscriptChips(line.markup) ? line.markup : undefined;
		if (isEditing) {
			const editInlineWithChips =
				Boolean(chipMarkup) || hasTranscriptChips(editingText);
			const editVisualDrafts: VisualDraft[] = visuals.map((visual) =>
				visual.kind === "browser"
					? visual
					: {
							...visual,
							paperPath: visual.paperPath ?? "",
							rects: visual.rects ?? [],
						},
			);
			const editAttachedImages: ComposerInlineImage[] = attachedImages.filter(
				(image): image is typeof image & { id: string } => Boolean(image.id),
			);
			return (
				<Message from="user">
					{looseVisuals.length > 0 ? (
						<ChatVisualAnnotations annotations={looseVisuals} />
					) : null}
					{looseImages.length > 0 ? (
						<ChatAttachedImages images={looseImages} />
					) : null}
					<div className="ml-auto flex w-full flex-col gap-2 rounded-lg bg-black/5 px-3 py-2.5 ring-1 ring-black/10 dark:bg-white/10 dark:ring-white/15">
						{editInlineWithChips ? (
							<InlineTranscriptEditBox
								value={editingText}
								onValueChange={handlers.onEditingTextChange}
								visualDrafts={editVisualDrafts}
								attachedImages={editAttachedImages}
								labelForPath={handlers.labelForPath}
								skillLabel={handlers.skillLabel}
								skillDescription={handlers.skillDescription}
								commandDescription={handlers.commandDescription}
								onCancel={handlers.onCancelEditing}
								onResend={() => handlers.onResendEdited(line.id)}
								isEditBlockedByIme={handlers.isEditBlockedByIme}
							/>
						) : (
							<textarea
								ref={editTextareaRef}
								className="max-h-60 min-h-16 w-full resize-none overflow-y-auto bg-transparent text-foreground text-sm leading-6 outline-none"
								value={editingText}
								onChange={(event) =>
									handlers.onEditingTextChange(event.currentTarget.value)
								}
								{...handlers.editCompositionProps}
								onKeyDown={(event) => {
									if (event.key === "Escape") {
										event.preventDefault();
										handlers.onCancelEditing();
									} else if (
										event.key === "Enter" &&
										!event.shiftKey &&
										!handlers.isEditBlockedByIme(event)
									) {
										event.preventDefault();
										handlers.onResendEdited(line.id);
									}
								}}
							/>
						)}
						<div className="flex items-center justify-end gap-2">
							<Button
								type="button"
								variant="ghost"
								size="sm"
								onClick={handlers.onCancelEditing}
							>
								{t("edit.cancel")}
							</Button>
							<Button
								type="button"
								size="sm"
								disabled={!editingText.trim() || submitting || switching}
								onClick={() => handlers.onResendEdited(line.id)}
							>
								{t("edit.resend")}
							</Button>
						</div>
					</div>
				</Message>
			);
		}
		const userDisplay = stripPromptEnvelopeForDisplay(
			stripInlineTokens(line.text),
		);
		// Local messages retain reference positions; loaded messages use numbered snapshots.
		const annotationCards = chipMarkup
			? []
			: annotationSnapshotsForMarkers(
					userDisplay,
					line.text,
					line.annotationSnapshots,
				);
		const markupSelectionIds = new Set(
			(chipMarkup ? extractSelectionTokens(chipMarkup) : []).map(
				(selection) => selection.id,
			),
		);
		const looseSelections = (line.selections ?? []).filter(
			(selection) => !markupSelectionIds.has(selection.id),
		);
		// Never render Codex env / Host system envelopes as user bubbles.
		if (
			!userDisplay &&
			!chipMarkup &&
			visuals.length === 0 &&
			attachedImages.length === 0 &&
			!line.selections?.length
		)
			return null;
		// PERF: copy payload joins the full selection quote block — build it
		// lazily in the copy handler instead of on every row render.
		const copyText = chipMarkup ? inlineMarkupToPlain(chipMarkup) : userDisplay;
		const buildCopyPayload = () =>
			[
				formatUserLineForCopy({
					text: copyText,
					visualAnnotations: visuals,
					images: attachedImages,
				}),
				formatAnnotationSnapshotsForCopy(annotationCards),
				selectionsPromptBlock(line.selections ?? []),
			]
				.filter(Boolean)
				.join("\n\n");
		return (
			<div className="flex w-full items-start">
				<RowSelectionCheckbox
					scopeKey={handlers.selectionScopeKey}
					lineId={line.id}
				/>
				<Message from="user" className="max-w-[85%] flex-1">
					{/* Visual chips above the text bubble (not inside it). */}
					{looseVisuals.length > 0 ? (
						<ChatVisualAnnotations annotations={looseVisuals} />
					) : null}
					<div className="ml-auto flex w-fit max-w-full flex-col items-end">
						{looseImages.length > 0 ? (
							<ChatAttachedImages images={looseImages} />
						) : null}
						{/* Free-text only: skip empty bubble when the turn is image/visual-only. */}
						{chipMarkup || userDisplay || looseSelections.length > 0 ? (
							<MessageContent
								{...selectionSurfaceProps({
									sourcePath: `Chat ${activeTabId}`,
									sourceTitle: t("viewer:selection.chatSource"),
									origin: "chat",
									surface: "chat",
									messageId: line.id,
								})}
							>
								{chipMarkup ? (
									<InlineChipText
										markup={chipMarkup}
										visuals={visuals}
										images={attachedImages}
										annotationSnapshots={line.annotationSnapshots}
										onOpenPath={openMentionTarget}
										labelForPath={handlers.labelForPath}
										skillLabel={handlers.skillLabel}
										skillDescription={handlers.skillDescription}
										commandDescription={handlers.commandDescription}
									/>
								) : annotationCards.length > 0 ? (
									<AnnotationMarkerText
										text={userDisplay}
										snapshots={annotationCards}
									/>
								) : (
									<UserMessageResponse className="text-sm leading-relaxed">
										{userDisplay}
									</UserMessageResponse>
								)}
								{looseSelections.length > 0 && annotationCards.length === 0 ? (
									<LooseSelectionChips selections={looseSelections} />
								) : null}
							</MessageContent>
						) : null}

						<MessageActions className="mt-0.5 justify-end text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100">
							{activeTabIsRunning || (!userDisplay && !chipMarkup) ? null : (
								<MessageAction
									tooltip={t("edit.action")}
									label={t("edit.action")}
									disabled={submitting || switching}
									onClick={() =>
										handlers.onStartEditing(line.id, chipMarkup ?? userDisplay)
									}
								>
									<Pencil className="size-3.5" />
								</MessageAction>
							)}
							{handlers.onForkFromMessage && (userDisplay || chipMarkup) ? (
								<MessageAction
									tooltip={t("fork.fromUser")}
									label={t("fork.fromUser")}
									onClick={() => handlers.onForkFromMessage?.(line.id, "user")}
								>
									<GitFork className="size-3.5" />
								</MessageAction>
							) : null}
							<CopyAction getText={buildCopyPayload} />
						</MessageActions>
					</div>
				</Message>
			</div>
		);
	}
	if (line.kind === "agent") {
		const onPartOpenChange = (key: string, open: boolean) =>
			updateRow(rowKey, key, open);

		const parts = line.parts;
		const lastIndex = parts.length - 1;
		// PERF: agentTextFromParts joins the whole reply on every render of
		// the streaming row — gate on a cheap scan and build text on copy.
		const hasAgentText = parts.some(
			(part) => part.type === "text" && part.text.length > 0,
		);
		const isStreaming = Boolean(line.streaming);

		const renderAgentPart = (
			part: AgentPart,
			terminal?: TerminalToolData | null,
		) => {
			const partKey = `${rowKey}:${part.id}`;
			if (part.type === "reasoning") {
				if (!part.text.trim()) return null;
				return (
					<MessageResponse
						key={partKey}
						className="text-sm text-muted-foreground"
						isAnimating={isStreaming && part === parts[lastIndex]}
						onOpenSource={onOpenSource}
					>
						{part.text}
					</MessageResponse>
				);
			}
			if (part.type === "plan") {
				return (
					<Plan
						key={partKey}
						entries={part.entries}
						streaming={isStreaming}
						open={partOpenState[partKey] ?? true}
						onOpenChange={(open) => onPartOpenChange(partKey, open)}
					/>
				);
			}
			if (part.type === "tool") {
				const tool = part.tool;
				if (tool.subagent) {
					return (
						<SubagentToolCard
							key={partKey}
							tool={tool}
							onOpenChildSession={handlers.onOpenChildSession}
						/>
					);
				}

				const parsedQuestions = cachedAskUserQuestions(tool.input);
				const askRecord = tool.askUser;
				const askUserQuestion = askRecord?.questions.length
					? askRecord.questions
					: parsedQuestions;
				// Interactive form is owned by the composer; transcript
				// shows a compact tool row, a pending note, or the recorded Q&A.
				const askPending =
					!askRecord &&
					Boolean(askUserQuestion) &&
					isPendingAskUserToolStatus(tool.status);
				if (terminal && !askUserQuestion)
					return (
						<TerminalTool
							key={partKey}
							data={terminal}
							tool={tool}
							compact
							open={
								partOpenState[partKey] ??
								(toolFailed(tool, terminal) ||
									(tool.status === "in_progress" && Boolean(terminal.output)))
							}
							onOpenChange={(open) => onPartOpenChange(partKey, open)}
						/>
					);
				return (
					<Tool
						key={partKey}
						tool={tool}
						open={
							partOpenState[partKey] ?? (askPending || tool.status === "failed")
						}
						onOpenChange={(open) => onPartOpenChange(partKey, open)}
					>
						{askPending ? (
							<AskUserToolPendingNote />
						) : askUserQuestion ? (
							<AskUserToolAnswers
								record={askRecord}
								questions={askUserQuestion}
							/>
						) : null}
					</Tool>
				);
			}
			if (!part.text) return null;
			const isAnimating =
				Boolean(line.streaming) &&
				part === parts[lastIndex] &&
				part.text.length > 0;
			return (
				<div
					key={partKey}
					className="min-w-0"
					{...selectionSurfaceProps({
						sourcePath: `Chat ${activeTabId}`,
						sourceTitle: t("viewer:selection.chatSource"),
						origin: "chat",
						surface: "chat",
						messageId: line.id,
					})}
				>
					<MessageResponse
						isAnimating={isAnimating}
						enableOpenUiBlocks
						onOpenSource={onOpenSource}
					>
						{part.text}
					</MessageResponse>
				</div>
			);
		};

		// Only adjacent steps fold together. Text, plans and subagents retain their
		// position, and each disclosure keeps its identity as new steps arrive.
		const content: ReactNode[] = [];
		for (let i = 0; i < parts.length; ) {
			const first = parts[i];
			if (!isProcessPart(first)) {
				content.push(renderAgentPart(first));
				i++;
				continue;
			}
			let end = i + 1;
			while (end < parts.length && isProcessPart(parts[end])) end++;
			const group = parts.slice(i, end);
			const key = `process:${first.id}`;
			const live = isStreaming && end === parts.length;
			let calls = 0;
			let failed = 0;
			const steps = group.map((part) => {
				if (part.type !== "tool") return renderAgentPart(part);
				calls++;
				const terminal = terminalToolData(part.tool);
				if (toolFailed(part.tool, terminal)) failed++;
				return renderAgentPart(part, terminal);
			});
			// A single call already has a Trace disclosure. Keep its details
			// one click away, including when the agent is waiting for approval.
			if (group.length === 1 && first.type === "tool") {
				content.push(
					<Trace key={key} className="not-prose">
						{steps}
					</Trace>,
				);
				if (live && (phase || first.tool.status === "completed")) {
					content.push(
						<ProcessTrace key="waiting" parts={[]} streaming phase={phase} />,
					);
				}
				i = end;
				continue;
			}
			content.push(
				<ProcessTrace
					key={key}
					parts={group}
					calls={calls}
					failed={failed}
					streaming={live}
					phase={live ? phase : undefined}
					open={
						partOpenState[key] ??
						(failed > 0 || partOpenState[`${rowKey}:${first.id}`] === true)
					}
					onOpenChange={(next) => onPartOpenChange(key, next)}
				>
					{steps}
				</ProcessTrace>,
			);
			i = end;
		}
		if (
			isStreaming &&
			(!parts.length || (phase && !isProcessPart(parts[lastIndex])))
		) {
			content.push(
				<ProcessTrace key="waiting" parts={[]} streaming phase={phase} />,
			);
		}

		const turnTps = formatTps(line.telemetry?.tokensPerSecond);
		const turnElapsed = formatDurationMs(line.telemetry?.elapsedMs);
		const turnMetaLabel = [turnTps, turnElapsed].filter(Boolean).join(" · ");

		return (
			<div className="flex w-full items-start">
				<RowSelectionCheckbox
					scopeKey={handlers.selectionScopeKey}
					lineId={line.id}
				/>
				<div className="flex min-w-0 flex-1 flex-col gap-3">
					<Message from="assistant">
						<MessageContent className="w-full gap-3 text-sm leading-relaxed">
							{content}
						</MessageContent>
						{!line.streaming &&
							line.artifacts?.map((file) => (
								<ArtifactCard
									key={file.path}
									file={file}
									onOpen={handlers.onOpenArtifact}
								/>
							))}
						{!line.streaming && line.changedFiles?.length ? (
							<TurnChangesCard files={line.changedFiles} />
						) : null}
						{!line.streaming && line.promptOnly && !line.sources?.length ? (
							<p className="px-1 text-xs text-muted-foreground">
								{t("promptOnlySources")}
							</p>
						) : null}
						{!line.streaming && line.sources?.length ? (
							<div className="min-w-0">
								<ContextSourceLinks
									sources={line.sources}
									promptOnly={line.promptOnly}
									onOpenSource={onOpenSource}
								/>
							</div>
						) : null}
						{!line.streaming && hasAgentText ? (
							<div className="-ml-1.5 flex flex-wrap items-center gap-x-2 text-muted-foreground">
								<MessageActions>
									<CopyAction getText={() => agentTextFromParts(parts)} />
									{handlers.onForkFromMessage ? (
										<MessageAction
											tooltip={t("fork.fromAssistant")}
											label={t("fork.fromAssistant")}
											onClick={() =>
												handlers.onForkFromMessage?.(line.id, "agent")
											}
										>
											<GitFork className="size-3.5" />
										</MessageAction>
									) : null}
									{handlers.onSaveMessageToNote ? (
										<MessageAction
											tooltip={t("saveNote.messageAction")}
											label={t("saveNote.messageAction")}
											onClick={() => handlers.onSaveMessageToNote?.(line.id)}
										>
											<FilePlus2 className="size-3.5" />
										</MessageAction>
									) : null}
									{handlers.onEnterSelectMode ? (
										<MessageAction
											tooltip={t("selection.selectMessages")}
											label={t("selection.selectMessages")}
											onClick={() => handlers.onEnterSelectMode?.(line.id)}
										>
											<CheckSquare className="size-3.5" />
										</MessageAction>
									) : null}
								</MessageActions>
								{turnMetaLabel ? (
									<span className="text-[11px] tabular-nums text-muted-foreground/75">
										{turnMetaLabel}
									</span>
								) : null}
							</div>
						) : null}
					</Message>
				</div>
			</div>
		);
	}
	if (line.kind === "error") {
		const canLogin =
			Boolean(handlers.onAgentLogin) && isAgentAuthFailure(line.text);
		return (
			<Message from="assistant">
				<MessageContent className="w-full">
					<Alert
						variant="destructive"
						className="border-destructive/20 bg-destructive/5"
					>
						<CircleAlert />
						<AlertDescription className="min-w-0 wrap-anywhere">
							<MessageResponse>{line.text}</MessageResponse>
							{canLogin ? (
								<Button
									type="button"
									variant="outline"
									size="sm"
									className="mt-2 h-7 gap-1 px-2 text-xs"
									onClick={() => handlers.onAgentLogin?.()}
								>
									<Terminal className="size-3" />
									{t("login.action")}
								</Button>
							) : null}
						</AlertDescription>
					</Alert>
				</MessageContent>
			</Message>
		);
	}
	return (
		<Marker variant="separator" className="my-1 select-text text-xs">
			<MarkerIcon>
				<Bookmark />
			</MarkerIcon>
			<MarkerContent className="max-w-[85%] wrap-anywhere">
				{line.text}
			</MarkerContent>
		</Marker>
	);
});

/**
 * Renders transcript rows. Must live inside <Conversation> so it can reach
 * the Message Scroller viewport via context. Long transcripts switch to
 * windowed rendering (absolute rows inside a totalSize container); short ones
 * keep the plain flex/gap layout.
 */
function TranscriptBody({
	lines,
	transcriptId,
	activeTabId,
	activeTabIsRunning,
	submitting,
	switching,
	editingLineId,
	editingText,
	editTextareaRef,
	handlers,
	partOpenState,
	onPartOpenChange,
	forceVirtualize,
	wide,
	phase,
	transcriptFooter,
}: {
	lines: ChatLine[];
	transcriptId: string;
	activeTabId: string;
	activeTabIsRunning: boolean;
	submitting: boolean;
	switching: boolean;
	editingLineId: string | null;
	editingText: string;
	editTextareaRef: RefObject<HTMLTextAreaElement | null>;
	handlers: RowHandlers;
	partOpenState: OpenPartsByRow;
	onPartOpenChange: PartOpenChange;
	forceVirtualize?: boolean;
	wide?: boolean;
	/** Loading phase, forwarded only to the last streaming agent row. */
	phase?: AgentPhaseState | null;
	/** Optional inline row appended right below the latest reply (e.g. Swarm UI trigger). */
	transcriptFooter?: ReactNode;
}) {
	let lastQuestion = lines.length - 1;
	while (lastQuestion >= 0 && lines[lastQuestion].kind !== "user")
		lastQuestion--;
	const { rowVirtualizer, virtualized } = useTranscriptVirtualizer({
		historyLength: lastQuestion < 0 ? lines.length : lastQuestion,
		lines,
		transcriptId,
		forceVirtualize,
	});
	const historyCount = rowVirtualizer.options.count;
	useSelectionSource(`Chat ${activeTabId}`);
	const transcriptRef = useSelectionTranscript();

	const { scrollToStart, scrollToMessage } = useMessageScroller();
	const store = useAgentSessionStoreApi();
	const navigation = useStore(selectionNavigationStore, (s) =>
		s.messageId && s.store === store && s.tabId === activeTabId ? s : null,
	);
	const targetIndex = navigation
		? lines.findIndex((line) => line.id === navigation.messageId)
		: -1;
	useEffect(() => {
		if (!navigation || targetIndex < 0) return;
		// A newly mounted virtualizer applies its initial offset on the first
		// layout. Wait for that layout and dynamic row measurements before
		// centering the exact quote.
		const frame = requestAnimationFrame(() => {
			scrollToStart({ behavior: "instant" });
			if (targetIndex >= historyCount) {
				navigation.onSettled?.(true);
				return;
			}
			rowVirtualizer.scrollToIndex(targetIndex, {
				align: "center",
				onSettled: navigation.onSettled,
			});
		});
		// A wheel gesture can arrive before the first scroll event on WebKit.
		const viewport = rowVirtualizer.scrollElement;
		const interrupt = () => {
			cancelAnimationFrame(frame);
			rowVirtualizer.cancelScroll();
			navigation.onSettled?.(false);
		};
		viewport?.addEventListener("wheel", interrupt, { passive: true });
		viewport?.addEventListener("touchmove", interrupt, { passive: true });
		return () => {
			cancelAnimationFrame(frame);
			viewport?.removeEventListener("wheel", interrupt);
			viewport?.removeEventListener("touchmove", interrupt);
		};
	}, [navigation, targetIndex, historyCount, rowVirtualizer, scrollToStart]);

	// The edit button can target turns far above the viewport; bring the row
	// into the mounted window when windowed rendering is active.
	useEffect(() => {
		if (!virtualized || !editingLineId) return;
		const index = lines.findIndex((line) => line.id === editingLineId);
		if (index >= 0 && index < rowVirtualizer.options.count) {
			rowVirtualizer.scrollToIndex(index, { align: "auto" });
		}
	}, [editingLineId, virtualized, lines, rowVirtualizer]);

	// Only the last streaming agent row carries the phase, so memoized
	// history rows do not re-render on every phase change.
	let lastStreamingAgentId: string | null = null;
	for (let index = lines.length - 1; index >= 0; index -= 1) {
		const line = lines[index];
		if (line.kind === "agent" && line.streaming) {
			lastStreamingAgentId = line.id;
			break;
		}
	}

	const renderRow = (line: ChatLine) => {
		const isEditing = editingLineId === line.id;
		const rowKey = transcriptLineKey(line, transcriptId);
		return (
			<ChatTranscriptRow
				line={line}
				rowKey={rowKey}
				activeTabId={activeTabId}
				activeTabIsRunning={activeTabIsRunning}
				submitting={submitting}
				switching={switching}
				isEditing={isEditing}
				editingText={isEditing ? editingText : ""}
				editTextareaRef={editTextareaRef}
				handlers={handlers}
				partOpenState={partOpenState[rowKey]}
				onPartOpenChange={onPartOpenChange}
				phase={phase && line.id === lastStreamingAgentId ? phase : null}
			/>
		);
	};

	// Keep the latest question and its full reply measured on first paint.
	// content-visibility:auto otherwise substitutes the intrinsic height and
	// last-anchor mistakes an offscreen long reply for one that fits.
	const spacing = (line: ChatLine) => (line.kind === "user" ? "pb-0" : "pb-7");
	return (
		<>
			{wide && (
				<ConversationToc lines={lines} rowVirtualizer={rowVirtualizer} />
			)}
			<MessageScrollerContent
				ref={transcriptRef}
				data-selection-transcript
				className="min-h-0 w-full gap-0 pb-4"
				aria-busy={activeTabIsRunning}
				onClickCapture={(event) => {
					// A disclosure is a reading action. Anchor its row at its current
					// offset before the content grows, so the scroller stops following
					// the bottom without losing the trigger or keyboard focus.
					if (!(event.target instanceof Element)) return;
					const trigger = event.target.closest(
						'[data-slot="trace-collapsible-trigger"][aria-expanded="false"]',
					);
					const row = trigger?.closest<HTMLElement>("[data-message-id]");
					const viewport = rowVirtualizer.scrollElement;
					if (!row?.dataset.messageId || !viewport) return;
					const top =
						row.getBoundingClientRect().top -
						viewport.getBoundingClientRect().top;
					scrollToMessage(row.dataset.messageId, {
						behavior: "instant",
						scrollMargin: viewport.scrollTop > 0 ? top : viewport.clientHeight,
					});
				}}
			>
				{virtualized && (
					<MessageScrollerItem
						messageId={`virtual:${transcriptId}`}
						className="relative w-full [content-visibility:visible] [contain-intrinsic-size:none]"
						style={{ height: rowVirtualizer.getTotalSize() }}
					>
						{rowVirtualizer.getVirtualItems().map((row) => (
							<div
								key={row.key}
								className={cn(
									"absolute top-0 left-0 w-full [contain:layout_style]",
									spacing(lines[row.index]),
								)}
								style={{ transform: `translateY(${row.start}px)` }}
								ref={rowVirtualizer.measureElement}
								data-index={row.index}
							>
								{renderRow(lines[row.index])}
							</div>
						))}
					</MessageScrollerItem>
				)}
				{lines.slice(historyCount).map((line, i) => (
					<MessageScrollerItem
						key={transcriptLineKey(line, transcriptId)}
						messageId={transcriptLineKey(line, transcriptId)}
						data-transcript-index={i + historyCount}
						scrollAnchor={line.kind === "user"}
						className={cn(
							"[contain:layout_style] [content-visibility:visible]",
							i + historyCount < lines.length - 1 && spacing(line),
						)}
					>
						{renderRow(line)}
					</MessageScrollerItem>
				))}
				{transcriptFooter && (
					<MessageScrollerItem
						messageId={`footer:${transcriptId}`}
						className="pt-1 [contain:layout_style]"
					>
						{transcriptFooter}
					</MessageScrollerItem>
				)}
			</MessageScrollerContent>
		</>
	);
}

/**
 * Renders the transcript. Subscribes to the active lines itself so the
 * per-frame identity swaps during streaming re-render only this subtree,
 * not the whole panel shell.
 */
export const ChatTranscript = memo(function ChatTranscript({
	activeTabId,
	hydratingSessionId,
	restoring = false,
	collapsed = false,
	wide = false,
	forceVirtualize = false,
	activeTabIsRunning,
	submitting,
	switching,
	editingLineId,
	editingText,
	editTextareaRef,
	editCompositionProps,
	isEditBlockedByIme,
	onEditingTextChange,
	onCancelEditing,
	onResendEdited,
	onStartEditing,
	onAgentLogin,
	onOpenSource,
	onOpenArtifact,
	onForkFromMessage,
	onSaveMessageToNote,
	onEnterSelectMode,
	onOpenChildSession,
	selectionScopeKey,
	labelForPath,
	skills,
	slashCommands,
	phase = null,
	welcome,
	transcriptFooter,
}: {
	activeTabId: string;
	hydratingSessionId: string | null;
	/** A queued history row: shimmer until hydration takes over. */
	restoring?: boolean;
	/** The bottom dock shows a preview until the reader expands it. */
	collapsed?: boolean;
	/** Full-page surface: extra horizontal inset for the message column. */
	wide?: boolean;
	/** Storybook / tests: windowed rendering even below the line threshold. */
	forceVirtualize?: boolean;
	activeTabIsRunning: boolean;
	submitting: boolean;
	switching: boolean;
	editingLineId: string | null;
	editingText: string;
	editTextareaRef: RefObject<HTMLTextAreaElement | null>;
	editCompositionProps: RowHandlers["editCompositionProps"];
	isEditBlockedByIme: RowHandlers["isEditBlockedByIme"];
	onEditingTextChange: (text: string) => void;
	onCancelEditing: () => void;
	onResendEdited: (lineId: string) => void;
	onStartEditing: (lineId: string, text: string) => void;
	onAgentLogin?: () => void;
	/** Open a vault path / paper (or external URL) from Sources / inline citation. */
	onOpenSource?: (source: string) => void;
	onOpenArtifact?: (file: PresentedFile) => void;
	onForkFromMessage?: (lineId: string, kind: "user" | "agent") => void;
	onSaveMessageToNote?: (lineId: string) => void;
	onEnterSelectMode?: (lineId: string) => void;
	onOpenChildSession?: (childSessionId: string, label: string) => void;
	selectionScopeKey?: string;
	labelForPath?: (path: string) => string;
	skills?: readonly AgentSkill[];
	slashCommands?: readonly AcpCommand[];
	/** Loading phase of the in-flight turn (starting / waiting-model / reconnecting). */
	phase?: AgentPhaseState | null;
	/**
	 * Host-provided home for a conversation that has not started (Agent
	 * workspace). Replaces the generic empty state on a fresh draft only.
	 */
	welcome?: ReactNode;
	/** Optional inline row appended right below the latest reply (e.g. Swarm UI trigger). */
	transcriptFooter?: ReactNode;
}) {
	const { t } = useTranslation("agent");
	// PERF: owned here instead of the panel — streaming flushes swap the
	// lines array identity every rAF frame, and a panel-level subscription
	// re-rendered the whole shell (composer, config bar, switcher) per frame.
	const lines = useActiveChatLines(!collapsed);
	// Each accepted request has a new runtime ID. Only switching conversations
	// should remount the scroller, drop measured heights and clear disclosures.
	const transcriptId = useAgentSessionStore(
		(s) =>
			s.sessions.find((row) => row.id === activeTabId)?.transcriptId ??
			activeTabId,
	);
	const restoringHistorySession =
		restoring || (hydratingSessionId === activeTabId && lines.length === 0);
	const showWelcome =
		Boolean(welcome) && activeTabId === "draft" && !activeTabIsRunning;

	// Lifted Reasoning/Tool/Plan open state so virtualized rows keep their
	// fold state across unmount/remount. Only the affected row gets a new prop.
	const [partOpenState, setPartOpenState] = useState<OpenPartsByRow>({});
	// Tab switch resets the table (non-agent line ids can collide across tabs).
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset on tab switch
	useEffect(() => {
		setPartOpenState({});
	}, [transcriptId]);
	const handlePartOpenChange = useCallback<PartOpenChange>((row, key, open) => {
		setPartOpenState((prev) =>
			prev[row]?.[key] === open
				? prev
				: { ...prev, [row]: { ...prev[row], [key]: open } },
		);
	}, []);

	const skillById = useMemo(
		() => new Map((skills ?? []).map((skill) => [skill.id, skill])),
		[skills],
	);
	const resolveSkillLabel = useCallback(
		(skillId: string) =>
			skillById.get(skillId)?.name ?? displaySkillName(skillId),
		[skillById],
	);
	const resolveSkillDescription = useCallback(
		(skillId: string) =>
			skillById.get(skillId)?.description?.trim() || undefined,
		[skillById],
	);
	const resolveCommandDescription = useCallback(
		(name: string) => findCommandDescription(slashCommands, name),
		[slashCommands],
	);

	// Latest-callback ref + identity-stable wrappers: parents may pass inline
	// closures, but memoized rows must not re-render on every parent render.
	const latestHandlersRef = useRef<RowHandlers>({
		isEditBlockedByIme,
		onEditingTextChange,
		onCancelEditing,
		onResendEdited,
		onStartEditing,
		onAgentLogin,
		onOpenSource,
		onOpenArtifact,
		onForkFromMessage,
		onSaveMessageToNote,
		onEnterSelectMode,
		onOpenChildSession,
		selectionScopeKey,
		editCompositionProps,
		labelForPath,
		skillLabel: resolveSkillLabel,
		skillDescription: resolveSkillDescription,
		commandDescription: resolveCommandDescription,
	});
	latestHandlersRef.current = {
		isEditBlockedByIme,
		onEditingTextChange,
		onCancelEditing,
		onResendEdited,
		onStartEditing,
		onAgentLogin,
		onOpenSource,
		onOpenArtifact,
		onForkFromMessage,
		onSaveMessageToNote,
		onEnterSelectMode,
		onOpenChildSession,
		selectionScopeKey,
		editCompositionProps,
		labelForPath,
		skillLabel: resolveSkillLabel,
		skillDescription: resolveSkillDescription,
		commandDescription: resolveCommandDescription,
	};
	const hasOpenSource = Boolean(onOpenSource);
	const hasOpenArtifact = Boolean(onOpenArtifact);
	const hasForkFromMessage = Boolean(onForkFromMessage);
	const hasSaveMessageToNote = Boolean(onSaveMessageToNote);
	const hasEnterSelectMode = Boolean(onEnterSelectMode);
	const hasOpenChildSession = Boolean(onOpenChildSession);
	const rowHandlers = useMemo<RowHandlers>(
		() => ({
			isEditBlockedByIme: (event) =>
				latestHandlersRef.current.isEditBlockedByIme(event),
			onEditingTextChange: (text) =>
				latestHandlersRef.current.onEditingTextChange(text),
			onCancelEditing: () => latestHandlersRef.current.onCancelEditing(),
			onResendEdited: (lineId) =>
				latestHandlersRef.current.onResendEdited(lineId),
			onStartEditing: (lineId, text) =>
				latestHandlersRef.current.onStartEditing(lineId, text),
			onAgentLogin: onAgentLogin
				? () => latestHandlersRef.current.onAgentLogin?.()
				: undefined,
			// Keep undefined when absent so rows preserve "no open handler" UI.
			onOpenSource: hasOpenSource
				? (source) => latestHandlersRef.current.onOpenSource?.(source)
				: undefined,
			onOpenArtifact: hasOpenArtifact
				? (file) => latestHandlersRef.current.onOpenArtifact?.(file)
				: undefined,
			onForkFromMessage: hasForkFromMessage
				? (lineId, kind) =>
						latestHandlersRef.current.onForkFromMessage?.(lineId, kind)
				: undefined,
			onSaveMessageToNote: hasSaveMessageToNote
				? (lineId) => latestHandlersRef.current.onSaveMessageToNote?.(lineId)
				: undefined,
			onEnterSelectMode: hasEnterSelectMode
				? (lineId) => latestHandlersRef.current.onEnterSelectMode?.(lineId)
				: undefined,
			onOpenChildSession: hasOpenChildSession
				? (childSessionId, label) =>
						latestHandlersRef.current.onOpenChildSession?.(
							childSessionId,
							label,
						)
				: undefined,
			selectionScopeKey,
			editCompositionProps: {
				onCompositionStart: () =>
					latestHandlersRef.current.editCompositionProps.onCompositionStart(),
				onCompositionEnd: () =>
					latestHandlersRef.current.editCompositionProps.onCompositionEnd(),
				onKeyUp: () => latestHandlersRef.current.editCompositionProps.onKeyUp(),
			},
			labelForPath,
			skillLabel: resolveSkillLabel,
			skillDescription: resolveSkillDescription,
			commandDescription: resolveCommandDescription,
		}),
		[
			hasEnterSelectMode,
			hasForkFromMessage,
			hasOpenArtifact,
			hasOpenChildSession,
			hasOpenSource,
			hasSaveMessageToNote,
			labelForPath,
			onAgentLogin,
			resolveCommandDescription,
			resolveSkillDescription,
			resolveSkillLabel,
			selectionScopeKey,
		],
	);

	// Mount the scroller only when it can measure the visible viewport.
	// The disclosure state above survives collapsing and reopening the dock.
	if (collapsed) return null;
	if (showWelcome && lines.length === 0 && !restoringHistorySession) {
		return (
			<div
				data-agent-start
				className={cn(
					"agentero-scroll flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto px-4 py-5",
					wide && "px-5 @min-[42rem]/chat:px-11",
				)}
			>
				<div className="my-auto w-full">{welcome}</div>
			</div>
		);
	}
	return (
		<Conversation
			key={restoringHistorySession ? "loading" : transcriptId}
			className="@container/conversation min-h-0 flex-1"
			defaultScrollPosition={
				!lines.length && !restoringHistorySession ? "start" : "last-anchor"
			}
		>
			<ConversationContent
				className={cn(
					wide && "px-5 @min-[42rem]/conversation:px-11",
					lines.length === 0 && "min-h-full",
					lines.length > 0 && !restoringHistorySession && "pb-0",
				)}
			>
				{restoringHistorySession ? (
					<MessageScrollerContent>
						<MessageScrollerItem>
							<HistorySessionShimmer />
						</MessageScrollerItem>
					</MessageScrollerContent>
				) : lines.length === 0 ? (
					<MessageScrollerContent>
						<MessageScrollerItem className="flex w-full flex-col gap-6">
							{activeTabIsRunning ? (
								<Shimmer className="text-center text-sm">
									{t("empty.waiting")}
								</Shimmer>
							) : (
								<ConversationEmptyState />
							)}
						</MessageScrollerItem>
					</MessageScrollerContent>
				) : (
					<TranscriptBody
						transcriptId={transcriptId}
						lines={lines}
						activeTabId={activeTabId}
						activeTabIsRunning={activeTabIsRunning}
						submitting={submitting}
						switching={switching}
						editingLineId={editingLineId}
						editingText={editingText}
						editTextareaRef={editTextareaRef}
						handlers={rowHandlers}
						partOpenState={partOpenState}
						onPartOpenChange={handlePartOpenChange}
						forceVirtualize={forceVirtualize}
						wide={wide}
						phase={phase}
						transcriptFooter={transcriptFooter}
					/>
				)}
			</ConversationContent>
			<ConversationScrollButton />
		</Conversation>
	);
});
