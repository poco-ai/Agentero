import { X } from "lucide-react";
import { type ComponentProps, type ReactNode, useRef } from "react";
import { cn } from "@/lib/core/utils";
import type { ShortcutId } from "@/lib/shell/shortcuts";

type DocumentTabProps = Omit<ComponentProps<"div">, "title"> & {
	title: ReactNode;
	/** Type glyph shown before the title. */
	icon?: ReactNode;
	/** Double-click on the title; omit to keep the title inert. */
	onTitleDoubleClick?: () => void;
	closeLabel?: string;
	/** Omit to render the tab without a close action. */
	onClose?: () => void;
	/** Keycap the peek overlay shows on the close action (focused tab only). */
	closeShortcut?: ShortcutId;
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
	closeShortcut,
	trailing,
	className,
	onPointerDown,
	onPointerUp,
	onPointerLeave,
	onPointerCancel,
	...rest
}: DocumentTabProps) {
	// Only close if the same middle press is released without leaving the tab.
	const middlePointer = useRef<number | null>(null);
	return (
		<div
			{...rest}
			className={cn("dv-default-tab group", className)}
			onPointerDown={(event) => {
				if (onClose && event.button === 1) {
					event.preventDefault();
					// Dockview also starts pointer drags for non-primary buttons.
					event.stopPropagation();
					middlePointer.current = event.pointerId;
				}
				onPointerDown?.(event);
			}}
			onPointerUp={(event) => {
				if (middlePointer.current === event.pointerId) {
					middlePointer.current = null;
					if (event.button === 1) onClose?.();
				}
				onPointerUp?.(event);
			}}
			onPointerLeave={(event) => {
				middlePointer.current = null;
				onPointerLeave?.(event);
			}}
			onPointerCancel={(event) => {
				middlePointer.current = null;
				onPointerCancel?.(event);
			}}
		>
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
					data-shortcut={closeShortcut}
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
