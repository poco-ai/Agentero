import type { Virtualizer } from "@tanstack/react-virtual";
import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
	PREVIOUS_ITEM_PEEK,
	useConversationViewport,
} from "@/components/agent/conversation";
import { contextPathIcon } from "@/components/agent/path-icon";
import {
	HoverCard,
	HoverCardContent,
	HoverCardTrigger,
} from "@/components/ui/hover-card";
import {
	useMessageScroller,
	useMessageScrollerVisibility,
} from "@/components/ui/message-scroller";
import type { PresentedFile } from "@/generated/bindings";
import { agentTextFromParts, type ChatLine } from "@/lib/agent/chat-state";
import { basenameOf } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";

const MAX_TOC_ARTIFACTS = 3;

// The rail can shrink when the composer grows. Only scroll the rail itself.
function revealActiveTurn(marker: HTMLButtonElement | null) {
	const nav = marker?.closest("nav");
	if (!nav || !marker) return;
	const observer = new ResizeObserver(() => {
		const top = marker.offsetTop;
		const bottom = top + marker.offsetHeight;
		if (top < nav.scrollTop) nav.scrollTop = top;
		else if (bottom > nav.scrollTop + nav.clientHeight)
			nav.scrollTop = bottom - nav.clientHeight;
	});
	observer.observe(nav);
	return () => observer.disconnect();
}

export function ConversationToc({
	lines,
	rowVirtualizer,
}: {
	lines: ChatLine[];
	rowVirtualizer: Virtualizer<HTMLDivElement, Element>;
}) {
	const { t } = useTranslation("agent");
	const viewport = useConversationViewport();
	const [host, setHost] = useState<HTMLElement | null>(null);
	const { scrollToMessage, scrollToStart } = useMessageScroller();
	const { currentAnchorId, visibleMessageIds } = useMessageScrollerVisibility();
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
		setHost(viewport.current?.parentElement ?? null);
	}, [viewport]);
	// WebKit can round scrollTop down by a fractional CSS pixel. Check only
	// while the latest question is visible and shadcn still marks an older one.
	const latestId = turns.length > 2 ? turns.at(-1)?.id : undefined;
	const candidate =
		latestId &&
		currentAnchorId !== latestId &&
		visibleMessageIds.includes(latestId)
			? latestId
			: null;
	const [atPeek, setAtPeek] = useState(false);
	useLayoutEffect(() => {
		const view = viewport.current;
		if (!view || !candidate) return;
		const item = view.querySelector(
			`[data-message-id="${CSS.escape(candidate)}"]`,
		);
		if (!item) return;
		const update = () => {
			const top =
				item.getBoundingClientRect().top - view.getBoundingClientRect().top;
			setAtPeek(Math.abs(top - PREVIOUS_ITEM_PEEK) < 1);
		};
		update();
		view.addEventListener("scroll", update);
		return () => view.removeEventListener("scroll", update);
	}, [viewport, candidate]);
	// Only older turns belong to the measured canvas. The latest turn
	// remains a real anchor, even while it streams.
	const range = rowVirtualizer.range;
	const historyCount = rowVirtualizer.options.count;
	const anchor = candidate && atPeek ? candidate : currentAnchorId;
	const activeIndex =
		historyCount > 0 && !anchor
			? turns.findIndex(
					(_, index) =>
						(turns[index + 1]?.index ?? lines.length) >
						(range?.startIndex ?? 0),
				)
			: turns.findIndex((turn) => turn.id === anchor);
	if (!host || turns.length <= 2) return null;
	return createPortal(
		<nav
			aria-label={t("conversationToc.label")}
			className="absolute top-1/2 left-1 z-20 hidden max-h-[75%] -translate-y-1/2 @min-[42rem]/conversation:block overflow-y-auto [scrollbar-width:none]"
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
								ref={activeIndex === index ? revealActiveTurn : undefined}
								type="button"
								aria-label={
									turn.question.trim() ||
									t("conversationToc.turn", { number: index + 1 })
								}
								aria-current={activeIndex === index ? "step" : undefined}
								className="group flex h-5 w-8 items-center rounded pl-1.5 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
								onPointerEnter={() => setHovered(index)}
								onFocus={() => setHovered(index)}
								onClick={() => {
									if (turn.index < historyCount) {
										// Release the last-anchor lock before history remeasurement.
										scrollToStart({ behavior: "instant" });
										rowVirtualizer.scrollToIndex(turn.index, {
											align: "start",
										});
									} else scrollToMessage(turn.id, { align: "start" });
								}}
							>
								<span
									className={cn(
										"h-0.5 rounded-full bg-foreground/20 transition-[width,background-color] duration-200 ease-out group-hover:bg-foreground group-focus-visible:bg-foreground motion-reduce:transition-none",
										(turn.index < historyCount
											? range &&
												turn.index >= range.startIndex &&
												turn.index <= range.endIndex
											: visibleMessageIds.includes(turn.id)) &&
											"bg-foreground/50",
										activeIndex === index && "bg-foreground",
									)}
									style={{
										width: `${hovered === null ? (activeIndex === index ? 18 : 10) : 10 + Math.max(0, 3 - Math.abs(index - hovered)) * 5}px`,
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
