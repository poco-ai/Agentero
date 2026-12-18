import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/core/utils";
import { MOTION_MS } from "@/lib/platform/motion";

/**
 * The floating capsule under the selection bars and the PDF mode hint: one
 * material, one height. Horizontal padding is the caller's — a pill that ends
 * on a button keeps that edge tight, a text-only one stays even.
 */
export const PILL_SURFACE =
	"flex min-h-9.5 items-center gap-0.5 rounded-full border border-border/60 bg-popover/95 shadow-raised backdrop-blur";

/** Muted caption inside a pill: a count, or one line of a hint. */
export function PillLabel({ className, ...props }: ComponentProps<"span">) {
	return (
		<span
			className={cn("text-muted-foreground text-xs", className)}
			{...props}
		/>
	);
}

/** Hairline between a pill's label and what follows it. */
export function PillDivider({ className, ...props }: ComponentProps<"span">) {
	return (
		<span
			aria-hidden
			className={cn("h-4 w-px shrink-0 bg-border/60", className)}
			{...props}
		/>
	);
}

/**
 * A pill on a centered horizontal lane. It enters from its own edge and
 * leaves toward it; the lane stays mounted while `show` is false so
 * AnimatePresence can hold the pill for its exit. Nothing here takes the
 * pointer — the pill opts in itself.
 */
export function FloatingPill({
	show,
	side = "bottom",
	className,
	children,
}: {
	show: boolean;
	/** The screen edge the pill belongs to, which sets its travel direction. */
	side?: "top" | "bottom";
	/** Where the lane sits: `top-*` or `bottom-*`, `z-*`, and its side padding. */
	className?: string;
	children: ReactNode;
}) {
	const reduceMotion = useReducedMotion();
	const edge = side === "top" ? -4 : 4;
	return (
		<div
			className={cn(
				"pointer-events-none absolute inset-x-0 flex justify-center",
				className,
			)}
		>
			<AnimatePresence>
				{show ? (
					<motion.div
						key="pill"
						className="pointer-events-none"
						initial={{ opacity: 0, y: edge }}
						animate={{ opacity: 1, y: 0 }}
						exit={{ opacity: 0, y: edge }}
						transition={
							reduceMotion
								? { duration: 0 }
								: {
										duration: MOTION_MS.normal / 1000,
										ease: "easeOut",
									}
						}
					>
						{children}
					</motion.div>
				) : null}
			</AnimatePresence>
		</div>
	);
}
