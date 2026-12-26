import { Zap } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ComposerModelSelector } from "@/components/agent/composer/composer-model-selector";
import { PromptInputButton } from "@/components/agent/composer/prompt-input";
import type { GroupedModel } from "@/components/agent/hooks/use-agent-config";
import type { AgentEffortChoice, AgentModelChoice } from "@/lib/agent";
import { cn } from "@/lib/core/utils";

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

/** Session config row under the pane header: model (including effort), fast. */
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
		</div>
	);
}
