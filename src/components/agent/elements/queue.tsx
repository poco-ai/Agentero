"use client";

import { ChevronDownIcon } from "lucide-react";
import type { ComponentProps } from "react";
import { Button } from "@/components/ui/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/core/utils";

export const QueueItem = ({ className, ...props }: ComponentProps<"li">) => (
	<li
		className={cn("group flex w-full flex-col gap-1 py-1 text-sm", className)}
		{...props}
	/>
);

export const QueueItemContent = ({
	className,
	...props
}: ComponentProps<"span">) => (
	<span
		className={cn(
			"min-w-0 line-clamp-1 grow break-words text-foreground",
			className,
		)}
		{...props}
	/>
);

export const QueueItemActions = ({
	className,
	...props
}: ComponentProps<"div">) => (
	<div
		className={cn("flex shrink-0 items-center gap-0.5", className)}
		{...props}
	/>
);

type QueueItemActionProps = Omit<
	ComponentProps<typeof Button>,
	"variant" | "size"
> & {
	tooltip?: string;
	tooltipSide?: ComponentProps<typeof TooltipContent>["side"];
};

export const QueueItemAction = ({
	tooltip,
	tooltipSide = "top",
	className,
	...props
}: QueueItemActionProps) => {
	const button = (
		<Button
			className={cn(
				"size-6 rounded-md p-0 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
				className,
			)}
			size="icon"
			type="button"
			variant="ghost"
			{...props}
		/>
	);
	if (!tooltip) return button;
	return (
		<Tooltip>
			<TooltipTrigger asChild>{button}</TooltipTrigger>
			<TooltipContent side={tooltipSide}>{tooltip}</TooltipContent>
		</Tooltip>
	);
};

export const QueueList = ({
	children,
	className,
	...props
}: ComponentProps<typeof ScrollArea>) => (
	<ScrollArea className={cn("mt-1 -mb-0.5", className)} {...props}>
		<div className="max-h-40 w-full">
			<ul className="flex w-full flex-col gap-0.5">{children}</ul>
		</div>
	</ScrollArea>
);

export const QueueSection = ({
	className,
	defaultOpen = true,
	...props
}: ComponentProps<typeof Collapsible>) => (
	<Collapsible className={cn(className)} defaultOpen={defaultOpen} {...props} />
);

export const QueueSectionToggle = ({
	children,
	className,
	...props
}: ComponentProps<"button">) => (
	<CollapsibleTrigger asChild>
		<button
			className={cn(
				"group -mx-1.5 flex w-[calc(100%+0.75rem)] cursor-pointer items-center justify-between gap-2 rounded-lg px-1.5 py-1 text-left transition-colors hover:bg-muted/60",
				className,
			)}
			type="button"
			{...props}
		>
			{children}
			<ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 group-data-[state=closed]:-rotate-90" />
		</button>
	</CollapsibleTrigger>
);

export const QueueSectionContent = ({
	className,
	...props
}: ComponentProps<typeof CollapsibleContent>) => (
	<CollapsibleContent className={cn(className)} {...props} />
);

export const Queue = ({ className, ...props }: ComponentProps<"div">) => (
	<div
		className={cn(
			"flex flex-col gap-1.5 rounded-2xl border border-border bg-card px-3.5 py-2.5 shadow-none",
			className,
		)}
		{...props}
	/>
);
