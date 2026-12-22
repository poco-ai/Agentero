import { Check, Copy, LoaderCircle, MessagesSquare } from "lucide-react";
import {
	type Ref,
	useCallback,
	useEffect,
	useImperativeHandle,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
	Conversation,
	ConversationContent,
	ConversationEmptyState,
	ConversationScrollButton,
} from "@/components/agent/conversation";
import {
	Message,
	MessageContent,
	MessageResponse,
} from "@/components/agent/message";
import { Button } from "@/components/ui/button";
import {
	MessageScrollerContent,
	MessageScrollerItem,
} from "@/components/ui/message-scroller";
import { errorText } from "@/lib/core/error";
import { cn } from "@/lib/core/utils";
import { notifyError } from "@/lib/platform/notify";
import {
	type AgentDraft,
	emptyDraft,
	isEmptyDraft,
	mergeDraft,
} from "./agent-draft";
import {
	type ChatLine,
	useMobileAgentChat,
} from "./hooks/use-mobile-agent-chat";
import { AgentReview, RunDetails } from "./mobile-agent-activity";
import {
	AgentComposer,
	AgentSources,
	DraftChoice,
} from "./mobile-agent-composer";
import { MobileAgentHistory } from "./mobile-agent-history";
import { MobileSheet } from "./mobile-sheet";

const phaseKeys = {
	starting: "agent.starting",
	"waiting-model": "agent.waitingModel",
	reconnecting: "agent.reconnecting",
} as const;

export type MobileAgentHandle = { newChat: () => void };

export function MobileAgentPage({
	ref,
	selectedAgentId,
	scope,
	active,
	connected,
	agentsFailed,
	agentsLoading,
	reloadAgents,
	draftRequest,
	onDraftConsumed,
	onPendingChange,
	onBusyChange,
	onTitleChange,
	sessionId,
	onSessionId,
	historyOpen,
	onHistoryOpenChange,
}: {
	ref?: Ref<MobileAgentHandle>;
	selectedAgentId: string | null;
	scope: string;
	active: boolean;
	connected: boolean;
	agentsFailed: boolean;
	agentsLoading: boolean;
	reloadAgents: () => void;
	draftRequest: AgentDraft | null;
	onDraftConsumed: () => void;
	onPendingChange: (count: number) => void;
	onBusyChange: (busy: boolean) => void;
	onTitleChange: (title: string) => void;
	sessionId: string | null;
	onSessionId: (sessionId: string | null) => void;
	historyOpen: boolean;
	onHistoryOpenChange: (open: boolean) => void;
}) {
	const { t } = useTranslation("mobile");
	const {
		lines,
		sending,
		restoring,
		pending,
		responding,
		activity,
		restoreError,
		uncertain,
		retry,
		clearRetry,
		noSession,
		stopping,
		submitting,
		stop,
		recover,
		respond,
		phase,
		restore,
		send,
		clearSession,
		deleteSessionDraft,
		draft,
		draftError,
		updateDraft,
		title,
		providerId,
	} = useMobileAgentChat({
		agentId: selectedAgentId,
		scope,
		connected,
		sessionId,
		onSessionId,
	});
	const [incoming, setIncoming] = useState<AgentDraft | null>(null);
	const [confirmation, setConfirmation] = useState<"leave" | "discard" | null>(
		null,
	);
	useEffect(() => {
		if (!uncertain && confirmation === "leave") setConfirmation(null);
	}, [confirmation, uncertain]);
	const busy = sending || restoring;
	const available =
		connected && selectedAgentId && !agentsLoading && !agentsFailed;
	const canSend = Boolean(
		available && draft.text.trim() && !busy && !restoreError && !noSession,
	);
	useEffect(() => onBusyChange(busy), [busy, onBusyChange]);
	useEffect(() => onTitleChange(title), [title, onTitleChange]);
	useEffect(
		() => onPendingChange(pending.length),
		[onPendingChange, pending.length],
	);
	useImperativeHandle(ref, () => ({
		newChat() {
			if (busy) return;
			if (!providerId && !isEmptyDraft(draft)) {
				setConfirmation("discard");
				return;
			}
			clearSession();
		},
	}));

	const offerDraft = useCallback(
		(next: AgentDraft) => {
			if (isEmptyDraft(draft)) {
				updateDraft(next);
				return true;
			}
			const merged = mergeDraft(draft, next);
			if (
				merged.text !== draft.text ||
				merged.sources.length !== draft.sources.length
			) {
				setIncoming(next);
				return false;
			}
			return true;
		},
		[draft, updateDraft],
	);
	useEffect(() => {
		if (!active || !draftRequest || agentsLoading || restoring) return;
		if (offerDraft(draftRequest)) onDraftConsumed();
	}, [
		active,
		agentsLoading,
		draftRequest,
		onDraftConsumed,
		offerDraft,
		restoring,
	]);

	const info = uncertain
		? null
		: !connected
			? t("agentExtra.offline")
			: agentsFailed
				? t("agentDesign.loadFailed")
				: agentsLoading && !selectedAgentId
					? t("agentDesign.loading")
					: !selectedAgentId
						? t("agentExtra.missing")
						: restoreError
							? t("agentExtra.restoreFailed")
							: noSession
								? t("agentExtra.noSession")
								: null;
	const streaming = lines.at(-1)?.streaming && lines.at(-1)?.text;
	const showProgress =
		sending && !uncertain && (stopping || (!pending.length && !streaming));
	const progress = stopping
		? t("agentExtra.stopping")
		: phase
			? [t(phaseKeys[phase.phase]), phase.detail].filter(Boolean).join(" ")
			: t("agent.thinking");

	return (
		<section className="flex h-full min-h-0 flex-col [container-type:size]">
			<Conversation className="min-h-0 flex-1">
				<ConversationContent className="gap-4 px-4 py-4 md:px-6">
					<MessageScrollerContent className="gap-4">
						{restoring && (
							<MessageScrollerItem messageId="restoring">
								<p
									role="status"
									className="flex items-center gap-2 text-muted-foreground text-sm"
								>
									<LoaderCircle
										className="size-4 animate-spin motion-reduce:animate-none"
										aria-hidden
									/>
									{t("agent.restoring")}
								</p>
							</MessageScrollerItem>
						)}
						{!lines.length && !restoring && !info && !draft.sources.length && (
							<MessageScrollerItem messageId="empty">
								<ConversationEmptyState className="min-h-[max(0px,80cqh-4rem)] p-4">
									<MessagesSquare
										aria-hidden
										className="size-10 text-muted-foreground"
									/>
									<h2 className="font-semibold text-xl tracking-tight">
										{t("agent.empty")}
									</h2>
									<p className="max-w-sm text-balance text-muted-foreground text-base">
										{t("agentDesign.empty")}
									</p>
								</ConversationEmptyState>
							</MessageScrollerItem>
						)}
						{lines.map((line) => (
							<MessageScrollerItem key={line.id} messageId={line.id}>
								<MobileChatLine line={line} />
								{line.details && <RunDetails activity={line.details} />}
							</MessageScrollerItem>
						))}
						{activity && (
							<MessageScrollerItem messageId="activity">
								{uncertain ? (
									<div className="grid gap-1 text-sm">
										<p role="status">{t("agentExtra.unknown")}</p>
										<div className="flex flex-wrap gap-2">
											<Button
												className="min-h-11"
												variant="outline"
												disabled={!connected}
												onClick={() => void recover()}
											>
												{t("agentDesign.check")}
											</Button>
											<Button
												className="min-h-11"
												variant="ghost"
												onClick={() => setConfirmation("leave")}
											>
												{t("agentExtra.leave")}
											</Button>
										</div>
									</div>
								) : (
									showProgress && (
										<p
											role="status"
											className="flex items-center gap-2 text-muted-foreground text-sm"
										>
											<LoaderCircle
												className="size-4 animate-spin motion-reduce:animate-none"
												aria-hidden
											/>
											{progress}
										</p>
									)
								)}
								<RunDetails activity={activity} />
								{retry && (
									<Button
										variant="outline"
										className="mt-2 min-h-11"
										onClick={() => {
											offerDraft(retry);
											clearRetry();
										}}
									>
										{t("agentExtra.retry")}
									</Button>
								)}
							</MessageScrollerItem>
						)}
					</MessageScrollerContent>
				</ConversationContent>
				<ConversationScrollButton className="bottom-3 size-11" />
			</Conversation>
			{pending.length > 0 && (
				<AgentReview
					pending={pending}
					active={active}
					disabled={!connected || responding || uncertain || stopping}
					respond={respond}
				/>
			)}
			{(info || draftError) && (
				<div
					role="status"
					className="flex shrink-0 items-center gap-2 px-4 pt-2 text-muted-foreground text-sm"
				>
					<span className="flex-1">
						{draftError ? t("agentExtra.draftFailed") : info}
					</span>
					{connected && (agentsFailed || restoreError) && (
						<Button
							className="min-h-11"
							variant="outline"
							disabled={agentsLoading || restoring}
							onClick={() =>
								agentsFailed
									? reloadAgents()
									: restoreError && void restore(restoreError)
							}
						>
							{t("agentExtra.refresh")}
						</Button>
					)}
				</div>
			)}
			<AgentComposer
				draft={draft}
				onChange={updateDraft}
				onSend={() => void send()}
				onStop={() => void stop()}
				sending={sending}
				canSend={canSend}
				canStop={connected && !stopping && !submitting && !uncertain}
				stopping={stopping}
			/>
			{active && incoming && (
				<DraftChoice
					draft={draft}
					incoming={incoming}
					onChoose={(value) => {
						updateDraft(value);
						setIncoming(null);
						if (draftRequest) onDraftConsumed();
					}}
				/>
			)}
			{confirmation && (
				<MobileSheet
					open={active}
					onOpenChange={(open) => !open && setConfirmation(null)}
					title={
						confirmation === "leave"
							? t("agentExtra.leavePrompt")
							: t("agentDesign.discardDraft")
					}
				>
					<Button
						variant="destructive"
						onClick={() => {
							if (confirmation === "discard") updateDraft(emptyDraft);
							clearSession();
							setConfirmation(null);
						}}
					>
						{confirmation === "leave"
							? t("agentExtra.leave")
							: t("agentExtra.newChat")}
					</Button>
					<Button variant="outline" onClick={() => setConfirmation(null)}>
						{t("connect.cancel")}
					</Button>
				</MobileSheet>
			)}
			<MobileAgentHistory
				open={Boolean(active && historyOpen && available && !busy)}
				agentId={selectedAgentId}
				currentSessionId={providerId}
				onOpenChange={onHistoryOpenChange}
				onPick={(target, targetTitle) => {
					onHistoryOpenChange(false);
					if (target !== providerId || restoreError)
						void restore(target, targetTitle);
				}}
				onDeleted={(target) => {
					deleteSessionDraft(target);
					if (target === providerId) clearSession();
				}}
			/>
		</section>
	);
}

function MobileChatLine({ line }: { line: ChatLine }) {
	const { t } = useTranslation("mobile");
	const [copied, setCopied] = useState(false);
	useEffect(() => {
		if (!copied) return;
		const timer = window.setTimeout(() => setCopied(false), 1800);
		return () => window.clearTimeout(timer);
	}, [copied]);
	if (!line.text) return null;
	const assistant = line.role === "assistant";
	return (
		<Message from={line.role} className={assistant ? "max-w-full" : undefined}>
			<MessageContent
				className={cn(
					"max-w-full text-base leading-6 [overflow-wrap:anywhere]",
					assistant ? "w-full" : "ml-auto",
				)}
			>
				{line.sources && <AgentSources sources={line.sources} />}
				<MessageResponse
					isAnimating={line.streaming}
					enableOpenUiBlocks={assistant}
				>
					{line.text}
				</MessageResponse>
				{assistant && !line.streaming && navigator.clipboard && (
					<Button
						size="icon"
						variant="ghost"
						className="size-11 rounded-full text-muted-foreground"
						aria-label={copied ? t("agentExtra.copied") : t("agentExtra.copy")}
						onClick={() =>
							void navigator.clipboard
								.writeText(line.text)
								.then(() => setCopied(true))
								.catch((error) => notifyError(errorText(error)))
						}
					>
						{copied ? <Check aria-hidden /> : <Copy aria-hidden />}
					</Button>
				)}
			</MessageContent>
		</Message>
	);
}
