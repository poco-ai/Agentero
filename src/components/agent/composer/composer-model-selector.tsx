import { Check, ChevronDown, Search, Star, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { PromptInputButton } from "@/components/agent/composer/prompt-input";
import type { GroupedModel } from "@/components/agent/hooks/use-agent-config";
import { ModelFamilyLogo } from "@/components/agent/model-family-logo";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import type { AgentEffortChoice, AgentModelChoice } from "@/lib/agent";
import { detectModelFamily, type ModelFamily } from "@/lib/agent/model-family";
import { cn } from "@/lib/core/utils";

export function resolveActiveEffortLabel(
	effortOptions: AgentEffortChoice[],
	reasoningEffort: string | null,
): string | null {
	if (!reasoningEffort || effortOptions.length === 0) return null;
	const active = effortOptions.find((option) => option.id === reasoningEffort);
	return active ? active.name || reasoningEffort : null;
}

export function resolveSelectedModelFamily(
	models: AgentModelChoice[],
	modelId: string | null,
	selectedModelName: string | null,
): ModelFamily {
	const selectedModel = modelId
		? (models.find((m) => m.id === modelId) ?? null)
		: null;
	if (selectedModel) return detectModelFamily(selectedModel);
	if (modelId)
		return detectModelFamily({ id: modelId, name: selectedModelName });
	return "unknown";
}

type ModelSelectorBodyProps = {
	open: boolean;
	onClose: () => void;
	models: AgentModelChoice[];
	groupedModels: GroupedModel[];
	modelId: string | null;
	favoriteIds: string[];
	warming: boolean;
	onPickModel: (id: string, effortId?: string) => void;
	onToggleFavorite: (id: string) => void;
	effortOptions: AgentEffortChoice[];
	reasoningEffort: string | null;
	onReasoningEffortChange: (id: string) => void;
};

function ModelSelectorMenuBody({
	open,
	onClose,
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
}: ModelSelectorBodyProps) {
	const { t } = useTranslation("agent");
	const searchRef = useRef<HTMLInputElement>(null);
	/** Controlled search so free-form / third-party model ids can be entered (#216). */
	const [modelQuery, setModelQuery] = useState("");
	useEffect(() => {
		if (!open) {
			setModelQuery("");
			return;
		}
		const frame = requestAnimationFrame(() => searchRef.current?.focus());
		return () => cancelAnimationFrame(frame);
	}, [open]);

	const normalizedQuery = modelQuery.trim().toLowerCase();
	const customModelId = modelQuery.trim();
	const canUseCustomModel =
		customModelId.length > 0 &&
		!models.some(
			(m) =>
				m.id === customModelId ||
				m.name.trim().toLowerCase() === normalizedQuery,
		);
	const activeEffortLabel = useMemo(
		() => resolveActiveEffortLabel(effortOptions, reasoningEffort),
		[effortOptions, reasoningEffort],
	);

	const visibleGroups = useMemo(() => {
		if (!normalizedQuery) return groupedModels;
		return groupedModels
			.map((group) => ({
				...group,
				items: group.items.filter(
					(model) =>
						model.name.toLowerCase().includes(normalizedQuery) ||
						model.id.toLowerCase().includes(normalizedQuery),
				),
			}))
			.filter((group) => group.items.length > 0);
	}, [groupedModels, normalizedQuery]);

	const hasEffortSubmenu = effortOptions.length > 0;
	const selectModel = (id: string, effortId?: string) => {
		if (effortId) {
			if (id === modelId) onReasoningEffortChange(effortId);
			else onPickModel(id, effortId);
		} else {
			onPickModel(id);
		}
		onClose();
		setModelQuery("");
	};

	const renderFavoriteButton = (model: AgentModelChoice) => {
		const favorited = favoriteIds.includes(model.id);
		return (
			<button
				type="button"
				aria-label={
					favorited
						? t("models.removeFromFavorites")
						: t("models.addToFavorites")
				}
				title={
					favorited
						? t("models.removeFromFavorites")
						: t("models.addToFavorites")
				}
				className={cn(
					"flex size-5 shrink-0 items-center justify-center rounded p-0.5 text-muted-foreground! transition-opacity hover:text-foreground! focus-visible:opacity-100 [&_svg]:text-inherit!",
					favorited
						? "opacity-100 text-amber-500!"
						: "opacity-0 group-hover/model-row:opacity-100 group-focus/model-row:opacity-100 group-data-open/model-row:opacity-100",
				)}
				onClick={(e) => {
					e.stopPropagation();
					e.preventDefault();
					onToggleFavorite(model.id);
				}}
				onPointerDown={(e) => e.stopPropagation()}
				onMouseDown={(e) => e.stopPropagation()}
			>
				<Star className={cn("size-3", favorited && "fill-current")} />
			</button>
		);
	};

	return (
		<>
			<div className="flex items-center justify-between gap-2 px-2 py-1.5">
				<span className="text-xs font-medium text-muted-foreground">
					{t("models.defaultGroup")}
				</span>
				{warming ? (
					<Spinner
						className="size-3 text-muted-foreground motion-reduce:animate-none"
						aria-label={t("models.loading")}
					/>
				) : null}
			</div>
			<div className="px-1 pb-1">
				<div className="flex items-center gap-1.5 rounded-md border border-(--hairline) bg-background/60 px-2 py-1 transition-[border-color,box-shadow] duration-(--motion-duration-fast) ease-(--motion-ease-out) focus-within:border-ring/60 focus-within:ring-2 focus-within:ring-ring/25">
					<Search className="size-3 shrink-0 text-muted-foreground" />
					<input
						ref={searchRef}
						type="text"
						value={modelQuery}
						onChange={(e) => setModelQuery(e.target.value)}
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
						onPointerMove={(e) => e.stopPropagation()}
					/>
					{modelQuery ? (
						<button
							type="button"
							aria-label={t("models.clearSearch")}
							title={t("models.clearSearch")}
							onClick={() => {
								setModelQuery("");
								searchRef.current?.focus();
							}}
							onPointerDown={(e) => e.stopPropagation()}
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
						{groupIndex > 0 ? <DropdownMenuSeparator /> : null}
						{visibleGroups.length > 1 || group.isFavorites ? (
							<DropdownMenuLabel className="py-1 text-caption">
								{group.heading}
							</DropdownMenuLabel>
						) : null}
						{group.items.map((model) => {
							const selected = modelId === model.id;
							const family = detectModelFamily(model);
							const rowContent = (
								<>
									<ModelFamilyLogo family={family} />
									<span
										className={cn(
											"min-w-0 truncate text-xs",
											selected && "font-medium",
										)}
									>
										{model.name}
									</span>
									{selected && activeEffortLabel ? (
										<span className="shrink-0 text-xs font-normal text-muted-foreground">
											{activeEffortLabel}
										</span>
									) : null}
									<span className="ml-auto flex shrink-0 items-center gap-1">
										{renderFavoriteButton(model)}
										{!hasEffortSubmenu && selected ? (
											<Check className="size-3.5 text-foreground" />
										) : null}
									</span>
								</>
							);

							if (hasEffortSubmenu) {
								return (
									<DropdownMenuSub key={`${group.id}-${model.id}`}>
										<DropdownMenuSubTrigger
											disabled={warming}
											onClick={() => selectModel(model.id)}
											className="group/model-row gap-1.5 py-1.5 text-xs"
										>
											{rowContent}
										</DropdownMenuSubTrigger>
										<DropdownMenuSubContent
											sideOffset={8}
											alignOffset={-4}
											className="min-w-36 p-1"
										>
											<DropdownMenuLabel className="py-1 text-caption">
												{t("composer.effort.label")}
											</DropdownMenuLabel>
											{effortOptions.map((effort) => {
												const effortSelected =
													selected && reasoningEffort === effort.id;
												return (
													<DropdownMenuItem
														key={effort.id}
														disabled={warming}
														onSelect={() => selectModel(model.id, effort.id)}
														className="justify-between gap-3 py-1.5 text-xs"
													>
														<span
															className={cn(effortSelected && "font-medium")}
														>
															{effort.name || effort.id}
														</span>
														{effortSelected ? (
															<Check className="size-3.5 shrink-0 text-foreground" />
														) : null}
													</DropdownMenuItem>
												);
											})}
										</DropdownMenuSubContent>
									</DropdownMenuSub>
								);
							}

							return (
								<DropdownMenuItem
									key={`${group.id}-${model.id}`}
									disabled={warming}
									onSelect={() => selectModel(model.id)}
									className="group/model-row gap-1.5 py-1.5 text-xs"
								>
									{rowContent}
								</DropdownMenuItem>
							);
						})}
					</div>
				))}
				{canUseCustomModel ? (
					<>
						{visibleGroups.length > 0 ? <DropdownMenuSeparator /> : null}
						<DropdownMenuLabel className="py-1 text-caption">
							{t("models.customGroup")}
						</DropdownMenuLabel>
						<DropdownMenuItem
							disabled={warming}
							onSelect={() => selectModel(customModelId)}
							className="py-1.5 text-xs"
						>
							<span className="truncate">
								{t("models.useCustom", { id: customModelId })}
							</span>
						</DropdownMenuItem>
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
		</>
	);
}

export function ComposerModelSelector({
	open,
	onOpenChange,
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
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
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
}) {
	const { t } = useTranslation("agent");
	const selectedFamily = useMemo(
		() => resolveSelectedModelFamily(models, modelId, selectedModelName),
		[models, modelId, selectedModelName],
	);
	const activeEffortLabel = useMemo(
		() => resolveActiveEffortLabel(effortOptions, reasoningEffort),
		[effortOptions, reasoningEffort],
	);

	return (
		<DropdownMenu open={open} onOpenChange={onOpenChange}>
			<DropdownMenuTrigger asChild>
				<PromptInputButton
					type="button"
					className="h-7 min-w-0 max-w-[min(18rem,100%)] shrink gap-1 px-1.5 text-xs font-medium text-foreground"
					disabled={warming}
				>
					<ModelFamilyLogo family={selectedFamily} />
					<span className="min-w-0 truncate text-xs">
						{selectedModelName ??
							(warming ? t("models.loading") : t("models.button"))}
					</span>
					{activeEffortLabel ? (
						<span className="shrink-0 text-xs font-normal text-muted-foreground">
							{activeEffortLabel}
						</span>
					) : null}
					<ChevronDown className="size-3 shrink-0 opacity-70" />
				</PromptInputButton>
			</DropdownMenuTrigger>
			<DropdownMenuContent
				side="top"
				align="start"
				sideOffset={6}
				collisionPadding={8}
				className="w-64 min-w-56 overflow-visible p-1"
			>
				<ModelSelectorMenuBody
					open={open}
					onClose={() => onOpenChange(false)}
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
				/>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
