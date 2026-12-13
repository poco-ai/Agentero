import { Search, SlidersHorizontal, X } from "lucide-react";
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
	GraphSizeBy,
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
	hasActiveFilters,
}: GraphFilterPopoverProps) {
	const { t } = useTranslation("app");

	return (
		<Popover open={open} onOpenChange={onOpenChange}>
			<PopoverTrigger asChild>
				<Button
					type="button"
					variant="ghost"
					size="icon-sm"
					aria-label={t("sidebarGraph.filters")}
					title={t("sidebarGraph.filters")}
					className={cn(
						"apple-glass-dock apple-press relative h-[30px] w-auto cursor-pointer gap-1 rounded-lg px-2 font-medium text-foreground/85 text-xs hover:bg-popover/90 hover:text-foreground",
						open && "text-foreground",
					)}
				>
					<SlidersHorizontal className="size-3.5" aria-hidden />
					<span
						aria-hidden
						className={cn(
							"rounded-full bg-brand transition-[opacity,transform,width,margin] duration-(--motion-duration-fast) ease-(--motion-ease-out)",
							hasActiveFilters
								? "size-1.5 scale-100 opacity-100"
								: "-ml-1 size-0 scale-0 opacity-0",
						)}
					/>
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
								{ value: "degree", label: t("sidebarGraph.sizeDegree") },
								{ value: "citations", label: t("sidebarGraph.sizeCitations") },
							]}
						/>
					</div>
				</div>
			</PopoverContent>
		</Popover>
	);
}
