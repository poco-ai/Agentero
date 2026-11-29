import type { TFunction } from "i18next";
import {
	Check,
	ChevronDown,
	CircleAlert,
	LoaderCircle,
	Square,
	Trash2,
	Wrench,
	X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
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
import { MobileBottomSheet } from "@/components/mobile/mobile-bottom-sheet";
import type {
	AcpDeleteSessionResult,
	AcpListSessionsResult,
	AgentAskUserRequest,
	AgentLine,
	AgentPermissionRequest,
	AgentStatusEvent,
	AgentToolItem,
	AgentTurnPhase,
	MobileAgentHandoff,
} from "@/components/mobile/types";
import { Button } from "@/components/ui/button";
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
	sessionId,
	onSessionId,
	historyOpen,
	onHistoryOpenChange,
	handoff,
	onClearHandoff,
}: {
	selectedAgentId: string | null;
	sessionId: string | null;
	onSessionId: (sessionId: string | null) => void;
	historyOpen: boolean;
	onHistoryOpenChange: (open: boolean) => void;
	handoff?: MobileAgentHandoff | null;
	onClearHandoff?: () => void;
}) {
	const { t } = useTranslation("mobile");
	const {
		lines,
		plan,
		sending,
		restoring,
		permission,
		askUser,
		phase,
		restore,
		send,
		stop,
		clearSession,
		respondToPermission,
		respondToAskUser,
	} = useMobileAgentChat({
		agentId: selectedAgentId,
		sessionId,
		onSessionId,
	});
	const streamingAssistant = [...lines]
		.reverse()
		.find((line) => line.role === "assistant" && line.streaming);
	const pendingLabel = phaseStatusLabel(phase, t);

	// Auto-send a handoff prompt when launched from Discover / Quick Action without an existing session
	const handledHandoffId = useRef<string | null>(null);
	useEffect(() => {
		if (!handoff || handledHandoffId.current === handoff.id) return;
		handledHandoffId.current = handoff.id;
		if (handoff.sessionId) {
			onSessionId(handoff.sessionId);
			return;
		}
		if (handoff.prompt) {
			void send(handoff.prompt);
			onClearHandoff?.();
		}
	}, [handoff, onClearHandoff, onSessionId, send]);

	const handleSubmit = (text: string) => {
		const trimmed = text.trim();
		if (!trimmed) return;
		if (
			handoff &&
			!handoff.sessionId &&
			(handoff.paperTitle || handoff.quote)
		) {
			const ctx: string[] = [];
			if (handoff.paperTitle) {
				ctx.push(
					`Paper: "${handoff.paperTitle}"${handoff.paperPath ? ` (${handoff.paperPath})` : ""}`,
				);
			}
			if (handoff.pageNumber) ctx.push(`Page: ${handoff.pageNumber}`);
			if (handoff.quote) ctx.push(`Quote:\n> ${handoff.quote}`);
			ctx.push(`Question: ${trimmed}`);
			onClearHandoff?.();
			void send(ctx.join("\n\n"));
			return;
		}
		void send(trimmed);
	};

	const activePlanCount = plan.filter((p) => p.status === "completed").length;

	return (
		<>
			<section className="flex h-full min-h-0 flex-col">
				{plan.length > 0 ? (
					<div className="shrink-0 border-b bg-muted/30 px-4 py-2 text-xs text-muted-foreground md:px-6">
						<span className="font-medium text-foreground">
							{t("agent.planProgress", {
								done: activePlanCount,
								total: plan.length,
							})}
						</span>
						{plan.find((p) => p.status === "in_progress") ? (
							<span className="ml-2 truncate">
								· {plan.find((p) => p.status === "in_progress")?.content}
							</span>
						) : null}
					</div>
				) : null}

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

				{handoff && !handoff.sessionId && handoff.paperTitle ? (
					<div className="flex shrink-0 items-center justify-between gap-2 border-t bg-muted/40 px-4 py-2 text-xs">
						<span className="min-w-0 flex-1 truncate text-muted-foreground">
							{handoff.paperTitle}
							{handoff.pageNumber ? ` · p. ${handoff.pageNumber}` : ""}
						</span>
						{onClearHandoff ? (
							<button
								type="button"
								onClick={onClearHandoff}
								className="rounded-full p-1 text-muted-foreground hover:text-foreground"
								aria-label={t("settings.closeMenu")}
							>
								<X className="size-3.5" />
							</button>
						) : null}
					</div>
				) : null}

				<PromptInput
					className="shrink-0 rounded-none border-0 border-t bg-muted/10 p-3 shadow-none md:px-6"
					inputGroupClassName="overflow-visible"
					onSubmit={({ text: value }) => handleSubmit(value)}
				>
					<PromptInputBody>
						<div className="flex w-full items-center gap-1 rounded-2xl border bg-background px-1.5 py-0.5">
							<PromptInputTextarea
								placeholder={t("agent.placeholder")}
								disabled={sending}
								rows={1}
								className="min-h-10 max-h-32 flex-1 resize-none border-0 bg-transparent px-2.5 py-2 text-base shadow-none focus-visible:ring-0 md:text-base"
							/>
							{sending ? (
								<Button
									type="button"
									size="icon-sm"
									variant="destructive"
									className="size-8 shrink-0 rounded-xl"
									aria-label={t("agent.stop")}
									onClick={stop}
								>
									<Square className="size-3 fill-current" />
								</Button>
							) : (
								<PromptInputSubmit
									status="ready"
									disabled={sending}
									className="shrink-0 rounded-xl"
								/>
							)}
						</div>
					</PromptInputBody>
				</PromptInput>
			</section>

			<MobilePermissionSheet
				permission={permission}
				onRespond={respondToPermission}
			/>
			<MobileAskUserSheet askUser={askUser} onRespond={respondToAskUser} />
			<MobileAgentHistorySheet
				open={historyOpen}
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
	const hasTools = Boolean(line.tools && line.tools.length > 0);
	const showThinking =
		line.role === "assistant" &&
		!line.text.trim() &&
		!hasTools &&
		line.streaming;
	return (
		<Message
			from={line.role}
			className={line.role === "assistant" ? "max-w-full" : undefined}
		>
			<MessageContent
				className={cn(
					"text-base leading-6",
					line.role === "user" && "rounded-2xl bg-muted px-3.5 py-2.5",
					line.role === "assistant" && "w-full max-w-full",
				)}
			>
				{hasTools ? (
					<div className="mb-2 space-y-1.5">
						{line.tools?.map((tool) => (
							<MobileToolCard key={tool.toolCallId} tool={tool} />
						))}
					</div>
				) : null}
				{showThinking ? (
					<Shimmer className="text-sm">{label ?? t("agent.thinking")}</Shimmer>
				) : line.text ? (
					<MessageResponse
						isAnimating={line.streaming}
						enableOpenUiBlocks={line.role === "assistant"}
					>
						{line.text}
					</MessageResponse>
				) : null}
			</MessageContent>
		</Message>
	);
}

function MobileToolCard({ tool }: { tool: AgentToolItem }) {
	const [expanded, setExpanded] = useState(false);
	const running = tool.status === "in_progress" || tool.status === "pending";
	const failed = tool.status === "failed";
	return (
		<div className="overflow-hidden rounded-xl border bg-muted/35 text-xs">
			<button
				type="button"
				disabled={!tool.content}
				onClick={() => setExpanded((open) => !open)}
				className="flex min-h-9 w-full items-center gap-2 px-3 py-1.5 text-left disabled:cursor-default"
			>
				{running ? (
					<LoaderCircle className="size-3.5 shrink-0 animate-spin text-primary" />
				) : failed ? (
					<CircleAlert className="size-3.5 shrink-0 text-destructive" />
				) : (
					<Check className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
				)}
				<Wrench className="size-3 shrink-0 text-muted-foreground" />
				<span className="min-w-0 flex-1 truncate font-medium">
					{tool.title}
				</span>
				{tool.content ? (
					<ChevronDown
						className={cn(
							"size-3.5 shrink-0 text-muted-foreground transition-transform",
							expanded && "rotate-180",
						)}
					/>
				) : null}
			</button>
			{expanded && tool.content ? (
				<pre className="max-h-40 overflow-auto border-t bg-background/60 p-2.5 font-mono text-[11px] leading-relaxed text-muted-foreground whitespace-pre-wrap">
					{tool.content}
				</pre>
			) : null}
		</div>
	);
}

function MobileAgentHistorySheet({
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
	const [result, setResult] = useState<AcpListSessionsResult | null>(null);
	const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
	const [deleting, setDeleting] = useState(false);
	const hiddenIds = useRef(new Set<string>());

	useEffect(() => {
		if (!open) return;
		let active = true;
		setLoading(true);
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
			.catch(() => active && setResult({ sessions: [], supported: false }))
			.finally(() => active && setLoading(false));
		return () => {
			active = false;
		};
	}, [agentId, open]);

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
		<MobileBottomSheet
			open={open}
			onClose={onClose}
			title={t("agent.history")}
			closeLabel={t("settings.closeMenu")}
		>
			<div className="px-4 py-2">
				{loading ? (
					<div className="grid place-items-center py-8">
						<LoaderCircle className="size-5 animate-spin text-muted-foreground" />
					</div>
				) : result && !result.supported ? (
					<p className="py-6 text-center text-muted-foreground text-sm">
						{t("agent.historyUnsupported")}
					</p>
				) : result && result.sessions.length === 0 ? (
					<p className="py-6 text-center text-muted-foreground text-sm">
						{t("agent.historyEmpty")}
					</p>
				) : (
					<ul className="divide-y">
						{result?.sessions.map((session) => (
							<li key={session.sessionId}>
								<div className="flex items-stretch">
									<button
										type="button"
										className="flex min-w-0 flex-1 flex-col gap-0.5 py-3 text-left transition-colors active:opacity-70"
										onClick={() => onPick(session.sessionId)}
									>
										<span className="line-clamp-2 font-medium text-sm">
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
											"my-auto flex size-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-destructive/10 hover:text-destructive",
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
									<div className="flex justify-end pb-3">
										<div className="flex items-center gap-2 rounded-xl bg-muted/50 px-3 py-2">
											<span className="font-medium text-xs">
												{t("agent.historyDeleteTitle")}
											</span>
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
								) : null}
							</li>
						))}
					</ul>
				)}
			</div>
		</MobileBottomSheet>
	);
}

function MobilePermissionSheet({
	permission,
	onRespond,
}: {
	permission: AgentPermissionRequest | null;
	onRespond: (optionId: string | null) => void;
}) {
	const { t } = useTranslation("agent");
	return (
		<MobileBottomSheet
			open={permission !== null}
			onClose={() => onRespond(null)}
			title={t("permission.title")}
			subtitle={permission?.title}
			footer={
				permission ? (
					<div className="flex flex-col gap-2">
						{permission.options.map((option) => (
							<Button
								key={option.optionId}
								size="lg"
								className="h-11 w-full rounded-xl"
								variant={
									option.kind.startsWith("allow") ? "default" : "outline"
								}
								onClick={() => onRespond(option.optionId)}
							>
								{option.name || option.kind}
							</Button>
						))}
						<Button
							size="lg"
							variant="ghost"
							className="h-11 w-full rounded-xl"
							onClick={() => onRespond(null)}
						>
							{t("permission.deny")}
						</Button>
					</div>
				) : undefined
			}
		>
			{permission ? (
				<div className="space-y-3 px-4 py-4">
					{permission.host ? (
						<p className="text-xs text-muted-foreground">
							{t("permission.remoteHost", { host: permission.host })}
						</p>
					) : null}
					{permission.paths.length > 0 ? (
						<div className="space-y-1.5">
							{permission.paths.map((path) => (
								<code
									key={path}
									className="block truncate rounded-lg bg-muted px-3 py-2 text-xs"
									title={path}
								>
									{path}
								</code>
							))}
						</div>
					) : null}
				</div>
			) : null}
		</MobileBottomSheet>
	);
}

function MobileAskUserSheet({
	askUser,
	onRespond,
}: {
	askUser: AgentAskUserRequest | null;
	onRespond: (answers: Record<string, string> | null) => void;
}) {
	const { t } = useTranslation("mobile");
	const [answers, setAnswers] = useState<Record<string, string>>({});
	const requestId = askUser?.requestId ?? null;

	useEffect(() => {
		if (requestId) setAnswers({});
	}, [requestId]);

	return (
		<MobileBottomSheet
			open={askUser !== null}
			onClose={() => onRespond(null)}
			title={t("agent.askUserTitle")}
			footer={
				askUser ? (
					<div className="flex gap-2">
						<Button
							type="button"
							variant="outline"
							className="h-11 flex-1 rounded-xl"
							onClick={() => onRespond(null)}
						>
							{t("connect.cancel")}
						</Button>
						<Button
							type="button"
							className="h-11 flex-1 rounded-xl"
							onClick={() => onRespond(answers)}
						>
							{t("agent.submitAnswer")}
						</Button>
					</div>
				) : undefined
			}
		>
			{askUser ? (
				<div className="space-y-4 px-4 py-4">
					{askUser.questions.map((q) => {
						const current = answers[q.question] ?? "";
						return (
							<div key={q.question} className="space-y-2">
								<p className="font-medium text-sm">{q.question}</p>
								{q.options.length > 0 ? (
									<div className="flex flex-col gap-1.5">
										{q.options.map((opt) => {
											const selected = current === opt.label;
											return (
												<button
													key={opt.label}
													type="button"
													onClick={() =>
														setAnswers((prev) => ({
															...prev,
															[q.question]: opt.label,
														}))
													}
													className={cn(
														"rounded-xl border px-3 py-2.5 text-left transition-colors active:scale-[0.99]",
														selected
															? "border-primary bg-primary/10 text-foreground"
															: "bg-background hover:bg-muted/50",
													)}
												>
													<div className="font-medium text-sm">{opt.label}</div>
													{opt.description ? (
														<div className="mt-0.5 text-muted-foreground text-xs">
															{opt.description}
														</div>
													) : null}
												</button>
											);
										})}
									</div>
								) : null}
							</div>
						);
					})}
				</div>
			) : null}
		</MobileBottomSheet>
	);
}
