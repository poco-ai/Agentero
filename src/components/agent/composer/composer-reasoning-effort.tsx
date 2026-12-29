import { ChevronDown } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import type { AgentEffortChoice } from "@/lib/agent";

/** Compact effort control beside the current model; labels come from ACP. */
export function ComposerReasoningEffort({
	options,
	value,
	disabled,
	onChange,
}: {
	options: AgentEffortChoice[];
	value: string | null;
	disabled: boolean;
	onChange: (id: string) => void;
}) {
	const { t } = useTranslation("agent");
	const selected = options.find((option) => option.id === value);
	if (!value) return null;
	return (
		<DropdownMenu>
			<Tooltip>
				<TooltipTrigger asChild>
					<DropdownMenuTrigger asChild>
						<Button
							variant="ghost"
							size="sm"
							type="button"
							disabled={disabled}
							aria-label={t("composer.effort.label")}
							className="min-w-0 max-w-[40%] gap-1 px-1.5 text-sm text-muted-foreground"
						>
							<span className="truncate">{selected?.name || value}</span>
							<ChevronDown className="size-3 shrink-0 opacity-70" />
						</Button>
					</DropdownMenuTrigger>
				</TooltipTrigger>
				<TooltipContent>{t("composer.effort.label")}</TooltipContent>
			</Tooltip>
			<DropdownMenuContent align="start" className="min-w-28">
				<DropdownMenuRadioGroup value={value} onValueChange={onChange}>
					{options.map((effort) => (
						<DropdownMenuRadioItem key={effort.id} value={effort.id}>
							{effort.name || effort.id}
						</DropdownMenuRadioItem>
					))}
				</DropdownMenuRadioGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
