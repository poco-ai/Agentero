import { X } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/core/utils";

type DocumentTabProps = Omit<ComponentProps<"div">, "title"> & {
	title: ReactNode;
	/** Type glyph shown before the title. */
	icon?: ReactNode;
	/** Double-click on the title; omit to keep the title inert. */
	onTitleDoubleClick?: () => void;
	closeLabel?: string;
	/** Omit to render the tab without a close action. */
	onClose?: () => void;
	/** Extra actions shown before the close button. */
	trailing?: ReactNode;
};

/**
 * Inner tab chrome shared by the Dockview workspace tabs and the writing file
 * tabs. Styling comes from Dockview's `dv-default-tab*` rules.
 */
export function DocumentTab({
	title,
	icon,
	onTitleDoubleClick,
	closeLabel,
	onClose,
	trailing,
	className,
	...rest
}: DocumentTabProps) {
	return (
		<div {...rest} className={cn("dv-default-tab group", className)}>
			{icon ? <span className="dv-default-tab-icon">{icon}</span> : null}
			{/* biome-ignore lint/a11y/noStaticElementInteractions: the enclosing tab already carries role="tab"; renaming is also reachable from the tab context menu */}
			<span
				className="dv-default-tab-content"
				onDoubleClick={onTitleDoubleClick}
			>
				{title}
			</span>
			{trailing}
			{onClose ? (
				<button
					type="button"
					className="dv-default-tab-action"
					aria-label={closeLabel}
					onPointerDown={(event) => event.preventDefault()}
					onClick={(event) => {
						event.stopPropagation();
						onClose();
					}}
				>
					<X className="size-3.5" />
				</button>
			) : null}
		</div>
	);
}
