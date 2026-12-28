import { FileText } from "lucide-react";
import { useMemo } from "react";
import {
	CHIP_TOOLTIP_CONTENT_CLASS,
	CHIP_TOOLTIP_DELAY_MS,
	CHIP_TOOLTIP_DESCRIPTION_CLASS,
	CHIP_TOOLTIP_ICON_CLASS,
	SENT_MESSAGE_CHIP_CLASS,
} from "@/components/agent/reference-chip-style";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { splitPiAttachmentReferences } from "@/lib/agent/pi-attachment-display";
import { cn } from "@/lib/core/utils";
import { MessageResponse, type MessageResponseProps } from "./message-response";

/** Compact transport references only in user bubbles, never assistant/code output. */
export function UserMessageResponse({
	children = "",
	...props
}: Omit<MessageResponseProps, "children"> & { children?: string }) {
	const parts = useMemo(
		() => splitPiAttachmentReferences(children),
		[children],
	);
	if (!parts.some((part) => part.path)) {
		return <MessageResponse {...props}>{children}</MessageResponse>;
	}
	return (
		<TooltipProvider delayDuration={CHIP_TOOLTIP_DELAY_MS}>
			<div className="min-w-0 max-w-full space-y-2">
				{parts.map((part) => {
					if (!part.path)
						return (
							<MessageResponse key={part.start} {...props}>
								{part.text}
							</MessageResponse>
						);
					const name = part.path.split(/[\\/]/).at(-1) ?? part.path;
					return (
						<div key={part.start}>
							<Tooltip>
								<TooltipTrigger asChild tabIndex={0}>
									<span
										className={cn(
											SENT_MESSAGE_CHIP_CLASS,
											"max-w-[min(12rem,calc(100%-0.25rem))] focus-visible:outline-ring",
										)}
									>
										<FileText aria-hidden className="size-3 shrink-0" />
										<span className="min-w-0 truncate">{name}</span>
									</span>
								</TooltipTrigger>
								<TooltipContent
									side="top"
									sideOffset={6}
									hideArrow
									className={cn("block", CHIP_TOOLTIP_CONTENT_CLASS)}
								>
									<div className="flex items-center gap-1.5">
										<FileText aria-hidden className={CHIP_TOOLTIP_ICON_CLASS} />
										<span className="min-w-0 break-words font-medium">
											{name}
										</span>
									</div>
									{part.path !== name ? (
										<div
											className={cn(
												CHIP_TOOLTIP_DESCRIPTION_CLASS,
												"break-all",
											)}
										>
											{part.path}
										</div>
									) : null}
								</TooltipContent>
							</Tooltip>
						</div>
					);
				})}
			</div>
		</TooltipProvider>
	);
}
