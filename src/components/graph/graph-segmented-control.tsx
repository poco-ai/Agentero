import { motion, useReducedMotion } from "motion/react";
import { type ReactNode, useId } from "react";
import { cn } from "@/lib/core/utils";

export interface SegmentedOption<T extends string | number> {
	value: T;
	label: ReactNode;
	icon?: ReactNode;
	title?: string;
	ariaLabel?: string;
}

export interface GraphSegmentedControlProps<T extends string | number> {
	options: readonly SegmentedOption<T>[];
	value: T;
	onChange: (value: T) => void;
	/** Visual container style: floating glass dock or inset muted track. */
	surface?: "glass" | "muted";
	/** Whether items stretch equally across the track. */
	fullWidth?: boolean;
	className?: string;
	itemClassName?: string;
}

/**
 * Compact Apple-style segmented control with a critically damped sliding
 * indicator, reusing Agentero's `apple-glass-dock`, `apple-press`, and
 * `shadow-raised` surface tokens.
 */
export function GraphSegmentedControl<T extends string | number>({
	options,
	value,
	onChange,
	surface = "glass",
	fullWidth = false,
	className,
	itemClassName,
}: GraphSegmentedControlProps<T>) {
	const indicatorId = useId();
	const reduceMotion = useReducedMotion();

	return (
		<div
			className={cn(
				"relative flex items-center rounded-lg p-0.5 text-xs",
				surface === "glass" ? "apple-glass-dock" : "bg-muted",
				className,
			)}
		>
			{options.map((option) => {
				const selected = option.value === value;
				return (
					<button
						key={String(option.value)}
						type="button"
						aria-pressed={selected}
						aria-label={option.ariaLabel ?? option.title}
						title={option.title}
						onClick={() => onChange(option.value)}
						className={cn(
							"apple-press relative z-10 flex cursor-pointer items-center justify-center gap-1 rounded-[6px] px-2.5 py-1 font-medium outline-none transition-colors duration-(--motion-duration-fast) ease-(--motion-ease-out) focus-visible:ring-1 focus-visible:ring-ring",
							fullWidth && "flex-1",
							selected
								? "text-foreground"
								: "text-muted-foreground hover:text-foreground",
							itemClassName,
						)}
					>
						{selected ? (
							<motion.span
								layoutId={`graph-segment-${indicatorId}`}
								aria-hidden
								className="pointer-events-none absolute inset-0 -z-10 rounded-[6px] bg-card shadow-raised"
								transition={
									reduceMotion
										? { duration: 0 }
										: { type: "spring", bounce: 0, duration: 0.22 }
								}
							/>
						) : null}
						{option.icon}
						{option.label}
					</button>
				);
			})}
		</div>
	);
}
