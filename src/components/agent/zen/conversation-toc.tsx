import type { Virtualizer } from "@tanstack/react-virtual";
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useConversationViewport } from "@/components/agent/conversation";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { agentTextFromParts, type ChatLine } from "@/lib/agent/chat-state";
import { cn } from "@/lib/core/utils";

export function ConversationToc({
	lines,
	virtualized,
	rowVirtualizer,
}: {
	lines: ChatLine[];
	virtualized: boolean;
	rowVirtualizer: Virtualizer<HTMLDivElement, Element>;
}) {
	const { t } = useTranslation("agent");
	const viewport = useConversationViewport();
	const [host, setHost] = useState<HTMLElement | null>(null);
	const [visible, setVisible] = useState<number[]>([]);
	const [hovered, setHovered] = useState<number | null>(null);
	const turns = useMemo(() => {
		const result: {
			index: number;
			id: string;
			question: string;
			answer: string;
		}[] = [];
		for (const [index, line] of lines.entries()) {
			if (line.kind === "user")
				result.push({ index, id: line.id, question: line.text, answer: "" });
			else if (line.kind === "agent" && result.length)
				result[result.length - 1].answer +=
					`${agentTextFromParts(line.parts)}\n`;
		}
		return result;
	}, [lines]);
	useEffect(() => {
		const element = viewport.current;
		if (!element || turns.length <= 2) return;
		setHost(element.closest<HTMLElement>("[data-agent-panel]"));
		const update = () => {
			const bounds = element.getBoundingClientRect();
			const indices = Array.from(
				element.querySelectorAll<HTMLElement>("[data-toc-row]"),
			)
				.filter((row) => {
					const rect = row.getBoundingClientRect();
					return rect.bottom > bounds.top && rect.top < bounds.bottom;
				})
				.map((row) => Number(row.dataset.tocRow));
			const nextVisible = turns
				.filter((turn, index) =>
					indices.some(
						(row) =>
							row >= turn.index &&
							row < (turns[index + 1]?.index ?? lines.length),
					),
				)
				.map((turn) => turn.index);
			setVisible((previous) =>
				previous.length === nextVisible.length &&
				previous.every((value, index) => value === nextVisible[index])
					? previous
					: nextVisible,
			);
		};
		update();
		element.addEventListener("scroll", update, { passive: true });
		const observer = new ResizeObserver(update);
		observer.observe(element);
		if (element.firstElementChild) observer.observe(element.firstElementChild);
		const mutations = new MutationObserver(update);
		if (virtualized)
			mutations.observe(element, { childList: true, subtree: true });
		return () => {
			element.removeEventListener("scroll", update);
			observer.disconnect();
			mutations.disconnect();
		};
	}, [viewport, turns, lines.length, virtualized]);
	if (!host || turns.length <= 2) return null;
	return createPortal(
		<nav
			aria-label={t("conversationToc.label")}
			className="absolute top-[40%] left-4 z-20 max-h-[70%] -translate-y-1/2 overflow-y-auto [scrollbar-width:none]"
			onPointerLeave={() => setHovered(null)}
			onBlur={(event) => {
				if (!event.currentTarget.contains(event.relatedTarget))
					setHovered(null);
			}}
		>
			<TooltipProvider delayDuration={100}>
				{turns.map((turn, index) => (
					<Tooltip key={turn.id}>
						<TooltipTrigger asChild>
							<button
								type="button"
								aria-label={
									turn.question.trim() ||
									t("conversationToc.turn", { number: index + 1 })
								}
								className="group flex h-3 w-9 items-center rounded focus-visible:outline-2 focus-visible:outline-ring"
								onPointerEnter={() => setHovered(index)}
								onFocus={() => setHovered(index)}
								onClick={() => {
									if (virtualized)
										rowVirtualizer.scrollToIndex(turn.index, {
											align: "start",
										});
									else
										viewport.current
											?.querySelector<HTMLElement>(
												`[data-toc-row="${turn.index}"]`,
											)
											?.scrollIntoView({ block: "start" });
								}}
							>
								<span
									className={cn(
										"h-0.5 rounded-full bg-foreground/20 transition-[width,background-color] duration-200 ease-out group-hover:bg-foreground group-focus-visible:bg-foreground motion-reduce:transition-none",
										visible.includes(turn.index) && "bg-foreground/50",
									)}
									style={{
										width: `${hovered === null ? 8 : 8 + Math.max(0, 3 - Math.abs(index - hovered)) * 8}px`,
									}}
								/>
							</button>
						</TooltipTrigger>
						<TooltipContent
							hideArrow
							side="right"
							sideOffset={6}
							className="block w-72 max-w-[min(18rem,70vw)] border border-border bg-popover text-popover-foreground shadow-overlay"
						>
							<div className="truncate font-medium">
								{turn.question.trim() ||
									t("conversationToc.turn", { number: index + 1 })}
							</div>
							{turn.answer.trim() && (
								<div className="mt-1 line-clamp-3 whitespace-pre-line text-muted-foreground">
									{turn.answer.trim()}
								</div>
							)}
						</TooltipContent>
					</Tooltip>
				))}
			</TooltipProvider>
		</nav>,
		host,
	);
}
