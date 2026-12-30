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
import {
	Context,
	ContextContent,
	ContextTrigger,
} from "@/components/agent/elements/context";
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
import { Progress } from "@/components/ui/progress";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { useSettings } from "@/hooks/use-app-stores";
import { formatTokenCount } from "@/lib/activity/board";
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
	onPickModel: (id: string, effortId?: string) => void;
	onToggleFavorite: (id: string) => void;
	effortOptions: AgentEffortChoice[];
	reasoningEffort: string | null;
	onReasoningEffortChange: (id: string) => void;
	fastAvailable: boolean;
	fastEnabled: boolean;
	onFastEnabledToggle: () => void;
	usage: { used: number; size: number } | null;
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

const CONTEXT_RING_RADIUS = 7;
const CONTEXT_RING_CIRCUMFERENCE = 2 * Math.PI * CONTEXT_RING_RADIUS;

function ComposerContextMeter({
	usage,
}: {
	usage: { used: number; size: number };
}) {
	const { t } = useTranslation("agent");
	const maxTokens = Math.max(0, usage.size);
	const usedTokens = Math.max(0, usage.used);
	if (maxTokens <= 0) return null;
	const ratio = Math.min(1, usedTokens / maxTokens);
	const percent = Math.round(ratio * 100);
	const remainingTokens = Math.max(0, maxTokens - usedTokens);
	const dashOffset = CONTEXT_RING_CIRCUMFERENCE * (1 - ratio);
	const toneClass =
		percent >= 90
			? "text-destructive"
			: percent >= 75
				? "text-amber-500"
				: "text-foreground/75";
	const usedText = formatTokenCount(usedTokens);
	const totalText = formatTokenCount(maxTokens);
	const remainingText = formatTokenCount(remainingTokens);

	return (
		<Context usedTokens={usedTokens} maxTokens={maxTokens}>
			<ContextTrigger>
				<PromptInputButton
					type="button"
					className="size-7 shrink-0 rounded-full"
					aria-label={t("composer.context.aria", {
						percent,
						used: usedText,
						total: totalText,
					})}
				>
					<svg
						width="18"
						height="18"
						viewBox="0 0 18 18"
						aria-hidden
						className={toneClass}
					>
						<circle
							cx="9"
							cy="9"
							r={CONTEXT_RING_RADIUS}
							fill="none"
							stroke="currentColor"
							strokeWidth="2"
							opacity="0.2"
						/>
						<circle
							cx="9"
							cy="9"
							r={CONTEXT_RING_RADIUS}
							fill="none"
							stroke="currentColor"
							strokeWidth="2"
							strokeLinecap="round"
							strokeDasharray={`${CONTEXT_RING_CIRCUMFERENCE} ${CONTEXT_RING_CIRCUMFERENCE}`}
							strokeDashoffset={dashOffset}
							style={{
								transform: "rotate(-90deg)",
								transformOrigin: "center",
							}}
						/>
					</svg>
				</PromptInputButton>
			</ContextTrigger>
			<ContextContent
				side="top"
				align="end"
				sideOffset={8}
				className="w-64 rounded-xl border border-(--hairline) bg-popover p-3 text-popover-foreground shadow-raised"
			>
				<div className="space-y-2.5">
					<p className="font-medium text-muted-foreground text-xs">
						{t("composer.context.title")}
					</p>
					<div className="flex items-baseline justify-between gap-3 text-xs">
						<span className="font-medium text-foreground tabular-nums">
							{t("composer.context.usedPercent", { percent })}
						</span>
						<span className="text-muted-foreground tabular-nums">
							{t("composer.context.tokenRatio", {
								used: usedText,
								total: totalText,
							})}
						</span>
					</div>
					<Progress value={percent} className="h-1.5 bg-muted" />
					<div className="space-y-1.5 pt-0.5 text-xs">
						<div className="flex items-center justify-between gap-3">
							<span className="flex items-center gap-2 text-foreground/90">
								<span
									className="size-2 shrink-0 rounded-full bg-foreground/65"
									aria-hidden
								/>
								{t("composer.context.used")}
							</span>
							<span className="text-muted-foreground tabular-nums">
								{usedText}
							</span>
						</div>
						<div className="flex items-center justify-between gap-3">
							<span className="flex items-center gap-2 text-foreground/90">
								<span
									className="size-2 shrink-0 rounded-full ring-1 ring-inset ring-foreground/45"
									aria-hidden
								/>
								{t("composer.context.available")}
							</span>
							<span className="text-muted-foreground tabular-nums">
								{remainingText}
							</span>
						</div>
					</div>
				</div>
			</ContextContent>
		</Context>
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
	usage,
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
			<div className="ml-auto flex shrink-0 items-center gap-1">
				<ComposerPermissionToggle side="top" />
				{usage && usage.size > 0 ? (
					<ComposerContextMeter usage={usage} />
				) : null}
			</div>
		</fieldset>
	);
}
