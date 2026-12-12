import { Check, ChevronDown } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/core/utils";
import {
	matchOpenAiCompatibleTranslatePreset,
	OPENAI_COMPATIBLE_TRANSLATE_PRESETS,
	type OpenAiCompatibleTranslatePreset,
} from "@/lib/translate";

/**
 * Editable Base URL input with a preset dropdown for OpenAI-compatible
 * translation endpoints. Selecting a preset fills both Base URL and model.
 */
export function TranslateBaseUrlInput({
	id,
	value,
	placeholder,
	className,
	inputClassName,
	onChange,
	onBlur,
	onSelectPreset,
}: {
	id?: string;
	value: string;
	placeholder?: string;
	className?: string;
	inputClassName?: string;
	onChange: (value: string) => void;
	onBlur?: () => void;
	onSelectPreset: (preset: OpenAiCompatibleTranslatePreset) => void;
}) {
	const { t } = useTranslation("settings");
	const matchedPreset = matchOpenAiCompatibleTranslatePreset(value);

	return (
		<div className={cn("relative", className)}>
			<Input
				id={id}
				value={value}
				onChange={(e) => onChange(e.target.value)}
				onBlur={onBlur}
				placeholder={placeholder}
				className={cn(inputClassName, "w-full pr-7")}
				spellCheck={false}
				autoComplete="off"
			/>
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<Button
						type="button"
						variant="ghost"
						size="icon-xs"
						className="absolute top-1/2 right-1 size-6 -translate-y-1/2 text-muted-foreground hover:text-foreground"
						aria-label={t("translate.providerConfig.baseUrl.presetsAria")}
						title={t("translate.providerConfig.baseUrl.presetsAria")}
					>
						<ChevronDown className="size-3.5" aria-hidden />
					</Button>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end" className="w-auto min-w-64 max-w-80">
					{OPENAI_COMPATIBLE_TRANSLATE_PRESETS.map((preset) => {
						const selected = matchedPreset?.id === preset.id;
						return (
							<DropdownMenuItem
								key={preset.id}
								className="flex items-start justify-between gap-2 py-1.5"
								onSelect={() => onSelectPreset(preset)}
							>
								<span className="flex min-w-0 flex-col">
									<span className="truncate font-medium text-xs">
										{t(
											`translate.providerConfig.baseUrl.presets.${preset.nameKey}` as "translate.providerConfig.baseUrl.presets.openai",
										)}
									</span>
									<span className="truncate font-mono text-[11px] text-muted-foreground">
										{preset.model
											? `${preset.baseUrl} · ${preset.model}`
											: preset.baseUrl}
									</span>
								</span>
								{selected ? (
									<Check
										className="mt-0.5 size-3.5 shrink-0 text-primary"
										aria-hidden
									/>
								) : null}
							</DropdownMenuItem>
						);
					})}
				</DropdownMenuContent>
			</DropdownMenu>
		</div>
	);
}
