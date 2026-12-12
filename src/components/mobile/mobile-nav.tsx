import { Library, MessagesSquare, Rss } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import agenteroLogo from "@/assets/agentero-logo.svg";
import { cn } from "@/lib/core/utils";

export type MobileTab = "library" | "feed" | "agent";

export function MobileBrand({ onClick }: { onClick?: () => void }) {
	const { t } = useTranslation("mobile");
	const logo = <img src={agenteroLogo} alt="Agentero" className="size-8" />;
	return onClick ? (
		<button
			type="button"
			className="grid size-11 shrink-0 place-items-center rounded-full"
			aria-label={t("settings.menu")}
			onClick={onClick}
		>
			{logo}
		</button>
	) : (
		logo
	);
}

export function MobileNav({
	tab,
	onTab,
	onMenu,
	pending,
	reading,
	children,
}: {
	tab: MobileTab;
	onTab: (tab: MobileTab) => void;
	onMenu: () => void;
	pending: number;
	reading: boolean;
	children: ReactNode;
}) {
	const { t } = useTranslation("mobile");
	return (
		<nav
			aria-label={t("tabs.navigation")}
			className={cn(
				"order-last shrink-0 select-none items-center border-t px-2 py-1 md:order-first md:flex md:w-20 md:flex-col md:gap-2 md:border-t-0 md:border-r md:py-3",
				reading ? "hidden" : "flex",
			)}
		>
			<div className="mb-4 hidden md:block">
				<MobileBrand onClick={onMenu} />
			</div>
			{(["library", "feed", "agent"] as const).map((id) => {
				const Icon =
					id === "library" ? Library : id === "feed" ? Rss : MessagesSquare;
				return (
					<button
						key={id}
						type="button"
						className="mobile-tab"
						onClick={() => onTab(id)}
						aria-current={tab === id ? "page" : undefined}
					>
						<Icon className="size-5" strokeWidth={id === tab ? 2.3 : 1.8} />
						<span>{t(`tabs.${id}`)}</span>
						{id === "agent" && pending > 0 && (
							<span className="absolute top-0 left-[55%] min-w-5 rounded-full bg-primary px-1 text-primary-foreground text-xs leading-5">
								<span aria-hidden>{pending}</span>
								<span className="sr-only">
									{t("mobileShell.pending", { count: pending })}
								</span>
							</span>
						)}
					</button>
				);
			})}
			{children}
		</nav>
	);
}
