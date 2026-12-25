import type * as React from "react";
import { cn } from "@/lib/core/utils";

export type EmptyStateProps = Omit<React.ComponentProps<"div">, "title"> & {
	icon?: React.ReactNode;
	title?: React.ReactNode;
	description?: React.ReactNode;
	action?: React.ReactNode;
	compact?: boolean;
};

/**
 * Centered Apple-style empty state for viewer, panel, and list surfaces.
 * Pass `icon` / `title` / `description` / `action` for structured layout, or
 * raw `children` for custom compositions.
 */
export function EmptyState({
	className,
	icon,
	title,
	description,
	action,
	compact = false,
	children,
	...props
}: EmptyStateProps) {
	const hasSlots =
		icon !== undefined ||
		title !== undefined ||
		description !== undefined ||
		action !== undefined;

	return (
		<div
			data-slot="empty-state"
			data-compact={compact ? "" : undefined}
			className={cn(
				"flex flex-col items-center justify-center text-center text-muted-foreground",
				compact ? "h-auto gap-1.5 p-4 text-xs" : "h-full gap-2 p-6 text-sm",
				className,
			)}
			{...props}
		>
			{hasSlots ? (
				<>
					{icon ? (
						<div
							aria-hidden="true"
							className={cn(
								"flex shrink-0 items-center justify-center rounded-(--radius-card) bg-muted/70 text-muted-foreground ring-1 ring-(--hairline-ring)",
								compact
									? "size-8 [&_svg:not([class*='size-'])]:size-4"
									: "mb-1 size-10 [&_svg:not([class*='size-'])]:size-5",
							)}
						>
							{icon}
						</div>
					) : null}
					{title ? (
						<div
							className={cn(
								"font-medium text-foreground",
								compact ? "text-xs" : "text-sm",
							)}
						>
							{title}
						</div>
					) : null}
					{description ? (
						<p
							className={cn(
								"max-w-xs text-muted-foreground",
								compact
									? "text-caption leading-relaxed"
									: "text-xs leading-relaxed",
							)}
						>
							{description}
						</p>
					) : null}
					{action ? (
						<div className={compact ? "mt-1" : "mt-2"}>{action}</div>
					) : null}
				</>
			) : null}
			{children}
		</div>
	);
}
