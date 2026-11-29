import { Circle } from "lucide-react";
import type { ReactNode } from "react";
import type { BridgeClientStatus } from "@/lib/bridge/client";
import { cn } from "@/lib/core/utils";

export function MobileHeader({
	title,
	status,
	statusLabel,
	brand,
	brandButtonLabel,
	onBrandClick,
	showBrand = true,
	leading,
	trailing,
	className,
}: {
	title: string;
	status: BridgeClientStatus;
	statusLabel: string;
	brand: ReactNode;
	brandButtonLabel?: string;
	onBrandClick?: () => void;
	showBrand?: boolean;
	leading?: ReactNode;
	trailing?: ReactNode;
	className?: string;
}) {
	return (
		<header
			className={cn(
				"z-30 shrink-0 select-none border-b bg-background/85 pt-[env(safe-area-inset-top)] backdrop-blur-xl supports-[backdrop-filter]:bg-background/72",
				className,
			)}
		>
			<div className="flex h-14 items-center gap-2.5 px-3.5 md:h-15 md:px-6">
				{leading}
				<div className="flex min-w-0 flex-1 items-center gap-2">
					<div className={cn("md:hidden", !showBrand && "hidden")}>
						{onBrandClick ? (
							<button
								type="button"
								className="grid size-9 place-items-center rounded-lg outline-none transition-transform duration-100 active:scale-[0.94] focus-visible:ring-1 focus-visible:ring-ring"
								aria-label={brandButtonLabel}
								onClick={onBrandClick}
							>
								{brand}
							</button>
						) : (
							brand
						)}
					</div>
					<span className="truncate font-semibold text-base tracking-[-0.01em]">
						{title}
					</span>
					<Circle
						className={cn(
							"size-2 shrink-0 fill-current",
							status.connected
								? "text-emerald-500"
								: "text-muted-foreground/60",
						)}
						aria-label={statusLabel}
					/>
				</div>
				{trailing}
			</div>
		</header>
	);
}
