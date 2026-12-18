import type { Virtualizer } from "@tanstack/react-virtual";
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useConversationViewport } from "@/components/agent/conversation";
import {
	HoverCard,
	HoverCardContent,
	HoverCardTrigger,
} from "@/components/ui/hover-card";
import type { PresentedFile } from "@/generated/bindings";
import { agentTextFromParts, type ChatLine } from "@/lib/agent/chat-state";
import { contextPathIcon } from "@/lib/agent/context-path-icon";
import { basenameOf } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";

const MAX_TOC_ARTIFACTS = 3;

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
	const [expandedTurn, setExpandedTurn] = useState<string | null>(null);
	const turns = useMemo(() => {
		const result: {
			index: number;
			id: string;
			question: string;
			answer: string;
			artifacts: PresentedFile[];
		}[] = [];
		for (const [index, line] of lines.entries()) {
			if (line.kind === "user")
				result.push({
					index,
					id: line.id,
					question: line.text,
					answer: "",
					artifacts: [],
				});
			else if (line.kind === "agent" && result.length) {
				const turn = result[result.length - 1];
				turn.answer += `${agentTextFromParts(line.parts)}\n`;
				for (const file of line.artifacts ?? []) {
					if (!turn.artifacts.some((artifact) => artifact.path === file.path))
						turn.artifacts.push(file);
				}
			}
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
			{turns.map((turn, index) => {
				const expanded = expandedTurn === turn.id;
				const shownArtifacts = expanded
					? turn.artifacts
					: turn.artifacts.slice(0, MAX_TOC_ARTIFACTS);
				return (
					<HoverCard
						key={turn.id}
						openDelay={100}
						closeDelay={100}
						onOpenChange={(open) => {
							if (!open) setExpandedTurn(null);
						}}
					>
						<HoverCardTrigger asChild>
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
						</HoverCardTrigger>
						<HoverCardContent
							side="right"
							sideOffset={6}
							className="block w-72 max-w-[min(18rem,70vw)] border border-border bg-popover p-3 text-xs text-popover-foreground shadow-overlay"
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
							{turn.artifacts.length > 0 && (
								<div
									className={cn(
										"mt-2 space-y-1 border-border/60 border-t pt-2",
										expanded && "max-h-56 overflow-y-auto pr-1",
									)}
								>
									{shownArtifacts.map((file) => {
										const Icon = contextPathIcon(file.path);
										return (
											<div
												key={file.path}
												className="flex min-w-0 items-center gap-1.5 text-xs"
												title={file.path}
											>
												<Icon
													className="size-3.5 shrink-0 text-muted-foreground"
													aria-hidden
												/>
												<span className="truncate">
													{file.title?.trim() || basenameOf(file.path)}
												</span>
											</div>
										);
									})}
									{!expanded && turn.artifacts.length > MAX_TOC_ARTIFACTS && (
										<button
											type="button"
											className="block w-full pt-0.5 text-left text-muted-foreground/80 text-xs transition-colors hover:text-muted-foreground"
											onClick={() => setExpandedTurn(turn.id)}
										>
											{t("conversationToc.showAllArtifacts")}
										</button>
									)}
								</div>
							)}
						</HoverCardContent>
					</HoverCard>
				);
			})}
		</nav>,
		host,
	);
}
