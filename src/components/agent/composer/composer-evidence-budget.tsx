import { ChevronDown, TextSearch } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { InputGroupButton } from "@/components/ui/input-group";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import {
	DEFAULT_EVIDENCE_FULL_CHARS,
	EVIDENCE_FULL_CHARS_PRESETS,
} from "@/lib/agent/context-request";
import { cn } from "@/lib/core/utils";

/** Per-turn evidence cap. The next message returns to the default. */
export function ComposerEvidenceBudget({
	value,
	disabled,
	onChange,
}: {
	value: number;
	disabled?: boolean;
	onChange: (value: number) => void;
}) {
	const { t, i18n } = useTranslation("agent");
	const format = new Intl.NumberFormat(i18n.language);
	const raised = value !== DEFAULT_EVIDENCE_FULL_CHARS;
	return (
		<DropdownMenu>
			<Tooltip>
				<TooltipTrigger asChild>
					<DropdownMenuTrigger asChild>
						<InputGroupButton
							type="button"
							variant="ghost"
							size="sm"
							disabled={disabled}
							aria-label={t("composer.evidenceBudget.label", {
								value: format.format(value),
							})}
							className={cn(
								"h-7 min-w-0 max-w-[9rem] shrink gap-1 px-1.5 text-sm font-medium",
								raised ? "text-foreground" : "text-muted-foreground",
							)}
						>
							<TextSearch className="size-3.5 shrink-0" aria-hidden />
							<span className="min-w-0 truncate">{format.format(value)}</span>
							<ChevronDown className="size-3 shrink-0 opacity-70" />
						</InputGroupButton>
					</DropdownMenuTrigger>
				</TooltipTrigger>
				<TooltipContent>{t("composer.evidenceBudget.tooltip")}</TooltipContent>
			</Tooltip>
			<DropdownMenuContent align="start" className="min-w-44 p-1.5">
				<DropdownMenuRadioGroup
					value={String(value)}
					onValueChange={(next) => {
						const preset = EVIDENCE_FULL_CHARS_PRESETS.find(
							(item) => String(item) === next,
						);
						if (preset !== undefined) onChange(preset);
					}}
				>
					{EVIDENCE_FULL_CHARS_PRESETS.map((preset) => {
						const hint =
							preset === DEFAULT_EVIDENCE_FULL_CHARS
								? t("composer.evidenceBudget.default")
								: t("composer.evidenceBudget.raised");
						return (
							<DropdownMenuRadioItem
								key={preset}
								value={String(preset)}
								className="justify-between gap-3 rounded-md"
							>
								<span className="tabular-nums">{format.format(preset)}</span>
								<span className="text-muted-foreground text-xs">{hint}</span>
							</DropdownMenuRadioItem>
						);
					})}
				</DropdownMenuRadioGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
