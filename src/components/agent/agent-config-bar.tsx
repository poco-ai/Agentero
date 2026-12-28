import {
	Check,
	Lock,
	Shield,
	ShieldCheck,
	ShieldQuestionMark,
	Zap,
} from "lucide-react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { ComposerModelSelector } from "@/components/agent/composer/composer-model-selector";
import { PromptInputButton } from "@/components/agent/composer/prompt-input";
import type { GroupedModel } from "@/components/agent/hooks/use-agent-config";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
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
 * Compact permission-mode & context-scope selector shared by the rail config
 * bar and the workspace composer footer so users can inspect and switch modes
 * without leaving the Agent pane.
 */
export function ComposerPermissionToggle({
	side = "bottom",
}: {
	side?: "top" | "bottom";
}) {
	const { t } = useTranslation("agent");
	const [open, setOpen] = useState(false);
	const strictScopeId = useId();
	const mode = useSettings((s) => s.agentPermissionMode);
	const strictScope = useSettings((s) => s.agentStrictContextScope);
	const shortLabel = t(`permission.control.short.${mode}`);
	const tooltipText = strictScope
		? t("permission.control.tooltipStrict", { mode: shortLabel })
		: t("permission.control.tooltip", { mode: shortLabel });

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
							<span className="truncate">{shortLabel}</span>
							{strictScope ? (
								<Lock className="size-3 shrink-0 opacity-75" aria-hidden />
							) : null}
						</PromptInputButton>
					</PopoverTrigger>
				</TooltipTrigger>
				<TooltipContent side={side}>{tooltipText}</TooltipContent>
			</Tooltip>
			<PopoverContent
				align="end"
				side={side}
				className="w-72 gap-2 p-2.5 text-xs"
			>
				<div className="px-1 font-medium text-foreground">
					{t("permission.control.title")}
				</div>
				<div className="flex flex-col gap-1">
					{PERMISSION_MODES.map((option) => {
						const selected = mode === option;
						return (
							<button
								key={option}
								type="button"
								data-permission-mode={option}
								aria-pressed={selected}
								onClick={() => {
									patchSettings({ agentPermissionMode: option });
								}}
								className={cn(
									"flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring",
									selected
										? "bg-accent text-accent-foreground"
										: "hover:bg-muted/70 text-foreground",
								)}
							>
								<PermissionModeIcon
									mode={option}
									className={cn(
										"mt-0.5 size-3.5 shrink-0",
										option === "auto"
											? "text-amber-600 dark:text-amber-400"
											: "text-muted-foreground",
									)}
								/>
								<span className="min-w-0 flex-1">
									<span className="block font-medium leading-snug">
										{t(`permission.control.modes.${option}.label`)}
									</span>
									<span className="block text-[11px] leading-snug text-muted-foreground">
										{t(`permission.control.modes.${option}.description`)}
									</span>
								</span>
								{selected ? (
									<Check
										className="mt-0.5 size-3.5 shrink-0 text-foreground"
										aria-hidden
									/>
								) : null}
							</button>
						);
					})}
				</div>
				<div className="border-t border-border/60 pt-2">
					<div className="flex items-start justify-between gap-2 px-1">
						<label htmlFor={strictScopeId} className="min-w-0 cursor-pointer">
							<span className="block font-medium leading-snug text-foreground">
								{t("permission.control.strictScope.label")}
							</span>
							<span className="block text-[11px] leading-snug text-muted-foreground">
								{t("permission.control.strictScope.description")}
							</span>
						</label>
						<Switch
							id={strictScopeId}
							checked={strictScope}
							onCheckedChange={(v) =>
								patchSettings({ agentStrictContextScope: v })
							}
						/>
					</div>
				</div>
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
			aria-pressed={fastEnabled}
			onClick={onToggle}
			tooltip={{
				content: t("composer.fastToggle"),
				side: "bottom",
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

/** Session config row under the pane header: model (including effort), fast, permission. */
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
		<div
			role="toolbar"
			className="flex h-9 min-w-0 shrink-0 select-none items-center gap-1 overflow-hidden border-b bg-muted/15 px-3"
			aria-label={t("configBar.label")}
		>
			<div className="flex min-w-0 flex-1 flex-nowrap items-center gap-1 overflow-hidden">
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
			<ComposerPermissionToggle side="bottom" />
		</div>
	);
}
