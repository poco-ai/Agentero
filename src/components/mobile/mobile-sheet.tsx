import { Drawer } from "@base-ui/react/drawer";
import { X } from "lucide-react";
import { type ReactNode, useId } from "react";
import { useTranslation } from "react-i18next";
import { useOverlayRegistration } from "@/hooks/use-overlay-registration";
import { cn } from "@/lib/core/utils";
import type { OverlayCloseHandler } from "@/lib/shell/overlay-stack";
import "./mobile.css";

type SheetProps = {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/**
	 * Optional back/dismiss handler (Android back, Escape, CloseWatcher).
	 * Return `false` to keep the sheet open and on the stack.
	 */
	onBack?: OverlayCloseHandler;
	title: ReactNode;
	description?: ReactNode;
	children: ReactNode;
	className?: string;
	fullScreen?: boolean;
};

export function MobileSheet({
	open,
	onOpenChange,
	onBack,
	title,
	description,
	children,
	className,
	fullScreen,
}: SheetProps) {
	const { t } = useTranslation("mobile");
	const overlayId = `mobile-sheet:${useId()}`;
	useOverlayRegistration(overlayId, open, () =>
		onBack ? onBack() : onOpenChange(false),
	);
	return (
		<Drawer.Root
			open={open}
			onOpenChange={(next, details) => {
				if (
					!next &&
					onBack &&
					(details.reason === "escape-key" ||
						details.reason === "close-watcher")
				) {
					if (onBack() === false) details.cancel();
					return;
				}
				onOpenChange(next);
			}}
		>
			<Drawer.Portal>
				<Drawer.Backdrop className="mobile-scrim" />
				<Drawer.Viewport className="mobile-viewport items-end sm:items-center sm:p-5">
					<Drawer.Popup
						className={cn(
							"mobile-panel mobile-sheet",
							fullScreen && "mobile-sheet-full",
						)}
						initialFocus={false}
					>
						<div className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-foreground/20" />
						<div className="flex shrink-0 items-center gap-3 py-1 pr-3 pl-5">
							<Drawer.Title className="min-w-0 flex-1 text-balance font-semibold text-lg leading-snug [overflow-wrap:anywhere]">
								{title}
							</Drawer.Title>
							<Drawer.Close
								aria-label={t("readerExtra.close")}
								className="grid size-11 shrink-0 place-items-center rounded-full text-muted-foreground"
							>
								<X className="size-5" />
							</Drawer.Close>
						</div>
						<Drawer.Content
							className={cn(
								"grid min-h-0 content-start gap-4 overflow-y-auto overscroll-contain px-5 pt-2 pb-5 text-sm",
								className,
							)}
						>
							{description && (
								<Drawer.Description className="text-muted-foreground leading-relaxed">
									{description}
								</Drawer.Description>
							)}
							{children}
						</Drawer.Content>
					</Drawer.Popup>
				</Drawer.Viewport>
			</Drawer.Portal>
		</Drawer.Root>
	);
}
