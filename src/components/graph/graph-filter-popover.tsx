import {
	LoaderCircle,
	Plus,
	RefreshCw,
	Search,
	SlidersHorizontal,
	X,
} from "lucide-react";
import { type ReactNode, useId } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/core/utils";
import type {
	GraphDepth,
	GraphFilters,
	GraphNodeStyle,
	GraphPartitionMode,
	GraphSizeBy,
	PartitionCustomProperty,
} from "@/lib/graph";
import { GraphNodeStylePicker } from "./graph-node-style-picker";
import { GraphSegmentedControl } from "./graph-segmented-control";

export interface GraphFilterPopoverProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	nodeStyle: GraphNodeStyle;
	onNodeStyleChange: (style: GraphNodeStyle) => void;
	filters: GraphFilters;
	onToggleFilter: (key: keyof GraphFilters) => void;
	depth: GraphDepth;
	onDepthChange: (depth: GraphDepth) => void;
	sizeBy: GraphSizeBy;
	onSizeByChange: (sizeBy: GraphSizeBy) => void;
	searchQuery: string;
	onSearchQueryChange: (query: string) => void;
	partitionMode?: GraphPartitionMode;
	onPartitionModeChange?: (mode: GraphPartitionMode) => void;
	customProperties?: readonly PartitionCustomProperty[];
	onAddProperty?: () => void;
	citingScanBusy?: boolean;
	citingScanUpdatedAt?: string | null;
	citingScanSeeds?: number;
	onScanCiting?: () => void;
	hasActiveFilters: boolean;
}

function FilterSwitchRow({
	swatch,
	label,
	checked,
	onCheckedChange,
}: {
	swatch: ReactNode;
	label: ReactNode;
	checked: boolean;
	onCheckedChange: () => void;
}) {
	const id = useId();
	return (
		<div className="-mx-1.5 flex items-center justify-between rounded-md px-1.5 py-1 transition-colors duration-(--motion-duration-fast) ease-(--motion-ease-out) hover:bg-muted/60">
			<label
				htmlFor={id}
				className="flex flex-1 cursor-pointer items-center gap-2 pr-2"
			>
				{swatch}
				<span>{label}</span>
			</label>
			<Switch
				id={id}
				size="sm"
				checked={checked}
				onCheckedChange={onCheckedChange}
			/>
		</div>
	);
}

export function GraphFilterPopover({
	open,
	onOpenChange,
	nodeStyle,
	onNodeStyleChange,
	filters,
	onToggleFilter,
	depth,
	onDepthChange,
	sizeBy,
	onSizeByChange,
	searchQuery,
	onSearchQueryChange,
	partitionMode = { kind: "none" },
	onPartitionModeChange,
	customProperties = [],
	onAddProperty,
	citingScanBusy = false,
	citingScanUpdatedAt = null,
	citingScanSeeds = 0,
	onScanCiting,
	hasActiveFilters,
}: GraphFilterPopoverProps) {
	const { t } = useTranslation("app");
	const citingStatusText = citingScanUpdatedAt
		? t("sidebarGraph.citingScanLast", {
				date: citingScanUpdatedAt.slice(0, 10),
				seeds: citingScanSeeds,
			})
		: t("sidebarGraph.citingScanNever");
	const selectProperties = customProperties.filter(
		(prop) => prop.type !== "text",
	);
	const partitionKey =
		partitionMode.kind === "property"
			? `prop:${partitionMode.propertyId}`
			: partitionMode.kind;
	const partitionOptions: Array<{
		key: string;
		label: string;
		mode: GraphPartitionMode;
	}> = [
		{
			key: "none",
			label: t("sidebarGraph.partitionNone"),
			mode: { kind: "none" },
		},
		{
			key: "folder",
			label: t("sidebarGraph.partitionFolder"),
			mode: { kind: "folder" },
		},
		{
			key: "tag",
			label: t("sidebarGraph.partitionTag"),
			mode: { kind: "tag" },
		},
		...selectProperties.map((prop) => ({
			key: `prop:${prop.id}`,
			label: prop.name,
			mode: { kind: "property" as const, propertyId: prop.id },
		})),
	];

	return (
		<Popover open={open} onOpenChange={onOpenChange}>
			<PopoverTrigger asChild>
				<Button
					type="button"
					variant="ghost"
					size="xs"
					aria-label={t("sidebarGraph.settings")}
					title={t("sidebarGraph.settings")}
					className={cn(
						"apple-glass-dock h-7 gap-1.5 rounded-lg px-2 text-xs font-medium text-muted-foreground hover:text-foreground",
						open && "text-foreground",
					)}
				>
					<SlidersHorizontal className="size-3.5 shrink-0" aria-hidden />
					<span>{t("sidebarGraph.settings")}</span>
					{hasActiveFilters ? (
						<span
							aria-hidden
							className="size-1.5 shrink-0 rounded-full bg-brand"
						/>
					) : null}
				</Button>
			</PopoverTrigger>
			<PopoverContent
				align="end"
				sideOffset={8}
				className="apple-glass-popover agentero-scroll max-h-[min(78vh,540px)] w-[268px] space-y-3 overflow-y-auto rounded-xl border-0 p-3 text-xs"
			>
				{/* Quick search */}
				<div className="relative">
					<Search
						className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
						aria-hidden
					/>
					<Input
						value={searchQuery}
						onChange={(ev) => onSearchQueryChange(ev.target.value)}
						placeholder={t("sidebarGraph.searchPlaceholder")}
						aria-label={t("sidebarGraph.searchPlaceholder")}
						className="h-7 rounded-lg bg-muted/70 pr-7 pl-8 text-xs transition-colors duration-(--motion-duration-fast) ease-(--motion-ease-out)"
					/>
					{searchQuery ? (
						<Button
							type="button"
							variant="ghost"
							size="icon-xs"
							aria-label={t("sidebarGraph.clearSearch")}
							onClick={() => onSearchQueryChange("")}
							className="apple-press absolute top-1/2 right-1 size-5 -translate-y-1/2 cursor-pointer text-muted-foreground hover:text-foreground"
						>
							<X className="size-3" aria-hidden />
						</Button>
					) : null}
				</div>

				{/* Node style picker with mini visual preview boxes */}
				<GraphNodeStylePicker value={nodeStyle} onChange={onNodeStyleChange} />

				{onPartitionModeChange ? (
					<>
						<Separator className="bg-border/70" />
						<div className="space-y-1.5">
							<div className="font-semibold text-[11px] text-muted-foreground tracking-wide">
								{t("sidebarGraph.partitionBy")}
							</div>
							<div className="flex flex-wrap gap-1">
								{partitionOptions.map((option) => {
									const active = option.key === partitionKey;
									return (
										<button
											key={option.key}
											type="button"
											aria-pressed={active}
											onClick={() => onPartitionModeChange(option.mode)}
											className={cn(
												"apple-press cursor-pointer rounded-md border px-2 py-1 text-[11px] font-medium transition-colors duration-(--motion-duration-fast) ease-(--motion-ease-out)",
												active
													? "border-brand/45 bg-brand/12 text-brand"
													: "border-(--hairline) bg-muted/40 text-muted-foreground hover:bg-muted/80 hover:text-foreground",
											)}
										>
											{option.label}
										</button>
									);
								})}
								{onAddProperty ? (
									<button
										type="button"
										onClick={() => {
											onOpenChange(false);
											onAddProperty();
										}}
										className="apple-press inline-flex cursor-pointer items-center gap-1 rounded-md border border-dashed border-(--hairline-strong) px-2 py-1 text-[11px] font-medium text-muted-foreground transition-colors duration-(--motion-duration-fast) ease-(--motion-ease-out) hover:border-foreground/30 hover:bg-muted/60 hover:text-foreground"
									>
										<Plus className="size-3 shrink-0" aria-hidden />
										<span>{t("sidebarGraph.partitionAddProperty")}</span>
									</button>
								) : null}
							</div>
						</div>
					</>
				) : null}

				<Separator className="bg-border/70" />

				{/* Node layers */}
				<div className="space-y-0.5">
					<div className="pb-1 font-semibold text-[11px] text-muted-foreground tracking-wide">
						{t("sidebarGraph.nodeLayers")}
					</div>

					<FilterSwitchRow
						swatch={
							<span
								aria-hidden
								className="inline-block size-2.5 rounded-full bg-[#6d5ce7] dark:bg-[#a78bfa]"
							/>
						}
						label={t("sidebarGraph.layerNotes")}
						checked={filters.showNotes}
						onCheckedChange={() => onToggleFilter("showNotes")}
					/>

					<FilterSwitchRow
						swatch={
							<span
								aria-hidden
								className="inline-block size-2.5 rounded-[3px] bg-[#2563eb] dark:bg-[#60a5fa]"
							/>
						}
						label={t("sidebarGraph.layerPapers")}
						checked={filters.showPapers}
						onCheckedChange={() => onToggleFilter("showPapers")}
					/>

					<FilterSwitchRow
						swatch={
							<span
								aria-hidden
								className="inline-block size-2.5 rounded-[3px] border border-muted-foreground/75 border-dashed"
							/>
						}
						label={t("sidebarGraph.layerGhosts")}
						checked={filters.showGhosts}
						onCheckedChange={() => onToggleFilter("showGhosts")}
					/>

					{filters.showGhosts ? (
						<div className="my-0.5 ml-2 space-y-0.5 border-(--hairline) border-l pl-2.5">
							<FilterSwitchRow
								swatch={
									<span
										aria-hidden
										className="inline-block size-2 rounded-full border border-muted-foreground/80 border-dashed"
									/>
								}
								label={
									<span className="text-[11px] text-muted-foreground">
										{t("sidebarGraph.layerGhostsReferenced")}
									</span>
								}
								checked={filters.showReferencedGhosts}
								onCheckedChange={() => onToggleFilter("showReferencedGhosts")}
							/>
							<div className="-mx-1.5 flex items-center justify-between gap-1 rounded-md px-1.5 py-1 transition-colors duration-(--motion-duration-fast) ease-(--motion-ease-out) hover:bg-muted/60">
								<label
									htmlFor="graph-ghost-citing-toggle"
									className="flex min-w-0 flex-1 cursor-pointer items-center gap-2"
								>
									<span
										aria-hidden
										className="inline-block size-2 shrink-0 rounded-full border border-[#0d9488] border-dashed dark:border-[#2dd4bf]"
									/>
									<span className="truncate text-[11px] text-muted-foreground">
										{t("sidebarGraph.layerGhostsCiting")}
									</span>
								</label>
								<div className="flex shrink-0 items-center gap-1">
									{onScanCiting ? (
										<Button
											type="button"
											variant="ghost"
											size={citingScanUpdatedAt ? "icon-xs" : "xs"}
											disabled={citingScanBusy}
											title={citingStatusText}
											aria-label={
												citingScanBusy
													? t("sidebarGraph.citingScanning")
													: citingScanUpdatedAt
														? t("sidebarGraph.citingScanRefresh")
														: t("sidebarGraph.citingScanStart")
											}
											onClick={onScanCiting}
											className="h-5 gap-1 px-1.5 text-[10.5px] text-muted-foreground hover:text-foreground"
										>
											{citingScanBusy ? (
												<LoaderCircle
													className="size-3 shrink-0 motion-safe:animate-spin"
													aria-hidden
												/>
											) : (
												<RefreshCw className="size-3 shrink-0" aria-hidden />
											)}
											{citingScanUpdatedAt ? null : (
												<span>
													{citingScanBusy
														? t("sidebarGraph.citingScanning")
														: t("sidebarGraph.citingScanStart")}
												</span>
											)}
										</Button>
									) : null}
									<Switch
										id="graph-ghost-citing-toggle"
										size="sm"
										checked={filters.showCitingGhosts}
										onCheckedChange={() => onToggleFilter("showCitingGhosts")}
									/>
								</div>
							</div>
						</div>
					) : null}

					<FilterSwitchRow
						swatch={
							<span
								aria-hidden
								className="inline-block size-2.5 rounded-full border border-[#2563eb] bg-[#2563eb]/15 dark:border-[#60a5fa] dark:bg-[#60a5fa]/20"
							/>
						}
						label={t("sidebarGraph.layerPaperNotes")}
						checked={filters.expandPaperNotes}
						onCheckedChange={() => onToggleFilter("expandPaperNotes")}
					/>
				</div>

				<Separator className="bg-border/70" />

				{/* Edge types */}
				<div className="space-y-0.5">
					<div className="pb-1 font-semibold text-[11px] text-muted-foreground tracking-wide">
						{t("sidebarGraph.edgeTypes")}
					</div>

					<FilterSwitchRow
						swatch={
							<span
								aria-hidden
								className="inline-block h-[2px] w-3.5 rounded-full bg-[#6d5ce7] dark:bg-[#a78bfa]"
							/>
						}
						label={
							<>
								{t("sidebarGraph.edgeWikilinks")}{" "}
								<span className="font-mono text-[10px] text-muted-foreground/80">
									[[ ]]
								</span>
							</>
						}
						checked={filters.showWikilinks}
						onCheckedChange={() => onToggleFilter("showWikilinks")}
					/>

					<FilterSwitchRow
						swatch={
							<span
								aria-hidden
								className="inline-block h-[2px] w-3.5 rounded-full bg-[#2563eb] dark:bg-[#60a5fa]"
							/>
						}
						label={
							<>
								{t("sidebarGraph.edgeCitations")}{" "}
								<span className="text-[10px] text-muted-foreground/80">→</span>
							</>
						}
						checked={filters.showCitations}
						onCheckedChange={() => onToggleFilter("showCitations")}
					/>

					<FilterSwitchRow
						swatch={
							<span
								aria-hidden
								className="inline-block h-[2px] w-3.5 rounded-full bg-[#d97706] dark:bg-[#f59e0b]"
							/>
						}
						label={t("sidebarGraph.edgeBridges")}
						checked={filters.showBridges}
						onCheckedChange={() => onToggleFilter("showBridges")}
					/>
				</div>

				<Separator className="bg-border/70" />

				{/* Local depth + Node sizing */}
				<div className="grid grid-cols-2 gap-2">
					<div className="space-y-1">
						<div className="font-semibold text-[11px] text-muted-foreground">
							{t("sidebarGraph.localDepth")}
						</div>
						<GraphSegmentedControl<GraphDepth>
							surface="muted"
							fullWidth
							value={depth}
							onChange={onDepthChange}
							itemClassName="px-1.5 py-1 text-[11px]"
							options={[
								{ value: 1, label: t("sidebarGraph.hop1") },
								{ value: 2, label: t("sidebarGraph.hop2") },
							]}
						/>
					</div>

					<div className="space-y-1">
						<div className="font-semibold text-[11px] text-muted-foreground">
							{t("sidebarGraph.nodeSize")}
						</div>
						<GraphSegmentedControl<GraphSizeBy>
							surface="muted"
							fullWidth
							value={sizeBy}
							onChange={onSizeByChange}
							itemClassName="px-1.5 py-1 text-[11px]"
							options={[
								{
									value: "degree",
									label: t("sidebarGraph.sizeDegree"),
									title: t("sidebarGraph.sizeDegreeHint"),
								},
								{
									value: "citations",
									label: t("sidebarGraph.sizeCitations"),
									title: t("sidebarGraph.sizeCitationsHint"),
								},
							]}
						/>
					</div>
				</div>
			</PopoverContent>
		</Popover>
	);
}
