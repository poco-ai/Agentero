import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/core/utils";

/** Big onboarding action card (icon + title + optional description), used across wizard steps. */
export function ChoiceCard({
	icon,
	title,
	description,
	recommended,
	recommendedLabel,
	selected,
	onClick,
}: {
	icon: React.ReactNode;
	title: string;
	description?: string;
	recommended?: boolean;
	recommendedLabel?: string;
	/** Mark this card as the current choice (default) rather than a plain action. */
	selected?: boolean;
	onClick: () => void;
}) {
	return (
		<button
			type="button"
			aria-pressed={selected}
			onClick={onClick}
			className={cn(
				"relative flex flex-col items-center justify-center gap-2.5 rounded-(--radius-card) border p-5 text-center outline-none transition-[background-color,border-color,transform] duration-(--motion-duration-fast) ease-(--motion-ease-out) active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-ring/45 motion-reduce:transition-none motion-reduce:active:scale-100",
				!selected && "bg-card hover:border-border hover:bg-muted/40",
				selected
					? "border-primary/45 bg-(--selected-tint-bg)"
					: recommended
						? "border-(--hairline-strong)"
						: "border-(--hairline)",
			)}
		>
			{recommended && recommendedLabel ? (
				<Badge variant="default" className="absolute top-2 right-2">
					{recommendedLabel}
				</Badge>
			) : null}
			<div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted">
				{icon}
			</div>
			<div className="space-y-1">
				<p className="font-medium text-sm">{title}</p>
				{description ? (
					<p className="line-clamp-2 text-muted-foreground text-xs leading-snug">
						{description}
					</p>
				) : null}
			</div>
		</button>
	);
}
