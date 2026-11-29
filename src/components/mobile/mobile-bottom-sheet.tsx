import { X } from "lucide-react";
import { AnimatePresence, motion, type PanInfo } from "motion/react";
import { type ReactNode, useEffect } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/core/utils";

/**
 * iOS-style draggable bottom sheet with spring physics, dimming scrim, and
 * safe-area bottom inset. Dragging the header handle down dismisses it.
 */
export function MobileBottomSheet({
	open,
	onClose,
	title,
	subtitle,
	headerAction,
	children,
	footer,
	heightClassName = "max-h-[82dvh]",
	className,
	dismissible = true,
	closeLabel = "Close",
}: {
	open: boolean;
	onClose: () => void;
	title?: ReactNode;
	subtitle?: ReactNode;
	headerAction?: ReactNode;
	children: ReactNode;
	footer?: ReactNode;
	heightClassName?: string;
	className?: string;
	dismissible?: boolean;
	closeLabel?: string;
}) {
	useEffect(() => {
		if (!open || !dismissible) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") onClose();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [dismissible, onClose, open]);

	const handleDragEnd = (_: unknown, info: PanInfo) => {
		if (!dismissible) return;
		if (info.offset.y > 90 || info.velocity.y > 450) {
			onClose();
		}
	};

	return (
		<AnimatePresence>
			{open ? (
				<div
					className="fixed inset-0 z-50 flex items-end justify-center"
					role="dialog"
					aria-modal="true"
				>
					<motion.button
						type="button"
						aria-label={closeLabel}
						initial={{ opacity: 0 }}
						animate={{ opacity: 1 }}
						exit={{ opacity: 0 }}
						transition={{ duration: 0.2 }}
						className="absolute inset-0 bg-black/40 backdrop-blur-[2px]"
						onClick={() => {
							if (dismissible) onClose();
						}}
					/>
					<motion.div
						initial={{ y: "100%" }}
						animate={{ y: 0 }}
						exit={{ y: "100%" }}
						transition={{ type: "spring", bounce: 0, duration: 0.34 }}
						drag={dismissible ? "y" : false}
						dragConstraints={{ top: 0, bottom: 0 }}
						dragElastic={{ top: 0.04, bottom: 0.6 }}
						onDragEnd={handleDragEnd}
						className={cn(
							"relative z-10 flex w-full max-w-2xl flex-col overflow-hidden rounded-t-2xl border-t bg-background shadow-2xl",
							heightClassName,
							className,
						)}
					>
						{/* Grabber pill */}
						<div className="flex shrink-0 justify-center pt-2.5 pb-1">
							<div className="h-1 w-9 rounded-full bg-muted-foreground/30" />
						</div>

						{title || headerAction || dismissible ? (
							<div className="flex shrink-0 items-center justify-between gap-2 border-b px-4 pt-1 pb-3">
								<div className="min-w-0 flex-1">
									{title ? (
										<h2 className="truncate font-semibold text-base tracking-[-0.01em]">
											{title}
										</h2>
									) : null}
									{subtitle ? (
										<p className="mt-0.5 truncate text-muted-foreground text-xs">
											{subtitle}
										</p>
									) : null}
								</div>
								<div className="flex shrink-0 items-center gap-1">
									{headerAction}
									{dismissible ? (
										<Button
											type="button"
											variant="ghost"
											size="icon-sm"
											aria-label={closeLabel}
											onClick={onClose}
											className="rounded-full"
										>
											<X className="size-4" />
										</Button>
									) : null}
								</div>
							</div>
						) : null}

						<div className="agentero-scroll min-h-0 flex-1 overflow-y-auto">
							{children}
						</div>

						{footer ? (
							<div className="shrink-0 border-t bg-background/95 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur-md">
								{footer}
							</div>
						) : (
							<div className="h-[env(safe-area-inset-bottom)] shrink-0" />
						)}
					</motion.div>
				</div>
			) : null}
		</AnimatePresence>
	);
}
