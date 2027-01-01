import {
	Check,
	ChevronRight,
	PanelRight,
	Search,
	Shield,
	ShieldCheck,
	ShieldQuestionMark,
	Star,
	X,
	Zap,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ComposerAddExtraSection } from "@/components/agent/composer/composer-add-menu";
import {
	ComposerModelSelector,
	resolveActiveEffortLabel,
	resolveSelectedModelFamily,
} from "@/components/agent/composer/composer-model-selector";
import { PromptInputButton } from "@/components/agent/composer/prompt-input";
import {
	Context,
	ContextContent,
	ContextTrigger,
} from "@/components/agent/elements/context";
import type { GroupedModel } from "@/components/agent/hooks/use-agent-config";
import { ModelFamilyLogo } from "@/components/agent/model-family-logo";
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
import { detectModelFamily } from "@/lib/agent/model-family";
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

function PermissionModeList({ onSelected }: { onSelected?: () => void }) {
	const { t } = useTranslation("agent");
	const mode = useSettings((s) => s.agentPermissionMode);
	return (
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
								onSelected?.();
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
	);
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
				<PermissionModeList onSelected={() => setOpen(false)} />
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

export function ComposerContextMeter({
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
				className="w-64 rounded-xl p-3"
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

function DockModelPanel({
	models,
	groupedModels,
	modelId,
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
	onClose,
}: Omit<
	AgentConfigBarProps,
	| "modelSelectorOpen"
	| "onModelSelectorOpenChange"
	| "selectedModelName"
	| "usage"
> & {
	onClose: () => void;
}) {
	const { t } = useTranslation("agent");
	const [query, setQuery] = useState("");
	const [hoveredModel, setHoveredModel] = useState<{
		id: string;
		selected: boolean;
		bottomOffset: number;
	} | null>(null);
	const panelRef = useRef<HTMLDivElement>(null);
	const normalizedQuery = query.trim().toLowerCase();
	const customModelId = query.trim();
	const canUseCustomModel =
		customModelId.length > 0 &&
		!models.some(
			(m) =>
				m.id === customModelId ||
				m.name.trim().toLowerCase() === normalizedQuery,
		);
	const activeEffortLabel = resolveActiveEffortLabel(
		effortOptions,
		reasoningEffort,
	);
	const visibleGroups = normalizedQuery
		? groupedModels
				.map((group) => ({
					...group,
					items: group.items.filter(
						(model) =>
							model.name.toLowerCase().includes(normalizedQuery) ||
							model.id.toLowerCase().includes(normalizedQuery),
					),
				}))
				.filter((group) => group.items.length > 0)
		: groupedModels;
	const hasEffort = effortOptions.length > 0;
	const selectModel = (id: string, effortId?: string) => {
		if (effortId) {
			if (id === modelId) onReasoningEffortChange(effortId);
			else onPickModel(id, effortId);
		} else {
			onPickModel(id);
		}
		onClose();
	};

	return (
		<div
			ref={panelRef}
			className="relative w-64 min-w-56"
			onPointerLeave={() => setHoveredModel(null)}
		>
			<div className="px-1 pt-0.5 pb-1">
				<div className="flex items-center gap-1.5 rounded-md border border-(--hairline) bg-background/60 px-2 py-1 transition-[border-color,box-shadow] duration-(--motion-duration-fast) ease-(--motion-ease-out) focus-within:border-ring/60 focus-within:ring-2 focus-within:ring-ring/25">
					<Search className="size-3 shrink-0 text-muted-foreground" />
					<input
						type="text"
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						placeholder={t("models.searchOrCustomPlaceholder")}
						className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
						onKeyDown={(e) => {
							if (e.key === "Escape") return;
							if (e.key === "Enter" && !e.nativeEvent.isComposing) {
								e.preventDefault();
								e.stopPropagation();
								const firstMatch = visibleGroups[0]?.items[0];
								if (firstMatch) selectModel(firstMatch.id);
								else if (canUseCustomModel) selectModel(customModelId);
								return;
							}
							e.stopPropagation();
						}}
					/>
					{query ? (
						<button
							type="button"
							aria-label={t("models.clearSearch")}
							onClick={() => setQuery("")}
							className="apple-press flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
						>
							<X className="size-3" aria-hidden />
						</button>
					) : null}
				</div>
			</div>
			<div className="agentero-scroll max-h-[min(18rem,50dvh)] overflow-y-auto overflow-x-hidden">
				{visibleGroups.map((group, groupIndex) => (
					<div key={group.id}>
						{groupIndex > 0 ? (
							<div className="my-1 h-px bg-(--hairline)" />
						) : null}
						{visibleGroups.length > 1 || group.isFavorites ? (
							<div className="px-2 py-1 text-caption font-medium text-muted-foreground">
								{group.heading}
							</div>
						) : null}
						{group.items.map((model) => {
							const selected = modelId === model.id;
							const favorited = favoriteIds.includes(model.id);
							const hovered = hoveredModel?.id === model.id;
							return (
								<div
									key={`${group.id}-${model.id}`}
									onPointerEnter={(event) => {
										const panelRect = panelRef.current?.getBoundingClientRect();
										const rowRect = event.currentTarget.getBoundingClientRect();
										const bottomOffset = panelRect
											? Math.max(
													0,
													Math.round(panelRect.bottom - rowRect.bottom),
												)
											: 0;
										setHoveredModel({
											id: model.id,
											selected,
											bottomOffset,
										});
									}}
									className={cn(
										"group/model-row relative flex w-full min-w-0 items-center rounded-md pr-1.5 text-xs hover:bg-muted",
										hovered && "bg-muted",
									)}
								>
									<button
										type="button"
										disabled={warming}
										onClick={() => selectModel(model.id)}
										className="flex min-w-0 flex-1 items-center gap-1.5 py-1.5 pl-2 text-left outline-none disabled:opacity-50"
									>
										<ModelFamilyLogo family={detectModelFamily(model)} />
										<span
											className={cn(
												"min-w-0 flex-1 truncate",
												selected && "font-medium",
											)}
										>
											{model.name}
										</span>
										{selected && activeEffortLabel ? (
											<span className="shrink-0 font-normal text-muted-foreground">
												{activeEffortLabel}
											</span>
										) : null}
									</button>
									<button
										type="button"
										tabIndex={-1}
										onClick={(e) => {
											e.stopPropagation();
											onToggleFavorite(model.id);
										}}
										aria-label={
											favorited
												? t("models.removeFromFavorites")
												: t("models.addToFavorites")
										}
										className={cn(
											"flex size-5 shrink-0 items-center justify-center rounded p-0.5 text-muted-foreground! hover:text-foreground! [&_svg]:text-inherit!",
											favorited
												? "text-amber-500! opacity-100"
												: "opacity-0 group-hover/model-row:opacity-100",
										)}
									>
										<Star
											className={cn("size-3", favorited && "fill-current")}
										/>
									</button>
									{hasEffort ? (
										<ChevronRight
											className="pointer-events-none size-3.5 shrink-0 text-muted-foreground/70"
											aria-hidden
										/>
									) : selected ? (
										<Check className="pointer-events-none size-3.5 shrink-0 text-foreground" />
									) : null}
								</div>
							);
						})}
					</div>
				))}
				{canUseCustomModel ? (
					<>
						{visibleGroups.length > 0 ? (
							<div className="my-1 h-px bg-(--hairline)" />
						) : null}
						<div className="px-2 py-1 text-caption font-medium text-muted-foreground">
							{t("models.customGroup")}
						</div>
						<button
							type="button"
							disabled={warming}
							onClick={() => selectModel(customModelId)}
							className="flex w-full rounded-md px-2 py-1.5 text-left text-xs hover:bg-muted disabled:opacity-50"
						>
							<span className="truncate">
								{t("models.useCustom", { id: customModelId })}
							</span>
						</button>
					</>
				) : null}
				{visibleGroups.length === 0 && !canUseCustomModel ? (
					<div className="px-2 py-3 text-center text-xs text-muted-foreground">
						{models.length === 0
							? t("models.emptyNoneCustom")
							: t("models.emptyNoMatch")}
					</div>
				) : null}
			</div>
			{hasEffort && hoveredModel ? (
				<div
					className="absolute left-full z-20 pl-2"
					style={{ bottom: hoveredModel.bottomOffset }}
				>
					<div className="min-w-36 rounded-lg bg-popover p-1 text-popover-foreground shadow-overlay ring-1 ring-foreground/10">
						<div className="px-2 py-1 text-caption font-medium text-muted-foreground">
							{t("composer.effort.label")}
						</div>
						{effortOptions.map((effort) => {
							const effortSelected =
								hoveredModel.selected && reasoningEffort === effort.id;
							return (
								<button
									key={effort.id}
									type="button"
									disabled={warming}
									onClick={() => selectModel(hoveredModel.id, effort.id)}
									className="flex w-full items-center justify-between gap-3 rounded-md px-2 py-1.5 text-left text-xs hover:bg-muted disabled:opacity-50"
								>
									<span className={cn(effortSelected && "font-medium")}>
										{effort.name || effort.id}
									</span>
									{effortSelected ? (
										<Check className="size-3.5 shrink-0 text-foreground" />
									) : null}
								</button>
							);
						})}
					</div>
				</div>
			) : null}
			{fastAvailable ? (
				<>
					<div className="my-1 h-px bg-(--hairline)" />
					<button
						type="button"
						onClick={onFastEnabledToggle}
						className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-muted"
					>
						<Zap
							className={cn(
								"size-3.5 shrink-0",
								fastEnabled
									? "fill-amber-400 text-amber-500! dark:fill-amber-300 dark:text-amber-300!"
									: "text-muted-foreground!",
							)}
							aria-hidden
						/>
						<span className="min-w-0 flex-1 truncate">
							{t("composer.fastToggle")}
						</span>
						{fastEnabled ? (
							<Check
								className="size-3.5 shrink-0 text-foreground"
								aria-hidden
							/>
						) : null}
					</button>
				</>
			) : null}
		</div>
	);
}

/**
 * Build unified extra sections for the bottom dock's "+" add menu so model
 * and permission rows share its single active highlight and right-side panel.
 */
export function useDockAddMenuSections({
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
	onToggleDock,
}: Omit<
	AgentConfigBarProps,
	"usage" | "modelSelectorOpen" | "onModelSelectorOpenChange"
> & {
	onToggleDock?: () => void;
}): ComposerAddExtraSection[] {
	const { t } = useTranslation("agent");
	const mode = useSettings((s) => s.agentPermissionMode);
	// The panel renders on every keystroke; a stable array lets the "+" menu skip it.
	return useMemo(() => {
		const shortModeLabel = t(`permission.control.short.${mode}`);
		const selectedFamily = resolveSelectedModelFamily(
			models,
			modelId,
			selectedModelName,
		);
		const activeEffortLabel = resolveActiveEffortLabel(
			effortOptions,
			reasoningEffort,
		);

		const sections: ComposerAddExtraSection[] = [
			{
				id: "dock-model",
				panelClassName: "w-auto p-1",
				trigger: ({ active, onHover, onSelect }) => (
					<button
						key="dock-model"
						type="button"
						onPointerEnter={onHover}
						onFocus={onHover}
						onClick={onSelect}
						className={cn(
							"flex w-full min-w-0 items-center gap-2 rounded-md py-1.5 pr-1.5 pl-2 text-left text-xs text-popover-foreground outline-none",
							active && "bg-muted",
						)}
					>
						<ModelFamilyLogo family={selectedFamily} />
						<span className="min-w-0 flex-1 truncate">
							{selectedModelName ??
								(warming ? t("models.loading") : t("models.button"))}
						</span>
						{activeEffortLabel ? (
							<span className="shrink-0 text-muted-foreground">
								{activeEffortLabel}
							</span>
						) : null}
						<ChevronRight
							className="size-3.5 shrink-0 text-muted-foreground/70"
							aria-hidden
						/>
					</button>
				),
				panel: ({ close }) => (
					<DockModelPanel
						models={models}
						groupedModels={groupedModels}
						modelId={modelId}
						favoriteIds={favoriteIds}
						warming={warming}
						onPickModel={onPickModel}
						onToggleFavorite={onToggleFavorite}
						effortOptions={effortOptions}
						reasoningEffort={reasoningEffort}
						onReasoningEffortChange={onReasoningEffortChange}
						fastAvailable={fastAvailable}
						fastEnabled={fastEnabled}
						onFastEnabledToggle={onFastEnabledToggle}
						onClose={close}
					/>
				),
			},
			{
				id: "dock-permission",
				panelClassName: "w-72 p-1.5",
				trigger: ({ active, onHover, onSelect }) => (
					<button
						key="dock-permission"
						type="button"
						onPointerEnter={onHover}
						onFocus={onHover}
						onClick={onSelect}
						className={cn(
							"flex w-full min-w-0 items-center gap-2 rounded-md py-1.5 pr-1.5 pl-2 text-left text-xs text-popover-foreground outline-none",
							active && "bg-muted",
						)}
					>
						<PermissionModeIcon
							mode={mode}
							className={cn(
								"size-3.5 shrink-0",
								mode === "auto"
									? "text-amber-600 dark:text-amber-400"
									: mode === "ask"
										? "text-foreground"
										: "text-muted-foreground",
							)}
						/>
						<span className="min-w-0 flex-1 truncate">{shortModeLabel}</span>
						<ChevronRight
							className="size-3.5 shrink-0 text-muted-foreground/70"
							aria-hidden
						/>
					</button>
				),
				panel: ({ close }) => <PermissionModeList onSelected={close} />,
			},
		];
		if (onToggleDock) {
			sections.push({
				id: "dock-to-side",
				trigger: ({ active, onHover, close }) => (
					<button
						key="dock-to-side"
						type="button"
						onPointerEnter={onHover}
						onFocus={onHover}
						onClick={() => {
							close();
							onToggleDock();
						}}
						className={cn(
							"flex w-full min-w-0 items-center gap-2 rounded-md py-1.5 pr-1.5 pl-2 text-left text-xs text-popover-foreground outline-none",
							active && "bg-muted",
						)}
					>
						<PanelRight
							className="size-3.5 shrink-0 text-muted-foreground"
							aria-hidden
						/>
						<span className="min-w-0 flex-1 truncate">{t("dock.toSide")}</span>
					</button>
				),
			});
		}
		return sections;
	}, [
		effortOptions,
		fastAvailable,
		fastEnabled,
		favoriteIds,
		groupedModels,
		mode,
		modelId,
		models,
		onFastEnabledToggle,
		onPickModel,
		onReasoningEffortChange,
		onToggleDock,
		onToggleFavorite,
		reasoningEffort,
		selectedModelName,
		t,
		warming,
	]);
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
