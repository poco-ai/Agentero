import { Compass, Library } from "lucide-react";
import { useTranslation } from "react-i18next";
import { AgentLogo } from "@/components/agent/agent-logo";
import type { AgentTemplate } from "@/lib/agent";
import { cn } from "@/lib/core/utils";

export type MobileTab = "library" | "discover" | "agent";

const TABS: MobileTab[] = ["library", "discover", "agent"];
const TAB_GAP = "0.25rem";

export function MobileNav({
	tab,
	onTab,
	variant = "rail",
	agentTemplate,
}: {
	tab: MobileTab;
	onTab: (tab: MobileTab) => void;
	variant?: "rail" | "bottom";
	agentTemplate?: AgentTemplate | string | null;
}) {
	const { t } = useTranslation("mobile");
	const activeIndex = Math.max(0, TABS.indexOf(tab));

	if (variant === "bottom") {
		return (
			<nav
				aria-label={t("tabs.navigation")}
				className="shrink-0 select-none border-t bg-background/85 px-2 pt-1.5 pb-[max(0.5rem,env(safe-area-inset-bottom))] backdrop-blur-xl supports-[backdrop-filter]:bg-background/72 md:hidden"
			>
				<div className="mx-auto grid max-w-md grid-cols-3 gap-1">
					{TABS.map((id) => {
						const active = tab === id;
						return (
							<button
								key={id}
								type="button"
								onClick={() => onTab(id)}
								aria-current={active ? "page" : undefined}
								className={cn(
									"relative flex min-h-12 flex-col items-center justify-center gap-0.5 rounded-xl px-2 py-1 outline-none transition-all duration-150 active:scale-[0.95] focus-visible:ring-1 focus-visible:ring-ring",
									active
										? "text-foreground"
										: "text-muted-foreground hover:text-foreground",
								)}
							>
								<span
									className={cn(
										"grid size-7 place-items-center rounded-full transition-colors",
										active && "bg-primary/10 text-primary",
									)}
								>
									<TabIcon
										id={id}
										active={active}
										agentTemplate={agentTemplate}
									/>
								</span>
								<span
									className={cn(
										"text-[11px] leading-tight tracking-[0.01em]",
										active ? "font-semibold" : "font-medium",
									)}
								>
									{t(`tabs.${id}`)}
								</span>
							</button>
						);
					})}
				</div>
			</nav>
		);
	}

	return (
		<nav
			aria-label={t("tabs.navigation")}
			className="relative mt-8 flex select-none flex-col gap-1"
		>
			<span
				aria-hidden
				className="absolute inset-x-0 top-0 rounded-xl bg-muted/90 transition-transform duration-200 ease-out"
				style={{
					height: `calc((100% - ${TABS.length - 1} * ${TAB_GAP}) / ${TABS.length})`,
					transform: `translateY(calc(${activeIndex} * (100% + ${TAB_GAP})))`,
				}}
			/>
			{TABS.map((id) => {
				const active = tab === id;
				return (
					<button
						key={id}
						type="button"
						onClick={() => onTab(id)}
						title={t(`tabs.${id}`)}
						aria-label={t(`tabs.${id}`)}
						aria-current={active ? "page" : undefined}
						className={cn(
							"relative flex size-11 items-center justify-center rounded-xl outline-none transition-colors active:scale-[0.96] focus-visible:ring-1 focus-visible:ring-ring",
							active
								? "font-medium text-foreground"
								: "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
						)}
					>
						<TabIcon id={id} active={active} agentTemplate={agentTemplate} />
					</button>
				);
			})}
		</nav>
	);
}

function TabIcon({
	id,
	active,
	agentTemplate,
}: {
	id: MobileTab;
	active: boolean;
	agentTemplate?: AgentTemplate | string | null;
}) {
	if (id === "agent") {
		return (
			<AgentLogo
				template={agentTemplate}
				className="size-5"
				iconClassName="size-5"
				plain
			/>
		);
	}
	if (id === "discover") {
		return (
			<Compass className="size-5 shrink-0" strokeWidth={active ? 2.25 : 1.85} />
		);
	}
	return (
		<Library className="size-5 shrink-0" strokeWidth={active ? 2.25 : 1.85} />
	);
}
