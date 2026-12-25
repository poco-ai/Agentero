import { X } from "lucide-react";
import type { ReactNode } from "react";
import { PILL_SURFACE, PillDivider, PillLabel } from "@/components/shared/pill";
import { Button } from "@/components/ui/button";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/core/utils";

export type SelectionPillAction = {
	/** Stable identity for the action list. */
	id: string;
	/** Accessible name and tooltip text. */
	label: string;
	icon: ReactNode;
	onSelect: () => void;
	destructive?: boolean;
	disabled?: boolean;
};

/**
 * Floating capsule that summarizes a multi-selection and exposes batch
 * actions. Purely presentational: every label is passed in by the caller and
 * the caller owns the positioning container. The count is mirrored into the
 * toolbar's accessible name so the pill can be announced as a group.
 */
export function SelectionPill({
	countLabel,
	ariaLabel,
	actions,
	onDismiss,
	dismissLabel,
	dismissIcon,
	className,
	buttonSize = "icon-sm",
}: {
	countLabel: string;
	ariaLabel?: string;
	actions: SelectionPillAction[];
	onDismiss: () => void;
	dismissLabel: string;
	dismissIcon?: ReactNode;
	className?: string;
	/** Compact callers (narrow tree sidebar) can shrink the action buttons. */
	buttonSize?: "icon-sm" | "icon-xs";
}) {
	return (
		<div
			role="toolbar"
			aria-label={ariaLabel ?? countLabel}
			data-slot="selection-pill"
			className={cn(
				"pointer-events-auto py-1 pr-1 pl-3",
				PILL_SURFACE,
				className,
			)}
		>
			<PillLabel aria-live="polite" className="mr-1 tabular-nums">
				{countLabel}
			</PillLabel>
			<PillDivider className="mr-0.5" />
			{actions.map((action) => (
				<PillAction
					key={action.id}
					label={action.label}
					icon={action.icon}
					onSelect={action.onSelect}
					destructive={action.destructive}
					disabled={action.disabled}
					buttonSize={buttonSize}
				/>
			))}
			<PillAction
				label={dismissLabel}
				icon={dismissIcon ?? <X className="size-3.5" />}
				onSelect={onDismiss}
				buttonSize={buttonSize}
			/>
		</div>
	);
}

function PillAction({
	label,
	icon,
	onSelect,
	destructive = false,
	disabled = false,
	buttonSize,
}: Omit<SelectionPillAction, "id"> & {
	buttonSize: "icon-sm" | "icon-xs";
}) {
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<Button
					type="button"
					variant="ghost"
					size={buttonSize}
					aria-label={label}
					disabled={disabled}
					className={cn(
						"rounded-full",
						destructive && "text-destructive hover:text-destructive",
					)}
					onClick={onSelect}
				>
					{icon}
				</Button>
			</TooltipTrigger>
			<TooltipContent side="top">{label}</TooltipContent>
		</Tooltip>
	);
}
