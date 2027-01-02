import { Check, ChevronDown, Settings } from "lucide-react";
import {
	memo,
	type KeyboardEvent as ReactKeyboardEvent,
	type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { AgentOption } from "@/lib/agent/chat-state";
import { AgentLogo } from "./agent-logo";

export function getAgentCycleDirection(event: {
	ctrlKey: boolean;
	metaKey: boolean;
	altKey: boolean;
	shiftKey: boolean;
	key: string;
	code: string;
	isComposing?: boolean;
	nativeEvent?: { isComposing?: boolean };
}): 1 | -1 | null {
	if (
		!event.ctrlKey ||
		event.metaKey ||
		event.altKey ||
		event.shiftKey ||
		event.isComposing ||
		event.nativeEvent?.isComposing
	) {
		return null;
	}
	if (event.code === "Period" || event.key === "." || event.key === "。") {
		return 1;
	}
	if (event.code === "Comma" || event.key === "," || event.key === "，") {
		return -1;
	}
	return null;
}

export const AgentSwitcher = memo(function AgentSwitcher({
	options,
	selected,
	selectedAgentId,
	disabled,
	onSelect,
	onCycleAgent,
	onOpenAgentSettings,
	trigger,
	align = "start",
	side = "bottom",
}: {
	options: AgentOption[];
	selected: AgentOption | null | undefined;
	selectedAgentId: string | null;
	disabled: boolean;
	onSelect: (opt: AgentOption) => void;
	onCycleAgent?: (direction: 1 | -1) => void;
	onOpenAgentSettings?: () => void;
	/**
	 * Custom trigger (e.g. the Agent workspace headline). It must be a DOM
	 * element, because the menu attaches its trigger props and ref to it. The
	 * default is the rail's compact button.
	 */
	trigger?: ReactNode;
	/** Menu edge that lines up with the trigger's. */
	align?: "start" | "center" | "end";
	/** Preferred side relative to the trigger. */
	side?: "top" | "right" | "bottom" | "left";
}) {
	const { t } = useTranslation("agent");

	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild disabled={disabled}>
				{trigger ?? (
					<Button
						type="button"
						variant="ghost"
						size="sm"
						className="h-7 min-w-0 max-w-[9rem] shrink gap-1 px-1.5 font-medium text-sm leading-none"
						aria-label={t("switchAgent")}
						title={`${t("switchAgent")} · ${t("roles.shortcutHint")}`}
					>
						{selected ? <AgentLogo template={selected.template} /> : null}
						<span className="min-w-0 truncate">
							{selected?.name ?? t("defaultName")}
						</span>
						<ChevronDown className="size-3 shrink-0 opacity-70" />
					</Button>
				)}
			</DropdownMenuTrigger>
			<DropdownMenuContent
				side={side}
				align={align}
				sideOffset={side === "right" ? 8 : 4}
				collisionPadding={8}
				onKeyDown={(event: ReactKeyboardEvent<HTMLDivElement>) => {
					if (disabled || options.length <= 1 || !onCycleAgent) return;
					const direction = getAgentCycleDirection(event);
					if (direction === null) return;
					event.preventDefault();
					onCycleAgent(direction);
				}}
				className="flex max-h-[min(22rem,var(--radix-dropdown-menu-content-available-height))] min-w-[200px] flex-col overflow-hidden"
			>
				<DropdownMenuLabel className="flex shrink-0 items-center justify-between gap-3 text-xs text-muted-foreground">
					{t("agentMenu.title")}
					{options.length > 1 && (
						<span className="font-normal">{t("roles.shortcutHint")}</span>
					)}
				</DropdownMenuLabel>
				<div className="agentero-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain">
					{options.length === 0 ? (
						<div className="px-2 py-1.5 text-muted-foreground text-xs">
							{t("agentMenu.empty")}
						</div>
					) : (
						options.map((opt) => {
							const isActive =
								selected?.key === opt.key ||
								(opt.id !== null && opt.id === selectedAgentId);
							return (
								<DropdownMenuItem
									key={opt.key}
									className="flex items-center justify-between gap-2"
									onSelect={() => onSelect(opt)}
								>
									<span className="flex min-w-0 items-center gap-2">
										<AgentLogo template={opt.template} />
										<span className="min-w-0 truncate">{opt.name}</span>
									</span>
									{isActive ? (
										<Check className="size-3.5 shrink-0 opacity-80" />
									) : null}
								</DropdownMenuItem>
							);
						})
					)}
				</div>
				{onOpenAgentSettings && (
					<div className="shrink-0">
						<DropdownMenuSeparator />
						<DropdownMenuItem onSelect={onOpenAgentSettings}>
							<Settings />
							{t("agentMenu.openSettings")}
						</DropdownMenuItem>
					</div>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	);
});
