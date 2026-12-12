import type { TFunction } from "i18next";
import { Copy, LoaderCircle, Plus, Square, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
	PromptInput,
	PromptInputBody,
	PromptInputSubmit,
	PromptInputTextarea,
} from "@/components/agent/composer/prompt-input";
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
import { useMobileAgentChat } from "@/components/mobile/hooks/use-mobile-agent-chat";
import type {
	AcpDeleteSessionResult,
	AcpListSessionsResult,
	AgentLine,
	AgentStatusEvent,
	AgentTurnPhase,
} from "@/components/mobile/types";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import {
	MessageScrollerContent,
	MessageScrollerItem,
} from "@/components/ui/message-scroller";
import { Shimmer } from "@/components/ui/shimmer";
import { displayHistoryTitle } from "@/lib/agent/prompt-display";
import { bridgeRpc } from "@/lib/bridge/client";
import { errorText } from "@/lib/core/error";
import { notifyError } from "@/lib/core/notify";
import { cn } from "@/lib/core/utils";
import { agentStorage } from "./agent-storage";
import { AgentReview, RunDetails } from "./mobile-agent-activity";

const phaseLabelKey: Record<
	AgentTurnPhase,
	"agent.starting" | "agent.waitingModel" | "agent.reconnecting"
> = {
	starting: "agent.starting",
	"waiting-model": "agent.waitingModel",
	reconnecting: "agent.reconnecting",
};

/** Backend loading phase → status text; null falls back to the thinking label. */
function phaseStatusLabel(
	phase: AgentStatusEvent | null,
	t: TFunction<"mobile", undefined>,
): string | null {
	if (!phase) return null;
	const base = t(phaseLabelKey[phase.phase]);
	const detail = phase.detail?.trim();
	return detail ? `${base} ${detail}` : base;
}

export function MobileAgentPage({
	selectedAgentId,
	scope,
	active,
	connected,
	draftRequest,
	onDraftConsumed,
	onPendingChange,
	onBusyChange,
	sessionId,
	onSessionId,
	historyOpen,
	onHistoryOpenChange,
}: {
	selectedAgentId: string | null;
	scope: string;
	active: boolean;
	connected: boolean;
	draftRequest: { id: number; prompt: string } | null;
	onDraftConsumed: () => void;
	onPendingChange: (count: number) => void;
	onBusyChange: (busy: boolean) => void;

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
	} = useMobileAgentChat({
		agentId: selectedAgentId,
		scope,
		connected,
		sessionId,
		onSessionId,
	});
	const streamingAssistant = [...lines]
		.reverse()
		.find((line) => line.role === "assistant" && line.streaming);
	const pendingLabel = phaseStatusLabel(phase, t);
	const storage = useMemo(() => agentStorage(scope), [scope]);
	const [draft, setDraft] = useState(() => storage.read("draft") ?? "");
	const [draftError, setDraftError] = useState(false);
	const [reviewing, setReviewing] = useState(false);
	const consumed = useRef<number | null>(null);
	const canSend = Boolean(
		connected &&
			selectedAgentId &&
			draft.trim() &&
			!restoring &&
			!sending &&
			!restoreError &&
			!noSession,
	);
	const busy = sending || restoring;
	useEffect(() => onBusyChange(busy), [busy, onBusyChange]);
	useEffect(
		() => onPendingChange(pending.length),
		[onPendingChange, pending.length],
	);
	useEffect(() => {
		if (!pending.length) setReviewing(false);
	}, [pending.length]);
	useEffect(() => {
		if (!draftRequest || consumed.current === draftRequest.id) return;
		consumed.current = draftRequest.id;
		setDraft((prev) =>
			[prev, draftRequest.prompt].filter(Boolean).join("\n\n"),
		);
		onDraftConsumed();
	}, [draftRequest, onDraftConsumed]);
	useEffect(() => {
		setDraftError(!storage.save("draft", draft));
	}, [storage, draft]);
	const info = !connected
		? t("agentExtra.offline")
		: uncertain
			? t("agentExtra.unknown")
			: restoreError
				? t("agentExtra.restoreFailed")
				: noSession
					? t("agentExtra.noSession")
					: !selectedAgentId
						? t("agentExtra.missing")
						: null;

	return (
		<>
			<section className="flex h-full min-h-0 flex-col">
				<div className="flex shrink-0 items-center justify-end gap-2 px-3 py-1">
					{pending.length > 0 && (
						<Button
							size="sm"
							disabled={!connected || uncertain}
							onClick={() => setReviewing(true)}
						>
							{t("agentExtra.pending", { count: pending.length })}
						</Button>
					)}
					{uncertain ? (
						<Button
							size="sm"
							variant="outline"
							onClick={() => {
								if (window.confirm(t("agentExtra.leavePrompt"))) clearSession();
							}}
						>
							{t("agentExtra.leave")}
						</Button>
					) : (
						<Button
							size="sm"
							variant="ghost"
							disabled={busy}
							onClick={clearSession}
						>
							<Plus aria-hidden />
							{t("agentExtra.newChat")}
						</Button>
					)}
				</div>
				<Conversation className="min-h-0 flex-1">
					<ConversationContent className="gap-5 px-4 py-5 md:px-6">
						<MessageScrollerContent className="gap-5">
							{restoring ? (
								<MessageScrollerItem messageId="restoring">
									<p className="mb-3 flex items-center gap-2 text-muted-foreground text-sm">
										<LoaderCircle className="size-4 animate-spin" />
										{t("agent.restoring")}
									</p>
								</MessageScrollerItem>
							) : null}
							{lines.length === 0 && !restoring ? (
								<MessageScrollerItem messageId="empty">
									<ConversationEmptyState
										className="min-h-0 flex-1 p-4 text-base"
										title={t("agent.empty")}
									/>
								</MessageScrollerItem>
							) : (
								<>
									{lines.map((line) => (
										<MessageScrollerItem key={line.id} messageId={line.id}>
											<MobileChatLine
												line={line}
												label={
													line === streamingAssistant ? pendingLabel : null
												}
											/>
										</MessageScrollerItem>
									))}
									{sending && !streamingAssistant ? (
										<MessageScrollerItem messageId="pending">
											<Message from="assistant" className="max-w-full">
												<MessageContent className="text-base leading-6">
													<Shimmer className="text-sm">
														{pendingLabel ?? t("agent.thinking")}
													</Shimmer>
												</MessageContent>
											</Message>
										</MessageScrollerItem>
									) : null}
								</>
							)}
						</MessageScrollerContent>
					</ConversationContent>
					<ConversationScrollButton className="bottom-3 size-8 shadow-raised" />
				</Conversation>
				{activity &&
				(activity.usage ||
					activity.tools.length ||
					activity.plan ||
					activity.files?.length) ? (
					<RunDetails activity={activity} />
				) : null}
				{retry && (
					<Button
						variant="ghost"
						size="sm"
						onClick={() =>
							setDraft((prev) => [prev, retry].filter(Boolean).join("\n\n"))
						}
					>
						{t("agentExtra.retry")}
					</Button>
				)}
				{(info || draftError) && (
					<div
						role="status"
						className="flex shrink-0 items-center gap-2 px-4 py-2 text-muted-foreground text-sm"
					>
						<span className="flex-1">
							{draftError ? t("agentExtra.draftFailed") : info}
						</span>
						{connected && (restoreError || uncertain) && (
							<Button
								variant="outline"
								size="sm"
								onClick={() =>
									void (restoreError ? restore(restoreError) : recover())
								}
							>
								{t("agentExtra.refresh")}
							</Button>
						)}
					</div>
				)}
				<PromptInput
					attachmentsEnabled={false}
					className="shrink-0 rounded-none border-0 border-t bg-muted/10 p-3.5 shadow-none md:px-6"
					inputGroupClassName="overflow-visible"
					onSubmit={async () => {
						if (canSend && (await send(draft)))
							setDraft((prev) => (prev === draft ? "" : prev));
					}}
				>
					<PromptInputBody>
						<div className="flex w-full items-center gap-1 rounded-xl border bg-background px-1.5 py-0.5">
							<PromptInputTextarea
								placeholder={t("agent.placeholder")}
								value={draft}
								onChange={(e) => setDraft(e.target.value)}
								rows={1}
								className="min-h-10 max-h-32 flex-1 resize-none border-0 bg-transparent px-2 py-2 text-base shadow-none focus-visible:ring-0 md:text-base"
							/>
							{sending ? (
								<Button
									type="button"
									size="sm"
									variant="secondary"
									disabled={stopping || !connected || submitting || uncertain}
									onClick={() => void stop()}
								>
									<Square aria-hidden />
									{stopping ? t("agentExtra.stopping") : t("agentExtra.stop")}
								</Button>
							) : (
								<PromptInputSubmit
									status="ready"
									disabled={!canSend}
									className="shrink-0"
								/>
							)}
						</div>
					</PromptInputBody>
				</PromptInput>
			</section>
			{pending[0] && reviewing && active ? (
				<AgentReview
					key={pending[0].requestId}
					input={pending[0]}
					disabled={!connected || responding || uncertain || stopping}
					respond={respond}
					onClose={() => setReviewing(false)}
				/>
			) : null}
			<MobileAgentHistoryDialog
				open={active && historyOpen && !busy}
				agentId={selectedAgentId}
				currentSessionId={sessionId}
				onClose={() => onHistoryOpenChange(false)}
				onPick={(target) => {
					onHistoryOpenChange(false);
					void restore(target);
				}}
				onCurrentDeleted={clearSession}
			/>
		</>
	);
}

function MobileChatLine({
	line,
	label = null,
}: {
	line: AgentLine;
	/** Phase-aware status text for the streaming placeholder. */
	label?: string | null;
}) {
	const { t } = useTranslation("mobile");
	const showThinking =
		line.role === "assistant" && !line.text.trim() && line.streaming;
	return (
		<Message
			from={line.role}
			className={line.role === "assistant" ? "max-w-full" : undefined}
		>
			<MessageContent
				className={cn(
					"text-base leading-6",
					line.role === "user" && "ml-auto max-w-full [overflow-wrap:anywhere]",
					line.role === "assistant" && "w-full max-w-full",
				)}
			>
				{showThinking ? (
					<Shimmer className="text-sm">{label ?? t("agent.thinking")}</Shimmer>
				) : (
					<MessageResponse
						isAnimating={line.streaming}
						enableOpenUiBlocks={line.role === "assistant"}
					>
						{line.text}
					</MessageResponse>
				)}
				{line.role === "assistant" &&
				!line.streaming &&
				line.text &&
				navigator.clipboard ? (
					<Button
						size="icon-sm"
						variant="ghost"
						aria-label={t("agentExtra.copy")}
						onClick={() =>
							void navigator.clipboard
								.writeText(line.text)
								.then(() => toast.success(t("agentExtra.copied")))
								.catch((error) => notifyError(errorText(error)))
						}
					>
						<Copy />
					</Button>
				) : null}
			</MessageContent>
		</Message>
	);
}

function MobileAgentHistoryDialog({
	open,
	agentId,
	currentSessionId,
	onClose,
	onPick,
	onCurrentDeleted,
}: {
	open: boolean;
	agentId: string | null;
	currentSessionId: string | null;
	onClose: () => void;
	onPick: (sessionId: string) => void;
	onCurrentDeleted: () => void;
}) {
	const { t } = useTranslation(["mobile", "common"]);
	const [loading, setLoading] = useState(false);
	const [failed, setFailed] = useState(false);
	const [reload, setReload] = useState(false);
	const [result, setResult] = useState<AcpListSessionsResult | null>(null);
	const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
	const [deleting, setDeleting] = useState(false);
	const hiddenIds = useRef(new Set<string>());

	useEffect(() => {
		if (!open) return;
		if (reload) {
			setReload(false);
			return;
		}
		let active = true;
		setLoading(true);
		setFailed(false);
		setDeleteTarget(null);
		setResult(null);
		void bridgeRpc<AcpListSessionsResult>("agent_list_sessions", {
			agentId: agentId ?? undefined,
		})
			.then((next) => {
				if (!active) return;
				setResult({
					...next,
					sessions: next.sessions.filter(
						(session) => !hiddenIds.current.has(session.sessionId),
					),
				});
			})
			.catch(() => active && setFailed(true))
			.finally(() => active && setLoading(false));
		return () => {
			active = false;
		};
	}, [agentId, open, reload]);

	const confirmDelete = async () => {
		if (!deleteTarget || deleting) return;
		setDeleting(true);
		try {
			const deleted = await bridgeRpc<AcpDeleteSessionResult>(
				"agent_delete_session",
				{
					agentId: agentId ?? undefined,
					sessionId: deleteTarget,
				},
			);
			const removedId = deleteTarget;
			hiddenIds.current.add(removedId);
			setResult((current) =>
				current
					? {
							...current,
							sessions: current.sessions.filter(
								(session) => session.sessionId !== removedId,
							),
						}
					: current,
			);
			setDeleteTarget(null);
			if (removedId === currentSessionId) onCurrentDeleted();
			if (deleted.agentError) {
				notifyError(t("agent.historyDeleteAgentFailed"), {
					description: deleted.agentError,
				});
			}
		} catch (error) {
			notifyError(errorText(error) || t("agent.historyDeleteFailed"));
		} finally {
			setDeleting(false);
		}
	};

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!next) onClose();
			}}
		>
			<DialogContent className="max-w-md rounded-lg">
				<DialogHeader>
					<DialogTitle>{t("agent.history")}</DialogTitle>
				</DialogHeader>
				{loading ? (
					<div className="grid place-items-center py-6">
						<LoaderCircle className="size-5 animate-spin text-muted-foreground" />
					</div>
				) : failed ? (
					<div className="grid gap-2 text-sm">
						{t("agentExtra.historyFailed")}
						<Button variant="outline" onClick={() => setReload(true)}>
							{t("agentExtra.refresh")}
						</Button>
					</div>
				) : result && !result.supported ? (
					<p className="py-2 text-muted-foreground text-sm">
						{t("agent.historyUnsupported")}
					</p>
				) : result && result.sessions.length === 0 ? (
					<p className="py-2 text-muted-foreground text-sm">
						{t("agent.historyEmpty")}
					</p>
				) : (
					<ul className="agentero-scroll max-h-80 divide-y">
						{result?.sessions.map((session) => (
							<li key={session.sessionId}>
								<div className="flex items-stretch">
									<button
										type="button"
										className="flex min-w-0 flex-1 flex-col gap-0.5 px-1 py-3 text-left"
										onClick={() => onPick(session.sessionId)}
									>
										<span className="line-clamp-2 text-sm">
											{displayHistoryTitle(
												session.title ?? "",
												session.sessionId.slice(0, 8),
											)}
										</span>
										{session.updatedAt ? (
											<span className="text-muted-foreground text-xs">
												{session.updatedAt}
											</span>
										) : null}
									</button>
									<button
										type="button"
										className={cn(
											"my-auto mr-1 flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive",
											deleteTarget === session.sessionId &&
												"bg-destructive/10 text-destructive",
										)}
										aria-label={t("agent.historyDelete")}
										aria-expanded={deleteTarget === session.sessionId}
										disabled={deleting}
										onClick={() =>
											setDeleteTarget((current) =>
												current === session.sessionId
													? null
													: session.sessionId,
											)
										}
									>
										<Trash2 className="size-4" aria-hidden />
									</button>
								</div>
								{deleteTarget === session.sessionId ? (
									<div className="flex justify-end px-1 pb-2">
										<div className="flex w-44 flex-col gap-2 rounded-lg bg-muted/40 p-2.5">
											<p className="font-medium text-sm leading-snug">
												{t("agent.historyDeleteTitle")}
											</p>
											<div className="flex justify-end gap-1">
												<Button
													type="button"
													size="xs"
													variant="ghost"
													disabled={deleting}
													onClick={() => setDeleteTarget(null)}
												>
													{t("common:cancel")}
												</Button>
												<Button
													type="button"
													size="xs"
													variant="destructive"
													disabled={deleting}
													onClick={() => void confirmDelete()}
												>
													{t("agent.historyDelete")}
												</Button>
											</div>
										</div>
									</div>
								) : null}
							</li>
						))}
					</ul>
				)}
			</DialogContent>
		</Dialog>
	);
}
