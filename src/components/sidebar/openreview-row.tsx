import { MessageSquare } from "lucide-react";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { openReviewInSidebar } from "@/components/sidebar/openreview-link";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuTrigger,
} from "@/components/ui/context-menu";
import type { OpenReviewForum } from "@/generated/bindings";
import { cn } from "@/lib/core/utils";
import { openReviewPostHref } from "@/lib/paper/external-links";
import {
	type ReviewThread,
	shortOpenReviewScore,
} from "@/lib/paper/openreview";
import { copyTextToClipboard } from "@/lib/platform/clipboard";
import { type LinkModifiers, openWebLink } from "@/lib/workspace/open-web-link";

function decisionBadgeClass(decision: string): string {
	const normalized = decision.toLowerCase();
	if (/\b(?:desk\s+)?reject(?:ed)?\b/.test(normalized)) {
		return "border-destructive-border bg-destructive-surface text-destructive-ink";
	}
	if (/\bconditional(?:ly)?\s+accept(?:ed)?\b/.test(normalized)) {
		return "border-warning-border bg-warning-surface text-warning-ink";
	}
	if (/\bnot\s+accept(?:ed)?\b/.test(normalized)) {
		return "border-(--hairline) bg-foreground/[0.06] text-foreground/85";
	}
	if (/\baccept(?:ed)?\b/.test(normalized)) {
		return "border-success-border bg-success-surface text-success-ink";
	}
	return "border-(--hairline) bg-foreground/[0.06] text-foreground/85";
}

function OpenPostItem({ href }: { href: string }) {
	const { t } = useTranslation("app");
	// Radix calls element.click() for keyboard activation and drag-release.
	// Retain just this gesture's modifiers through that synchronous click.
	const keys = useRef<LinkModifiers | null>(null);
	function captureKeys({ metaKey, ctrlKey }: LinkModifiers) {
		keys.current = { metaKey, ctrlKey };
		queueMicrotask(() => {
			keys.current = null;
		});
	}
	return (
		<ContextMenuItem
			data-review-open=""
			onPointerUp={captureKeys}
			onKeyDown={(event) => {
				if (event.key === "Enter" || event.key === " ") captureKeys(event);
			}}
			onClick={(event) => openWebLink(href, keys.current ?? event, "sidebar")}
		>
			{t("sidebarTabs.open")}
		</ContextMenuItem>
	);
}

export function OpenReviewRow({
	forum,
	thread,
}: {
	forum: OpenReviewForum;
	thread: ReviewThread;
}) {
	const { t, i18n } = useTranslation("sidebar", {
		keyPrefix: "paperInfo.reviews",
	});
	const { note, replies, reviewNumber } = thread;
	const href = openReviewPostHref(forum.url, note.id);
	const label = reviewNumber
		? t("review", { number: reviewNumber })
		: note.kind === "reviewerComment" && note.reviewerNumber
			? t("reviewer", { number: note.reviewerNumber })
			: t(note.kind);
	const scores = (["rating", "confidence"] as const).filter((key) => note[key]);
	return (
		<ContextMenu>
			<ContextMenuTrigger asChild>
				<a
					href={href}
					onClick={openReviewInSidebar}
					aria-keyshortcuts="Shift+F10"
					onKeyDown={(event) => {
						if (
							event.key !== "ContextMenu" &&
							!(event.shiftKey && event.key === "F10")
						)
							return;
						event.preventDefault();
						const anchor = event.currentTarget;
						const { left, bottom } = anchor.getBoundingClientRect();
						anchor.dispatchEvent(
							new MouseEvent("contextmenu", {
								bubbles: true,
								cancelable: true,
								clientX: left,
								clientY: bottom,
							}),
						);
					}}
					target="_blank"
					rel="noreferrer"
					title={t("source")}
					className="group/row openreview-action col-span-full flex min-h-8 grid-cols-subgrid items-center gap-x-2 rounded-md px-2 py-1.5 text-xs select-none supports-[grid-template-columns:subgrid]:grid transition-colors duration-(--motion-duration-micro) ease-(--motion-ease-out) data-[state=open]:bg-sidebar-accent focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
				>
					<span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3 gap-y-1 only:col-span-full">
						<span className="font-medium whitespace-nowrap text-foreground tabular-nums">
							{label}
						</span>
						{note.decision && (
							<span
								className={cn(
									"inline-flex max-w-full items-center rounded-full border px-2.5 py-[3px] text-caption leading-tight font-medium [overflow-wrap:anywhere]",
									replies.length === 0 && "ml-auto",
									decisionBadgeClass(note.decision),
								)}
							>
								{note.decision}
							</span>
						)}
						{scores.length > 0 && (
							<span className="inline-flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
								{scores.map((key) => {
									const value = note[key];
									if (!value) return null;
									return (
										<span
											key={key}
											className="inline-flex min-w-0 items-baseline gap-1 text-caption text-muted-foreground"
											title={value}
										>
											<span className="shrink-0">{t(key)}</span>
											<span className="sr-only">{value}</span>
											<strong
												aria-hidden
												className="truncate font-semibold text-foreground/95 tabular-nums"
											>
												{shortOpenReviewScore(value)}
											</strong>
										</span>
									);
								})}
							</span>
						)}
					</span>
					{replies.length > 0 && (
						<span
							className="inline-flex shrink-0 items-center justify-end justify-self-end gap-1 text-caption text-muted-foreground tabular-nums transition-colors duration-(--motion-duration-micro) group-hover/row:text-foreground/85"
							title={t("replies", { count: replies.length })}
						>
							<MessageSquare
								className="size-3 shrink-0 opacity-75"
								aria-hidden
							/>
							<span aria-hidden>{replies.length}</span>
							<span className="sr-only">
								{t("replies", { count: replies.length })}
							</span>
						</span>
					)}
				</a>
			</ContextMenuTrigger>
			<ContextMenuContent className="w-40 min-w-0 max-w-[calc(50vw-0.75rem)]">
				<OpenPostItem href={href} />
				<ContextMenuItem
					onSelect={() =>
						void copyTextToClipboard(href, {
							successMessage: t("linkCopied"),
							errorMessage: i18n.t("sidebar:paperInfo.copyFailed"),
						})
					}
				>
					{t("copyLink")}
				</ContextMenuItem>
			</ContextMenuContent>
		</ContextMenu>
	);
}
