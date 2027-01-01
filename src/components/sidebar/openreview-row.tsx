import { ChevronRight, MessageSquare } from "lucide-react";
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
import { openReviewPostHref } from "@/lib/paper/external-links";
import {
	type ReviewThread,
	shortOpenReviewScore,
} from "@/lib/paper/openreview";
import { copyTextToClipboard } from "@/lib/platform/clipboard";
import { type LinkModifiers, openWebLink } from "@/lib/workspace/open-web-link";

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
					className="col-span-full flex grid-cols-subgrid items-center gap-1 py-2 text-xs supports-[grid-template-columns:subgrid]:grid openreview-action transition-colors duration-(--motion-duration-micro) data-[state=open]:bg-sidebar-accent focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring @[13rem]/reviews:gap-x-2"
				>
					<span className="flex min-w-0 flex-1 flex-wrap items-center gap-1 only:col-span-full @[13rem]/reviews:gap-x-2">
						<span className="inline-flex items-center gap-1 font-medium">
							<ChevronRight
								className="size-3.5 text-muted-foreground"
								aria-hidden
							/>
							{label}
						</span>
						{note.decision && (
							<span className="font-medium [overflow-wrap:anywhere]">
								{note.decision}
							</span>
						)}
						{(["rating", "confidence"] as const).map((key) => {
							const value = note[key];
							return value ? (
								<span
									key={key}
									className="min-w-0 truncate text-caption text-muted-foreground"
									title={value}
								>
									{t(key)} <span className="sr-only">{value}</span>
									<strong aria-hidden className="text-foreground tabular-nums">
										{shortOpenReviewScore(value)}
									</strong>
								</span>
							) : null;
						})}
					</span>
					{replies.length > 0 && (
						<span
							className="inline-flex shrink-0 items-center justify-between gap-1 text-caption text-muted-foreground tabular-nums"
							title={t("replies", { count: replies.length })}
						>
							<MessageSquare className="size-3" aria-hidden />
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
