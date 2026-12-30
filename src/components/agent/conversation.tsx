"use client";

import type { ComponentProps, RefObject } from "react";
import { createContext, useContext, useRef } from "react";
import { useTranslation } from "react-i18next";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/ui/empty";
import {
	MessageScroller,
	MessageScrollerButton,
	type MessageScrollerContent,
	MessageScrollerProvider,
	MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import { cn } from "@/lib/core/utils";
import { prefersReducedMotion } from "@/lib/platform/motion";

export const PREVIOUS_ITEM_PEEK = 28;

export type ConversationProps = ComponentProps<typeof MessageScroller> & {
	/**
	 * Where content taller than the viewport starts: `end` for a transcript,
	 * `start` when the page opens on a home screen.
	 */
	defaultScrollPosition?: "start" | "end" | "last-anchor";
};

const ConversationViewportContext =
	createContext<RefObject<HTMLDivElement | null> | null>(null);

/** Business adapter for the transcript virtualizer; upstream owns scrolling. */
export function useConversationViewport() {
	const viewport = useContext(ConversationViewportContext);
	if (!viewport) throw new Error("Missing Conversation provider");
	return viewport;
}

export const Conversation = ({
	className,
	defaultScrollPosition = "end",
	...props
}: ConversationProps) => {
	const viewport = useRef<HTMLDivElement>(null);
	return (
		<ConversationViewportContext.Provider value={viewport}>
			<MessageScrollerProvider
				autoScroll
				defaultScrollPosition={defaultScrollPosition}
				scrollPreviousItemPeek={PREVIOUS_ITEM_PEEK}
			>
				<MessageScroller
					className={cn("relative flex-1 overflow-y-hidden", className)}
					{...props}
				/>
			</MessageScrollerProvider>
		</ConversationViewportContext.Provider>
	);
};

export type ConversationContentProps = ComponentProps<
	typeof MessageScrollerContent
> & {
	/** Class on the scroll viewport (scrollbar lives here — use full width of the chat pane). */
	scrollClassName?: string;
};

export const ConversationContent = ({
	className,
	scrollClassName,
	...props
}: ConversationContentProps) => {
	const viewport = useConversationViewport();
	const { t } = useTranslation("aiElements");
	return (
		<MessageScrollerViewport
			ref={viewport}
			aria-label={t("conversation.messages")}
			className={cn(
				"agentero-scroll [scrollbar-gutter:stable]",
				scrollClassName,
			)}
		>
			<div className={cn("flex flex-col gap-6 p-4", className)} {...props} />
		</MessageScrollerViewport>
	);
};

export type ConversationEmptyStateProps = ComponentProps<"div"> & {
	title?: string;
	description?: string;
	icon?: React.ReactNode;
};

export const ConversationEmptyState = ({
	className,
	title,
	description,
	icon,
	children,
	...props
}: ConversationEmptyStateProps) => {
	const { t } = useTranslation("aiElements");
	const resolvedTitle = title ?? t("conversation.empty.title");
	const resolvedDescription =
		description ?? t("conversation.empty.description");

	return (
		<Empty className={cn("select-none", className)} {...props}>
			{children ?? (
				<EmptyHeader>
					{icon && <EmptyMedia variant="icon">{icon}</EmptyMedia>}
					<EmptyTitle>{resolvedTitle}</EmptyTitle>
					{resolvedDescription && (
						<EmptyDescription>{resolvedDescription}</EmptyDescription>
					)}
				</EmptyHeader>
			)}
		</Empty>
	);
};

export type ConversationScrollButtonProps = ComponentProps<
	typeof MessageScrollerButton
>;

export const ConversationScrollButton = ({
	className,
	...props
}: ConversationScrollButtonProps) => {
	const { t } = useTranslation("aiElements");

	return (
		<MessageScrollerButton
			className={cn(
				"absolute bottom-4 left-[50%] translate-x-[-50%] rounded-full dark:bg-background dark:hover:bg-muted",
				className,
			)}
			behavior={prefersReducedMotion() ? "instant" : "smooth"}
			aria-label={t("conversation.scrollToEnd")}
			size="icon"
			type="button"
			variant="outline"
			{...props}
		/>
	);
};
