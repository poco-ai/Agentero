import { ArrowUpRight, Send, Sparkles, Square } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	Message,
	MessageContent,
	MessageResponse,
} from "@/components/agent/message";
import {
	appendAssistantLine,
	appendStreamChunk,
	appendUserLine,
	completeStream,
} from "@/components/mobile/chat-lines";
import { MobileBottomSheet } from "@/components/mobile/mobile-bottom-sheet";
import type {
	AgentFailedEvent,
	AgentLine,
	AgentResultEvent,
	AgentStreamEvent,
	MobileAgentHandoff,
} from "@/components/mobile/types";
import { Button } from "@/components/ui/button";
import { Shimmer } from "@/components/ui/shimmer";
import { bridgeRpc, listenBridgeEvent } from "@/lib/bridge/client";
import { toSafeDisposer } from "@/lib/core/tauri-events";
import { cn } from "@/lib/core/utils";

export function MobilePdfAskSheet({
	open,
	paperTitle,
	paperPath,
	pageNumber,
	quote,
	selectedAgentId,
	connected,
	onClose,
	onContinueInAgent,
}: {
	open: boolean;
	paperTitle: string;
	paperPath?: string | null;
	pageNumber?: number;
	quote?: string | null;
	selectedAgentId: string | null;
	connected: boolean;
	onClose: () => void;
	onContinueInAgent?: (handoff: MobileAgentHandoff) => void;
}) {
	const { t } = useTranslation("mobile");
	const [lines, setLines] = useState<AgentLine[]>([]);
	const [input, setInput] = useState("");
	const [sending, setSending] = useState(false);
	const sessionRef = useRef<string | null>(null);
	const contextSeededRef = useRef(false);
	const scrollRef = useRef<HTMLDivElement>(null);

	// Reset local sheet conversation when opening for a new quote / context
	const contextKey = `${paperPath ?? ""}::${quote ?? ""}`;
	const lastContextKeyRef = useRef(contextKey);
	useEffect(() => {
		if (!open) return;
		if (lastContextKeyRef.current !== contextKey || lines.length === 0) {
			lastContextKeyRef.current = contextKey;
			setLines([]);
			setInput("");
			setSending(false);
			sessionRef.current = null;
			contextSeededRef.current = false;
		}
	}, [contextKey, lines.length, open]);

	// Auto-scroll when streaming
	const lastLineLen = lines.at(-1)?.text.length ?? 0;
	useEffect(() => {
		const el = scrollRef.current;
		if (!el || (lines.length === 0 && lastLineLen === 0)) return;
		el.scrollTop = el.scrollHeight;
	}, [lastLineLen, lines.length]);

	useEffect(() => {
		if (!open) return;
		let active = true;
		const unlisten = [
			toSafeDisposer(
				listenBridgeEvent<AgentStreamEvent>("agent:stream", (event) => {
					if (!active || event.sessionId !== sessionRef.current) return;
					setLines((current) => appendStreamChunk(current, event.chunk));
				}),
			),
			toSafeDisposer(
				listenBridgeEvent<AgentResultEvent>("agent:completed", (event) => {
					if (!active || event.sessionId !== sessionRef.current) return;
					setSending(false);
					setLines((current) => completeStream(current, event.content));
				}),
			),
			toSafeDisposer(
				listenBridgeEvent<AgentFailedEvent>("agent:failed", (event) => {
					if (!active || event.sessionId !== sessionRef.current) return;
					setSending(false);
					setLines((current) =>
						appendAssistantLine(current, event.error || t("agent.failed")),
					);
				}),
			),
		];
		return () => {
			active = false;
			for (const off of unlisten) off();
		};
	}, [open, t]);

	const sendQuestion = useCallback(
		async (question: string) => {
			const trimmed = question.trim();
			if (!trimmed || sending || !connected) return;
			setInput("");
			setLines((prev) => appendUserLine(prev, trimmed));
			setSending(true);

			// Seed paper & quote context on the first turn of this sheet session.
			let fullPrompt = trimmed;
			if (!contextSeededRef.current) {
				const parts: string[] = [
					`Paper: "${paperTitle}"${paperPath ? ` (${paperPath})` : ""}`,
				];
				if (pageNumber) parts.push(`Page: ${pageNumber}`);
				if (quote?.trim()) parts.push(`Selected quote:\n> ${quote.trim()}`);
				parts.push(`Question: ${trimmed}`);
				fullPrompt = parts.join("\n\n");
				contextSeededRef.current = true;
			}

			try {
				const accepted = await bridgeRpc<{ sessionId: string }>(
					"agent_run_once",
					{
						agentId: selectedAgentId ?? undefined,
						sessionId: sessionRef.current ?? undefined,
						prompt: fullPrompt,
						permissionMode: "ask",
					},
				);
				sessionRef.current = accepted.sessionId;
			} catch (error) {
				setSending(false);
				setLines((current) =>
					appendAssistantLine(
						current,
						error instanceof Error ? error.message : t("agent.failed"),
					),
				);
			}
		},
		[
			connected,
			pageNumber,
			paperPath,
			paperTitle,
			quote,
			selectedAgentId,
			sending,
			t,
		],
	);

	const stopRun = useCallback(() => {
		const sid = sessionRef.current;
		setSending(false);
		if (sid) {
			void bridgeRpc("agent_cancel_run", { sessionId: sid }).catch(
				() => undefined,
			);
		}
	}, []);

	const quickPrompts = quote?.trim()
		? [
				t("reader.quickAsk.explainQuote"),
				t("reader.quickAsk.simplifyQuote"),
				t("reader.quickAsk.keyTakeaway"),
			]
		: [
				t("reader.quickAsk.summarizePaper"),
				t("reader.quickAsk.explainPage"),
				t("reader.quickAsk.methodology"),
			];

	const streamingAssistant = [...lines]
		.reverse()
		.find((line) => line.role === "assistant" && line.streaming);

	return (
		<MobileBottomSheet
			open={open}
			onClose={onClose}
			title={
				<span className="inline-flex items-center gap-2">
					<Sparkles className="size-4 text-primary" />
					{t("reader.askTitle")}
				</span>
			}
			subtitle={
				pageNumber
					? `${paperTitle} · ${t("reader.pageLabel", { page: pageNumber })}`
					: paperTitle
			}
			headerAction={
				onContinueInAgent ? (
					<Button
						type="button"
						variant="ghost"
						size="sm"
						className="h-8 gap-1 rounded-full px-2.5 text-xs"
						onClick={() => {
							onContinueInAgent({
								id: String(Date.now()),
								paperTitle,
								paperPath,
								pageNumber,
								quote: quote ?? undefined,
								sessionId: sessionRef.current,
							});
							onClose();
						}}
					>
						<span>{t("reader.continueInAgent")}</span>
						<ArrowUpRight className="size-3.5" />
					</Button>
				) : null
			}
			closeLabel={t("settings.closeMenu")}
			heightClassName="h-[80dvh] max-h-[85dvh]"
			footer={
				<form
					className="flex items-center gap-2"
					onSubmit={(event) => {
						event.preventDefault();
						void sendQuestion(input);
					}}
				>
					<input
						type="text"
						value={input}
						onChange={(event) => setInput(event.target.value)}
						placeholder={
							connected ? t("reader.askPlaceholder") : t("settings.offline")
						}
						disabled={sending || !connected}
						className="h-10 min-w-0 flex-1 rounded-xl border bg-muted/40 px-3.5 text-base outline-none focus:border-primary/50 focus:bg-background md:text-sm"
					/>
					{sending ? (
						<Button
							type="button"
							size="icon"
							variant="destructive"
							className="size-10 shrink-0 rounded-xl"
							aria-label={t("agent.stop")}
							onClick={stopRun}
						>
							<Square className="size-3.5 fill-current" />
						</Button>
					) : (
						<Button
							type="submit"
							size="icon"
							disabled={!input.trim() || !connected}
							className="size-10 shrink-0 rounded-xl"
							aria-label={t("agent.send")}
						>
							<Send className="size-4" />
						</Button>
					)}
				</form>
			}
		>
			<div ref={scrollRef} className="space-y-4 px-4 py-4">
				{quote?.trim() ? (
					<blockquote className="rounded-xl border-l-2 border-primary/70 bg-muted/40 px-3 py-2 text-muted-foreground text-xs leading-relaxed">
						{quote.trim()}
					</blockquote>
				) : null}

				{lines.length === 0 ? (
					<div className="space-y-2.5 pt-2">
						<p className="font-medium text-muted-foreground text-xs">
							{t("reader.quickAsk.title")}
						</p>
						<div className="flex flex-wrap gap-2">
							{quickPrompts.map((prompt) => (
								<button
									key={prompt}
									type="button"
									disabled={!connected}
									onClick={() => void sendQuestion(prompt)}
									className="rounded-full border bg-muted/40 px-3.5 py-2 text-left text-sm transition-all duration-100 active:scale-[0.97] hover:bg-muted disabled:opacity-50"
								>
									{prompt}
								</button>
							))}
						</div>
					</div>
				) : (
					<div className="space-y-4">
						{lines.map((line) => (
							<Message
								key={line.id}
								from={line.role}
								className={line.role === "assistant" ? "max-w-full" : undefined}
							>
								<MessageContent
									className={cn(
										"text-[15px] leading-6",
										line.role === "user" && "rounded-xl bg-muted px-3 py-2",
										line.role === "assistant" && "w-full max-w-full",
									)}
								>
									<MessageResponse isAnimating={line.streaming}>
										{line.text}
									</MessageResponse>
								</MessageContent>
							</Message>
						))}
						{sending && !streamingAssistant ? (
							<Message from="assistant" className="max-w-full">
								<MessageContent className="text-sm">
									<Shimmer>{t("agent.thinking")}</Shimmer>
								</MessageContent>
							</Message>
						) : null}
					</div>
				)}
			</div>
		</MobileBottomSheet>
	);
}
