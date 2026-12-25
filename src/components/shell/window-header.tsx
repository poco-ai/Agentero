import type * as React from "react";
import { cn } from "@/lib/core/utils";

/** Frosted 32px drag strip shared by the main, feature, and document windows. */
export function WindowHeader({
	className,
	...props
}: React.ComponentProps<"header">) {
	return (
		<header
			data-titlebar
			data-tauri-drag-region="deep"
			className={cn(
				"apple-glass-bar flex h-8 shrink-0 items-center select-none",
				className,
			)}
			{...props}
		/>
	);
}
