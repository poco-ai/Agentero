import {
	Check,
	Shield,
	ShieldCheck,
	ShieldQuestionMark,
	Zap,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ComposerModelSelector } from "@/components/agent/composer/composer-model-selector";
import { PromptInputButton } from "@/components/agent/composer/prompt-input";
import type { GroupedModel } from "@/components/agent/hooks/use-agent-config";
import {
	Item,
	ItemContent,
	ItemDescription,
	ItemGroup,
	ItemMedia,
	ItemTitle,
} from "@/components/ui/item";
import {
	Popover,
	PopoverContent,
	PopoverTitle,
	PopoverTrigger,
} from "@/components/ui/popover";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { useSettings } from "@/hooks/use-app-stores";
import type { AgentEffortChoice, AgentModelChoice } from "@/lib/agent";
import { cn } from "@/lib/core/utils";
import { type AgentPermissionMode, patchSettings } from "@/lib/settings";

export type AgentConfigBarProps = {
	modelSelectorOpen: boolean;
	onModelSelectorOpenChange: (open: boolean) => void;
	models: AgentModelChoice[];
	groupedModels: GroupedModel[];
	modelId: string | null;
	selectedModelName: string | null;
	favoriteIds: string[];
	warming: boolean;
	onPickModel: (id: string) => void;
	onToggleFavorite: (id: string) => void;
	effortOptions: AgentEffortChoice[];
	reasoningEffort: string | null;
	onReasoningEffortChange: (id: string) => void;
	fastAvailable: boolean;
	fastEnabled: boolean;
	onFastEnabledToggle: () => void;
};

const PERMISSION_MODES: readonly AgentPermissionMode[] = [
	"restricted",
	"ask",
	"auto",
];

function PermissionModeIcon({
	mode,
	className,
}: {
	mode: AgentPermissionMode;
	className?: string;
}) {
	if (mode === "auto") {
		return <ShieldCheck className={className} aria-hidden />;
	}
	if (mode === "ask") {
		return <ShieldQuestionMark className={className} aria-hidden />;
	}
	return <Shield className={className} aria-hidden />;
}

/**
 * Compact permission-mode selector shared by the rail config bar and the
 * workspace composer footer so users can inspect and switch modes without
 * leaving the Agent pane.
 */
export function ComposerPermissionToggle({
	side = "bottom",
}: {
	side?: "top" | "bottom";
}) {
	const { t } = useTranslation("agent");
	const [open, setOpen] = useState(false);
	const mode = useSettings((s) => s.agentPermissionMode);
	const shortLabel = t(`permission.control.short.${mode}`);
	const tooltipText = t("permission.control.tooltip", { mode: shortLabel });

	return (
		<Popover open={open} onOpenChange={setOpen}>
			<Tooltip>
				<TooltipTrigger asChild>
					<PopoverTrigger asChild>
						<PromptInputButton
							type="button"
							size="sm"
							aria-label={t("permission.control.aria", { mode: shortLabel })}
							className={cn(
								"h-7 shrink-0 gap-1 px-1.5 text-xs font-medium",
								mode === "auto"
									? "text-amber-600 hover:text-amber-600 dark:text-amber-400 dark:hover:text-amber-400"
									: mode === "ask"
										? "text-foreground"
										: "text-muted-foreground hover:text-foreground",
							)}
						>
							<PermissionModeIcon mode={mode} className="size-3.5 shrink-0" />
							<span className="hidden truncate @min-[18rem]/composer:inline">
								{shortLabel}
							</span>
						</PromptInputButton>
					</PopoverTrigger>
				</TooltipTrigger>
				<TooltipContent side={side}>{tooltipText}</TooltipContent>
			</Tooltip>
			<PopoverContent
				align="end"
				side={side}
				collisionPadding={8}
				aria-label={t("permission.control.title")}
				className="max-h-(--radix-popover-content-available-height) w-80 max-w-[calc(100vw-1rem)] gap-1 overflow-y-auto overscroll-contain p-1.5"
			>
				<PopoverTitle className="px-2 pt-0.5 text-xs">
					{t("permission.control.title")}
				</PopoverTitle>
				<ItemGroup
					role="group"
					aria-label={t("permission.control.title")}
					className="has-data-[size=xs]:gap-0.5"
				>
					{PERMISSION_MODES.map((option) => {
						const selected = mode === option;
						return (
							<Item
								key={option}
								asChild
								size="xs"
								className="flex-nowrap items-start px-2 py-1.5 text-left hover:bg-muted/70 aria-pressed:bg-accent aria-pressed:text-accent-foreground"
							>
								<button
									type="button"
									data-permission-mode={option}
									aria-pressed={selected}
									onClick={() => {
										patchSettings({ agentPermissionMode: option });
										setOpen(false);
									}}
								>
									<ItemMedia>
										<PermissionModeIcon
											mode={option}
											className={cn(
												"size-3.5",
												option === "auto"
													? "text-amber-600 dark:text-amber-400"
													: "text-muted-foreground",
											)}
										/>
									</ItemMedia>
									<ItemContent className="min-w-0">
										<ItemTitle className="text-xs">
											{t(`permission.control.modes.${option}.label`)}
										</ItemTitle>
										<ItemDescription className="line-clamp-none leading-snug">
											{t(`permission.control.modes.${option}.description`)}
										</ItemDescription>
									</ItemContent>
									{selected ? (
										<Check
											className="mt-0.5 size-3.5 shrink-0 text-foreground"
											aria-hidden
										/>
									) : null}
								</button>
							</Item>
						);
					})}
				</ItemGroup>
			</PopoverContent>
		</Popover>
	);
}

/** Fast-mode toggle, shared by the rail config bar and the workspace composer foot. */
export function ComposerFastToggle({
	fastAvailable,
	fastEnabled,
	onToggle,
}: {
	fastAvailable: boolean;
	fastEnabled: boolean;
	onToggle: () => void;
}) {
	const { t } = useTranslation("agent");
	if (!fastAvailable) return null;
	return (
		<PromptInputButton
			type="button"
			className={cn(
				"size-7 text-foreground",
				fastEnabled && "text-amber-500 hover:text-amber-500",
			)}
			aria-label={t("composer.fastToggle")}
			aria-pressed={fastEnabled}
			onClick={onToggle}
			tooltip={{
				content: t("composer.fastToggle"),
				side: "top",
			}}
		>
			<Zap
				className={cn(
					"size-3.5",
					fastEnabled &&
						"fill-amber-400 text-amber-500 dark:fill-amber-300 dark:text-amber-300",
				)}
			/>
		</PromptInputButton>
	);
}

/** Model, effort and permission controls in every expanded composer. */
export function AgentConfigBar({
	modelSelectorOpen,
	onModelSelectorOpenChange,
	models,
	groupedModels,
	modelId,
	selectedModelName,
	favoriteIds,
	warming,
	onPickModel,
	onToggleFavorite,
	effortOptions,
	reasoningEffort,
	onReasoningEffortChange,
	fastAvailable,
	fastEnabled,
	onFastEnabledToggle,
}: AgentConfigBarProps) {
	const { t } = useTranslation("agent");

	return (
		<fieldset
			className="flex min-w-0 flex-1 select-none items-center gap-1"
			aria-label={t("configBar.label")}
		>
			<div className="flex min-w-0 flex-nowrap items-center gap-1">
				<ComposerModelSelector
					open={modelSelectorOpen}
					onOpenChange={onModelSelectorOpenChange}
					models={models}
					groupedModels={groupedModels}
					modelId={modelId}
					selectedModelName={selectedModelName}
					favoriteIds={favoriteIds}
					warming={warming}
					onPickModel={onPickModel}
					onToggleFavorite={onToggleFavorite}
					effortOptions={effortOptions}
					reasoningEffort={reasoningEffort}
					onReasoningEffortChange={onReasoningEffortChange}
				/>
				<ComposerFastToggle
					fastAvailable={fastAvailable}
					fastEnabled={fastEnabled}
					onToggle={onFastEnabledToggle}
				/>
			</div>
			<ComposerPermissionToggle side="top" />
		</fieldset>
	);
}
