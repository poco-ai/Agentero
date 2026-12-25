import { motion, useReducedMotion } from "motion/react";
import { type KeyboardEvent, type ReactNode, useId, useRef } from "react";
import { cn } from "@/lib/core/utils";

export interface SegmentedOption<T extends string | number> {
	value: T;
	label?: ReactNode;
	icon?: ReactNode;
	count?: number;
	title?: string;
	ariaLabel?: string;
	disabled?: boolean;
}

export interface SegmentedControlProps<T extends string | number> {
	options: readonly SegmentedOption<T>[];
	value: T;
	onChange: (value: T) => void;
	size?: "xs" | "sm" | "default";
	/** Visual container style: inset muted track or floating glass dock. */
	surface?: "muted" | "glass";
	/** Whether items stretch equally across the track. */
	fullWidth?: boolean;
	/** Semantic role — `"radiogroup"` for value pickers, `"tablist"` for view switches. */
	role?: "radiogroup" | "tablist";
	ariaLabel?: string;
	/** Optional shared layoutId override; defaults to a unique per-instance id. */
	layoutId?: string;
	disabled?: boolean;
	className?: string;
	itemClassName?: string;
}

const TRACK_SIZE_CLASSES = {
	xs: "rounded-lg p-0.5",
	sm: "rounded-lg p-0.5",
	default: "rounded-(--radius-menu) p-0.5",
} as const;

const ITEM_SIZE_CLASSES = {
	xs: "h-6 gap-1 rounded-(--radius-item) px-2 text-caption [&_svg:not([class*='size-'])]:size-3",
	sm: "h-7 gap-1.5 rounded-(--radius-item) px-2.5 text-xs [&_svg:not([class*='size-'])]:size-3.5",
	default:
		"h-8 gap-1.5 rounded-lg px-3 text-sm [&_svg:not([class*='size-'])]:size-3.5",
} as const;

const THUMB_RADIUS_CLASSES = {
	xs: "rounded-(--radius-item)",
	sm: "rounded-(--radius-item)",
	default: "rounded-lg",
} as const;

/**
 * Unified Apple-style segmented control with a critically damped spring thumb,
 * concentric corner radii, neutral elevated indicator, reduced-motion support,
 * and roving keyboard navigation.
 */
export function SegmentedControl<T extends string | number>({
	options,
	value,
	onChange,
	size = "sm",
	surface = "muted",
	fullWidth = false,
	role = "radiogroup",
	ariaLabel,
	layoutId,
	disabled = false,
	className,
	itemClassName,
}: SegmentedControlProps<T>) {
	const autoId = useId();
	const reduceMotion = useReducedMotion();
	const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
	const indicatorId = layoutId ?? `segmented-control-${autoId}`;
	const selectedIndex = options.findIndex((option) => option.value === value);

	const moveSelection = (startIndex: number, step: 1 | -1) => {
		const total = options.length;
		for (let offset = 1; offset <= total; offset++) {
			const nextIndex = (startIndex + step * offset + total) % total;
			const next = options[nextIndex];
			if (next && !next.disabled) {
				onChange(next.value);
				itemRefs.current[nextIndex]?.focus();
				return;
			}
		}
	};

	const moveToEdge = (edge: "start" | "end") => {
		const indices =
			edge === "start"
				? options.map((_, i) => i)
				: options.map((_, i) => options.length - 1 - i);
		for (const index of indices) {
			const next = options[index];
			if (next && !next.disabled) {
				onChange(next.value);
				itemRefs.current[index]?.focus();
				return;
			}
		}
	};

	const handleKeyDown = (
		event: KeyboardEvent<HTMLButtonElement>,
		index: number,
	) => {
		if (disabled) return;
		switch (event.key) {
			case "ArrowRight":
			case "ArrowDown":
				event.preventDefault();
				moveSelection(index, 1);
				break;
			case "ArrowLeft":
			case "ArrowUp":
				event.preventDefault();
				moveSelection(index, -1);
				break;
			case "Home":
				event.preventDefault();
				moveToEdge("start");
				break;
			case "End":
				event.preventDefault();
				moveToEdge("end");
				break;
		}
	};

	const firstEnabledIndex = options.findIndex((option) => !option.disabled);

	const renderItems = () =>
		options.map((option, index) => {
			const selected = option.value === value;
			const itemDisabled = disabled || Boolean(option.disabled);
			const isFocusable =
				!itemDisabled &&
				(selected || (selectedIndex === -1 && index === firstEnabledIndex));
			const sharedProps = {
				ref: (el: HTMLButtonElement | null) => {
					itemRefs.current[index] = el;
				},
				type: "button" as const,
				"aria-label": option.ariaLabel ?? option.title,
				title: option.title,
				disabled: itemDisabled,
				tabIndex: isFocusable ? 0 : -1,
				onClick: () => onChange(option.value),
				onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) =>
					handleKeyDown(event, index),
				className: cn(
					"apple-press relative z-10 inline-flex cursor-default items-center justify-center font-medium whitespace-nowrap outline-none transition-colors duration-(--motion-duration-fast) ease-(--motion-ease-out) focus-visible:ring-2 focus-visible:ring-ring/45 disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0",
					ITEM_SIZE_CLASSES[size],
					fullWidth && "flex-1",
					selected
						? "text-foreground"
						: "text-muted-foreground hover:text-foreground",
					itemClassName,
				),
			};
			const content = (
				<>
					{selected ? (
						<motion.span
							layoutId={indicatorId}
							aria-hidden="true"
							className={cn(
								"pointer-events-none absolute inset-0 -z-10 bg-card shadow-raised ring-1 ring-(--hairline-ring)",
								THUMB_RADIUS_CLASSES[size],
							)}
							transition={
								reduceMotion
									? { duration: 0 }
									: { type: "spring", bounce: 0, duration: 0.25 }
							}
						/>
					) : null}
					{option.icon}
					{option.label !== undefined ? <span>{option.label}</span> : null}
					{option.count !== undefined ? (
						<span className="text-caption text-muted-foreground tabular-nums">
							{option.count}
						</span>
					) : null}
				</>
			);

			return role === "tablist" ? (
				<button
					key={String(option.value)}
					{...sharedProps}
					role="tab"
					aria-selected={selected}
				>
					{content}
				</button>
			) : (
				// biome-ignore lint/a11y/useSemanticElements: segmented control button hosts a sliding motion thumb and roving keyboard navigation
				<button
					key={String(option.value)}
					{...sharedProps}
					role="radio"
					aria-checked={selected}
				>
					{content}
				</button>
			);
		});

	const trackClassName = cn(
		"relative inline-flex shrink-0 items-center gap-0.5 select-none",
		TRACK_SIZE_CLASSES[size],
		surface === "glass"
			? "apple-glass-dock"
			: "bg-muted ring-1 ring-inset ring-(--hairline-ring)/50",
		fullWidth && "flex w-full",
		disabled && "opacity-50",
		className,
	);

	return role === "tablist" ? (
		<div
			role="tablist"
			aria-label={ariaLabel}
			data-slot="segmented-control"
			data-size={size}
			className={trackClassName}
		>
			{renderItems()}
		</div>
	) : (
		<div
			role="radiogroup"
			aria-label={ariaLabel}
			aria-disabled={disabled || undefined}
			data-slot="segmented-control"
			data-size={size}
			className={trackClassName}
		>
			{renderItems()}
		</div>
	);
}
