import { cva, type VariantProps } from "class-variance-authority";
import { Slot } from "radix-ui";
import type * as React from "react";

import { cn } from "@/lib/core/utils";

const badgeVariants = cva(
	"group/badge inline-flex h-5 w-fit shrink-0 items-center justify-center gap-1 overflow-hidden border border-transparent py-0.5 font-medium whitespace-nowrap transition-[color,background-color,border-color,box-shadow] duration-(--motion-duration-fast) ease-(--motion-ease-out) outline-none focus-visible:border-ring/70 focus-visible:ring-2 focus-visible:ring-ring/40 has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 [&>svg]:pointer-events-none [&>svg]:size-3!",
	{
		variants: {
			variant: {
				default: "bg-primary text-primary-foreground [a]:hover:bg-primary/80",
				secondary:
					"bg-secondary text-secondary-foreground [a]:hover:bg-secondary/80",
				destructive:
					"bg-destructive-surface text-destructive-ink [a]:hover:bg-destructive/20",
				outline:
					"border-border text-foreground [a]:hover:bg-muted [a]:hover:text-muted-foreground",
				ghost:
					"hover:bg-muted hover:text-muted-foreground dark:hover:bg-muted/50",
				link: "text-primary underline-offset-4 hover:underline",
			},
			shape: {
				pill: "rounded-full px-2 text-caption",
				chip: "rounded-(--radius-chip) px-1.5 text-micro",
			},
		},
		defaultVariants: {
			variant: "default",
			shape: "pill",
		},
	},
);

function Badge({
	className,
	variant = "default",
	shape = "pill",
	asChild = false,
	...props
}: React.ComponentProps<"span"> &
	VariantProps<typeof badgeVariants> & { asChild?: boolean }) {
	const Comp = asChild ? Slot.Root : "span";

	return (
		<Comp
			data-slot="badge"
			data-variant={variant}
			data-shape={shape}
			className={cn(badgeVariants({ variant, shape }), className)}
			{...props}
		/>
	);
}

export { Badge, badgeVariants };
