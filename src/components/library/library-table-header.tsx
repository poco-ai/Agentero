/**
 * Sticky header row for the papers library table.
 *
 * Per-column sort button, title-header inline search, one publication sync
 * action, and the tags-filter popover; right-click customizes column order +
 * visibility. When `compact` (table is actively scrolling), search +
 * action icons hide so only column labels remain; row height stays
 * fixed (`h-10`). Transient drag state (dragKey/dragOverKey) lives here —
 * the parent only receives committed reorder events. Memoized so
 * scrolling the virtualized body does not re-render the header unless
 * compact/props change.
 */
import {
	Check,
	ListFilter,
	MoreHorizontal,
	Plus,
	RefreshCw,
	Search,
	X,
} from "lucide-react";
import { memo, useEffect, useState } from "react";
import {
	CreatePropertyDialog,
	DeletePropertyDialog,
	RenamePropertyDialog,
} from "@/components/library/custom-property-dialogs";
import { LibraryColumnResizeHandle } from "@/components/library/library-column-resize-handle";
import { getColumnMeta, SortIcon } from "@/components/library/library-columns";
import type {
	CellT,
	SortDir,
	SortKey,
} from "@/components/library/library-row-utils";
import { PaperTagChip } from "@/components/library/paper-tag-chip";
import { EasyScholarRanksList } from "@/components/paper/easy-scholar-ranks-list";
import { Checkbox } from "@/components/ui/checkbox";
import {
	ContextMenu,
	ContextMenuCheckboxItem,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuLabel,
	ContextMenuRadioGroup,
	ContextMenuRadioItem,
	ContextMenuSeparator,
	ContextMenuSub,
	ContextMenuSubContent,
	ContextMenuSubTrigger,
	ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Input } from "@/components/ui/input";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { useCustomProperties } from "@/hooks/use-app-stores";
import { cn } from "@/lib/core/utils";
import type { CustomProperty } from "@/lib/paper/custom-properties-store";
import type { ReadingState } from "@/lib/paper/reading-progress";
import type { PaperTag } from "@/lib/paper/tags";
import type { LibraryColumnPref, LibraryDateFormat } from "@/lib/settings";
import type { EasyScholarRankId } from "@/lib/settings/easy-scholar-ranks";

/** Reading-state filter options, in the order a reader works through them. */
const READING_FILTER_OPTIONS: readonly (ReadingState | "all")[] = [
	"all",
	"unread",
	"reading",
	"read",
];

type LibraryTableHeaderProps = {
	t: CellT;
	/** Full column list (order + visibility) for the customization menu. */
	columns: LibraryColumnPref[];
	/** Ordered, visible columns actually rendered as `<th>`. */
	visibleColumns: LibraryColumnPref[];
	sortKey: SortKey;
	sortDir: SortDir;
	onSort: (key: SortKey) => void;
	/**
	 * Actively scrolling: hide search input and header action icons,
	 * keep column label text (and active sort chevron). Idle restores.
	 */
	compact?: boolean;
	/** Inline title search; hidden when the shared query is not controlled. */
	searchEnabled: boolean;
	inputValue: string;
	onInputChange: (value: string) => void;
	/** Publication sync (metadata + Host tag/metrics projection). */
	canSyncPublication: boolean;
	onSyncPublication: () => void;
	/** Batch citation-count refresh for papers in scope. */
	canRefreshCitations: boolean;
	onRefreshCitations: () => void;
	/** EasyScholar metrics displayed under the publication column (in order). */
	easyScholarRanks: readonly EasyScholarRankId[];
	onEasyScholarRanksChange: (next: EasyScholarRankId[]) => void;
	/** Tags-column filter popover. */
	availableTags: PaperTag[];
	tagFilterSet: Set<string>;
	tagFilterActive: boolean;
	onToggleTagFilter: (name: string) => void;
	onClearTagFilter: () => void;
	/** Progress-column filter: which reading state the list shows. */
	readingFilter: ReadingState | "all";
	onReadingFilterChange: (next: ReadingState | "all") => void;
	/** Column customization (drag reorder + show/hide menu). */
	canCustomizeColumns: boolean;
	onToggleColumn: (key: SortKey) => void;
	dateFormat: LibraryDateFormat;
	onDateFormatChange: (format: LibraryDateFormat) => void;
	/** Progress column: show the reading-state label beside the icon. */
	progressShowText: boolean;
	onProgressShowTextChange: (showText: boolean) => void;
	onResetColumns: () => void;
	onColumnReorder: (fromKey: SortKey, toKey: SortKey) => void;
	onColumnResize: (key: SortKey, width: number | null, commit: boolean) => void;
	vaultPath?: string | null;
	/** Selection mode: leading select-all checkbox column is drawn. */
	showSelection: boolean;
	allSelected: boolean;
	someSelected: boolean;
	onToggleAll: (next: boolean) => void;
};

export const LibraryTableHeader = memo(function LibraryTableHeader({
	t,
	columns,
	visibleColumns,
	sortKey,
	sortDir,
	onSort,
	compact = false,
	searchEnabled,
	inputValue,
	onInputChange,
	canSyncPublication,
	onSyncPublication,
	canRefreshCitations,
	onRefreshCitations,
	easyScholarRanks,
	onEasyScholarRanksChange,
	availableTags,
	tagFilterSet,
	tagFilterActive,
	onToggleTagFilter,
	onClearTagFilter,
	readingFilter,
	onReadingFilterChange,
	canCustomizeColumns,
	onToggleColumn,
	dateFormat,
	onDateFormatChange,
	progressShowText,
	onProgressShowTextChange,
	onResetColumns,
	onColumnReorder,
	onColumnResize,
	vaultPath,
	showSelection,
	allSelected,
	someSelected,
	onToggleAll,
}: LibraryTableHeaderProps) {
	// --- Column customization (order + visibility) ---
	const [dragKey, setDragKey] = useState<SortKey | null>(null);
	const [dragOverKey, setDragOverKey] = useState<SortKey | null>(null);
	const [tagFilterOpen, setTagFilterOpen] = useState(false);
	const [readingFilterOpen, setReadingFilterOpen] = useState(false);
	// Custom Property Dialog states
	const customProps = useCustomProperties();
	const [createPropOpen, setCreatePropOpen] = useState(false);
	const [renamePropTarget, setRenamePropTarget] =
		useState<CustomProperty | null>(null);
	const [deletePropTarget, setDeletePropTarget] =
		useState<CustomProperty | null>(null);

	useEffect(() => {
		if (compact) {
			setTagFilterOpen(false);
			setReadingFilterOpen(false);
		}
	}, [compact]);

	const showActions = !compact;
	/** Fade chrome in place (keeps h-10); hide instantly, restore with fade-in. */
	const chromeFadeClass = showActions
		? "opacity-100 duration-300"
		: "pointer-events-none opacity-0 duration-0";

	return (
		<ContextMenu>
			<ContextMenuTrigger asChild>
				<thead
					data-library-header
					className="sticky top-0 z-[1] select-none border-b border-transparent bg-background/72 shadow-[0_1px_0_0_color-mix(in_oklch,var(--border)_55%,transparent)] backdrop-blur-xl backdrop-saturate-150 supports-backdrop-blur:bg-background/60"
				>
					<tr className="text-muted-foreground text-xs tracking-wide">
						{showSelection ? (
							<th className="w-8 min-w-8 p-0 font-normal">
								<div className="flex h-10 items-center justify-center">
									<Checkbox
										checked={
											allSelected
												? true
												: someSelected
													? "indeterminate"
													: false
										}
										aria-label={t("papersLibrary.selection.selectAll")}
										title={t("papersLibrary.selection.selectAll")}
										onClick={(e) => e.stopPropagation()}
										onMouseDown={(e) => e.stopPropagation()}
										onCheckedChange={(next) => onToggleAll(next === true)}
									/>
								</div>
							</th>
						) : null}
						{visibleColumns.map((col) => {
							const meta = getColumnMeta(col.key);
							const active = sortKey === col.key;
							const isDragOver = dragOverKey === col.key && dragKey !== col.key;
							const isTitle = col.key === "title";
							const isTags = col.key === "tags";
							const isProgress = col.key === "progress";
							const isPublication = col.key === "publication";
							return (
								<th
									key={col.key}
									className={cn(
										meta.headerClassName,
										"relative p-0 font-medium",
										dragKey === col.key && "opacity-50",
										isDragOver && "bg-muted",
									)}
									aria-sort={
										active
											? sortDir === "asc"
												? "ascending"
												: "descending"
											: "none"
									}
									draggable={canCustomizeColumns && col.key !== "progress"}
									onDragStart={(e) => {
										const target = e.target as HTMLElement;
										if (
											target.closest(
												"input,button[data-library-header-action],[data-library-resize]",
											)
										) {
											e.preventDefault();
											return;
										}
										setDragKey(col.key);
										e.dataTransfer.effectAllowed = "move";
										e.dataTransfer.setData("text/plain", col.key);
									}}
									onDragOver={(e) => {
										if (!dragKey) return;
										e.preventDefault();
										e.dataTransfer.dropEffect = "move";
										if (dragOverKey !== col.key) setDragOverKey(col.key);
									}}
									onDrop={(e) => {
										e.preventDefault();
										const from = dragKey;
										setDragKey(null);
										setDragOverKey(null);
										if (!from || from === col.key) return;
										onColumnReorder(from, col.key);
									}}
									onDragEnd={() => {
										setDragKey(null);
										setDragOverKey(null);
									}}
								>
									{/* Fixed h-10 so compact fade never changes header height. */}
									<div
										className={cn(
											"flex h-10 min-w-0 items-center gap-1.5",
											isProgress && !progressShowText
												? "justify-center px-0"
												: "px-3.5",
										)}
									>
										<button
											type="button"
											className={cn(
												"flex min-w-0 shrink items-center gap-1 py-1 text-left",
												isProgress && !progressShowText && "hidden",
												col.key === "progress"
													? "cursor-default"
													: "cursor-grab active:cursor-grabbing",
												"hover:text-foreground",
												"focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
												active && "text-foreground",
											)}
											onClick={() => onSort(col.key)}
											onKeyDown={(event) => {
												if (
													event.key !== "ContextMenu" &&
													!(event.shiftKey && event.key === "F10")
												) {
													return;
												}
												event.preventDefault();
												const trigger = event.currentTarget;
												const { left, bottom } =
													trigger.getBoundingClientRect();
												trigger.dispatchEvent(
													new MouseEvent("contextmenu", {
														bubbles: true,
														cancelable: true,
														clientX: left,
														clientY: bottom,
													}),
												);
											}}
											aria-label={t("papersLibrary.sortBy", {
												column: col.key.startsWith("prop:")
													? meta.labelKey
													: t(meta.labelKey),
											})}
										>
											{isProgress && !progressShowText ? (
												<span className="sr-only">{t(meta.labelKey)}</span>
											) : (
												<span className="truncate">
													{col.key.startsWith("prop:")
														? meta.labelKey
														: t(meta.labelKey)}
												</span>
											)}
											{isProgress && !progressShowText ? null : (
												<span
													className={cn(
														"inline-flex transition-opacity ease-out",
														showActions || active
															? "opacity-100 duration-300"
															: "opacity-0 duration-0",
													)}
													aria-hidden={!showActions && !active}
												>
													<SortIcon active={active} dir={sortDir} />
												</span>
											)}
											{isTags || (isProgress && progressShowText) ? (
												<span
													className={cn(
														"size-1.5 shrink-0 rounded-full bg-primary transition-opacity ease-out",
														!showActions &&
															(isProgress
																? readingFilter !== "all"
																: tagFilterActive)
															? "opacity-100 duration-300"
															: "opacity-0 duration-0",
													)}
													aria-hidden
												/>
											) : null}
										</button>
										{isTitle && searchEnabled ? (
											<div
												className={cn(
													"relative ml-1 min-w-0 flex-1 transition-opacity ease-out",
													chromeFadeClass,
												)}
												aria-hidden={!showActions}
											>
												<Search
													className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground"
													aria-hidden
												/>
												<Input
													type="search"
													value={inputValue}
													onChange={(e) => onInputChange(e.target.value)}
													aria-label={t("papersLibrary.search")}
													tabIndex={showActions ? undefined : -1}
													className="h-7 border-transparent bg-muted/70 pl-7 pr-2 text-xs shadow-none placeholder:text-muted-foreground/70 focus:border-primary focus-visible:bg-card"
													onMouseDown={(e) => e.stopPropagation()}
													onClick={(e) => e.stopPropagation()}
													onKeyDown={(e) => e.stopPropagation()}
												/>
											</div>
										) : null}
										{isPublication && canSyncPublication ? (
											<Tooltip>
												<TooltipTrigger asChild>
													<button
														type="button"
														data-library-header-action
														tabIndex={showActions ? undefined : -1}
														className={cn(
															"ml-1 flex size-7 shrink-0 items-center justify-center rounded-md",
															"hover:bg-muted/60 hover:text-foreground",
															"focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
															"transition-opacity ease-out",
															chromeFadeClass,
														)}
														aria-hidden={!showActions}
														aria-label={t("papersLibrary.syncPublication")}
														onClick={(e) => {
															e.stopPropagation();
															onSyncPublication();
														}}
														onMouseDown={(e) => e.stopPropagation()}
													>
														<RefreshCw className="size-3.5" aria-hidden />
													</button>
												</TooltipTrigger>
												<TooltipContent side="bottom">
													{t("papersLibrary.syncPublication")}
												</TooltipContent>
											</Tooltip>
										) : null}
										{isTags ? (
											<Popover
												open={tagFilterOpen}
												onOpenChange={setTagFilterOpen}
											>
												<Tooltip>
													<TooltipTrigger asChild>
														<PopoverTrigger asChild>
															<button
																type="button"
																data-library-header-action
																tabIndex={showActions ? undefined : -1}
																className={cn(
																	"ml-auto flex size-7 shrink-0 items-center justify-center rounded-md",
																	"hover:bg-muted/60 hover:text-foreground",
																	"focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
																	"transition-opacity ease-out",
																	chromeFadeClass,
																	tagFilterActive &&
																		showActions &&
																		"bg-muted/60 text-foreground",
																)}
																aria-hidden={!showActions}
																aria-label={t("papersLibrary.filterTags")}
																aria-pressed={tagFilterActive}
																onClick={(e) => e.stopPropagation()}
																onMouseDown={(e) => e.stopPropagation()}
															>
																<ListFilter className="size-3.5" aria-hidden />
															</button>
														</PopoverTrigger>
													</TooltipTrigger>
													<TooltipContent side="bottom">
														{t("papersLibrary.filterTags")}
													</TooltipContent>
												</Tooltip>
												<PopoverContent
													align="start"
													className="w-56 p-1.5"
													onOpenAutoFocus={(e) => e.preventDefault()}
												>
													{availableTags.length === 0 ? (
														<p className="px-1 py-2 text-muted-foreground text-xs">
															{t("papersLibrary.filterTagsEmpty")}
														</p>
													) : (
														<div className="flex max-h-56 flex-col gap-0.5 overflow-y-auto">
															{availableTags.map((tag) => {
																const selected = tagFilterSet.has(tag.name);
																return (
																	<button
																		key={tag.name}
																		type="button"
																		className={cn(
																			"flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs",
																			"hover:bg-muted/60",
																			selected && "bg-muted/50",
																		)}
																		aria-pressed={selected}
																		onClick={() => onToggleTagFilter(tag.name)}
																	>
																		<span
																			className={cn(
																				"flex size-4 shrink-0 items-center justify-center rounded-[4px] border",
																				selected
																					? "border-primary bg-primary text-primary-foreground"
																					: "border-muted-foreground/40",
																			)}
																			aria-hidden
																		>
																			{selected ? (
																				<Check className="size-3.5" />
																			) : null}
																		</span>
																		<PaperTagChip tag={tag} />
																	</button>
																);
															})}
														</div>
													)}
													{tagFilterActive ? (
														<>
															<div className="my-1.5 h-px bg-border" />
															<button
																type="button"
																className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-muted-foreground text-xs hover:bg-muted/60 hover:text-foreground"
																onClick={onClearTagFilter}
															>
																<X className="size-3" aria-hidden />
																{t("papersLibrary.clearTagFilter")}
															</button>
														</>
													) : null}
												</PopoverContent>
											</Popover>
										) : null}
										{isProgress && progressShowText ? (
											<Popover
												open={readingFilterOpen}
												onOpenChange={setReadingFilterOpen}
											>
												<Tooltip>
													<TooltipTrigger asChild>
														<PopoverTrigger asChild>
															<button
																type="button"
																data-library-header-action
																tabIndex={showActions ? undefined : -1}
																className={cn(
																	"ml-auto flex size-7 shrink-0 items-center justify-center rounded-md",
																	"hover:bg-muted/60 hover:text-foreground",
																	"focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
																	"transition-opacity ease-out",
																	chromeFadeClass,
																	readingFilter !== "all" &&
																		showActions &&
																		"bg-muted/60 text-foreground",
																)}
																aria-hidden={!showActions}
																aria-label={t("papersLibrary.filterProgress")}
																aria-pressed={readingFilter !== "all"}
																onClick={(e) => e.stopPropagation()}
																onMouseDown={(e) => e.stopPropagation()}
															>
																<ListFilter className="size-3.5" aria-hidden />
															</button>
														</PopoverTrigger>
													</TooltipTrigger>
													<TooltipContent side="bottom">
														{t("papersLibrary.filterProgress")}
													</TooltipContent>
												</Tooltip>
												<PopoverContent
													align="start"
													className="w-44 p-1.5"
													onOpenAutoFocus={(e) => e.preventDefault()}
												>
													<div className="flex flex-col gap-0.5">
														{READING_FILTER_OPTIONS.map((option) => {
															const selected = readingFilter === option;
															return (
																<button
																	key={option}
																	type="button"
																	className={cn(
																		"flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs",
																		"hover:bg-muted/60",
																		selected && "bg-muted/50",
																	)}
																	aria-pressed={selected}
																	onClick={() => {
																		onReadingFilterChange(option);
																		setReadingFilterOpen(false);
																	}}
																>
																	<span
																		className={cn(
																			"flex size-4 shrink-0 items-center justify-center rounded-[4px] border",
																			selected
																				? "border-primary bg-primary text-primary-foreground"
																				: "border-muted-foreground/40",
																		)}
																		aria-hidden
																	>
																		{selected ? (
																			<Check className="size-3.5" />
																		) : null}
																	</span>
																	{t(
																		option === "all"
																			? "papersLibrary.progressFilterAll"
																			: `papersLibrary.progressState.${option}`,
																	)}
																</button>
															);
														})}
													</div>
												</PopoverContent>
											</Popover>
										) : null}
										{col.key.startsWith("prop:")
											? (() => {
													const propId = col.key.slice(5);
													const prop = customProps.find((p) => p.id === propId);
													if (!prop) return null;
													return (
														<Popover>
															<PopoverTrigger asChild>
																<button
																	type="button"
																	data-library-header-action
																	className={cn(
																		"flex size-5 shrink-0 items-center justify-center rounded p-0.5 text-muted-foreground",
																		"hover:bg-muted/60 hover:text-foreground",
																		"focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
																		"transition-opacity ease-out",
																		chromeFadeClass,
																	)}
																	onClick={(e) => e.stopPropagation()}
																	onMouseDown={(e) => e.stopPropagation()}
																>
																	<MoreHorizontal
																		className="size-3.5"
																		aria-hidden
																	/>
																</button>
															</PopoverTrigger>
															<PopoverContent
																align="start"
																className="w-40 p-1.5 text-xs"
																onClick={(e) => e.stopPropagation()}
															>
																<button
																	type="button"
																	className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-xs text-left hover:bg-muted"
																	onClick={() => setRenamePropTarget(prop)}
																>
																	{t(
																		"papersLibrary.customProperties.renameProperty",
																	)}
																</button>
																<div className="my-0.5 border-t" />
																<button
																	type="button"
																	className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-xs text-destructive text-left hover:bg-destructive/10"
																	onClick={() => setDeletePropTarget(prop)}
																>
																	{t(
																		"papersLibrary.customProperties.deleteProperty",
																	)}
																</button>
															</PopoverContent>
														</Popover>
													);
												})()
											: null}
									</div>
									{canCustomizeColumns && !(isProgress && !progressShowText) ? (
										<LibraryColumnResizeHandle
											label={t("papersLibrary.resizeColumn", {
												column: col.key.startsWith("prop:")
													? meta.labelKey
													: t(meta.labelKey),
											})}
											onResize={(width, commit) =>
												onColumnResize(col.key, width, commit)
											}
										/>
									) : null}
								</th>
							);
						})}
						<th className="w-9 min-w-9 p-0 text-center">
							<div className="flex h-10 items-center justify-center">
								<Tooltip>
									<TooltipTrigger asChild>
										<button
											type="button"
											onClick={() => setCreatePropOpen(true)}
											className={cn(
												"flex size-7 items-center justify-center rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted/80 hover:text-foreground",
												chromeFadeClass,
											)}
											aria-label={t(
												"papersLibrary.customProperties.addProperty",
											)}
										>
											<Plus className="size-3.5" />
										</button>
									</TooltipTrigger>
									<TooltipContent side="bottom">
										{t("papersLibrary.customProperties.addProperty")}
									</TooltipContent>
								</Tooltip>
							</div>
						</th>
					</tr>
				</thead>
			</ContextMenuTrigger>
			<ContextMenuContent className="w-44">
				<ContextMenuLabel>
					{t("papersLibrary.columnsMenuLabel")}
				</ContextMenuLabel>
				{columns.map((col) => {
					const { labelKey } = getColumnMeta(col.key);
					const label = col.key.startsWith("prop:") ? labelKey : t(labelKey);
					if (
						col.key === "date" ||
						col.key === "publication" ||
						col.key === "citations" ||
						col.key === "progress"
					) {
						const isDate = col.key === "date";
						const isPublication = col.key === "publication";
						const isCitations = col.key === "citations";
						const isProgressCol = col.key === "progress";
						return (
							<ContextMenuSub key={col.key}>
								<ContextMenuSubTrigger
									disabled={
										(isDate && !canCustomizeColumns) ||
										(isProgressCol && !canCustomizeColumns) ||
										(isCitations &&
											!canCustomizeColumns &&
											!canRefreshCitations)
									}
								>
									<span className="flex-1 truncate">{label}</span>
									{col.visible ? (
										<Check
											className="size-3.5 shrink-0 text-muted-foreground"
											aria-hidden
										/>
									) : null}
								</ContextMenuSubTrigger>
								<ContextMenuSubContent
									className={
										isPublication ? "w-60" : isProgressCol ? "w-48" : "w-44"
									}
								>
									<ContextMenuCheckboxItem
										checked={col.visible}
										disabled={!canCustomizeColumns}
										onSelect={(e) => e.preventDefault()}
										onCheckedChange={() => onToggleColumn(col.key)}
									>
										{t("papersLibrary.showColumn")}
									</ContextMenuCheckboxItem>
									{isProgressCol ? (
										<>
											<ContextMenuCheckboxItem
												checked={progressShowText}
												disabled={!canCustomizeColumns}
												onSelect={(e) => e.preventDefault()}
												onCheckedChange={(next) =>
													onProgressShowTextChange(next === true)
												}
											>
												{t("papersLibrary.progressShowText")}
											</ContextMenuCheckboxItem>
											<ContextMenuSeparator />
											<ContextMenuLabel>
												{t("papersLibrary.filterProgress")}
											</ContextMenuLabel>
											<ContextMenuRadioGroup
												value={readingFilter}
												onValueChange={(value) => {
													if (
														value === "all" ||
														value === "unread" ||
														value === "reading" ||
														value === "read"
													) {
														onReadingFilterChange(value);
													}
												}}
											>
												{READING_FILTER_OPTIONS.map((option) => (
													<ContextMenuRadioItem
														key={option}
														value={option}
														onSelect={(e) => e.preventDefault()}
													>
														{t(
															option === "all"
																? "papersLibrary.progressFilterAll"
																: `papersLibrary.progressState.${option}`,
														)}
													</ContextMenuRadioItem>
												))}
											</ContextMenuRadioGroup>
										</>
									) : (
										<ContextMenuSeparator />
									)}
									{isCitations ? (
										<ContextMenuItem
											disabled={!canRefreshCitations}
											onSelect={onRefreshCitations}
										>
											<RefreshCw className="size-3.5" aria-hidden />
											{t("papersLibrary.refreshCitations")}
										</ContextMenuItem>
									) : null}
									{isDate ? (
										<>
											<ContextMenuLabel>
												{t("papersLibrary.dateFormat.label")}
											</ContextMenuLabel>
											<ContextMenuRadioGroup
												value={dateFormat}
												onValueChange={(value) => {
													if (value === "full" || value === "year") {
														onDateFormatChange(value);
													}
												}}
											>
												<ContextMenuRadioItem
													value="full"
													onSelect={(e) => e.preventDefault()}
												>
													{t("papersLibrary.dateFormat.full")}
												</ContextMenuRadioItem>
												<ContextMenuRadioItem
													value="year"
													onSelect={(e) => e.preventDefault()}
												>
													{t("papersLibrary.dateFormat.year")}
												</ContextMenuRadioItem>
											</ContextMenuRadioGroup>
										</>
									) : null}
									{isPublication ? (
										<>
											<ContextMenuLabel>
												{t("papersLibrary.venueMetricsTitle")}
											</ContextMenuLabel>
											<div className="pb-0.5">
												<EasyScholarRanksList
													ranks={easyScholarRanks}
													onChange={onEasyScholarRanksChange}
													maxListHeightClass="max-h-56"
													inContextMenu
												/>
											</div>
										</>
									) : null}
								</ContextMenuSubContent>
							</ContextMenuSub>
						);
					}
					return (
						<ContextMenuCheckboxItem
							key={col.key}
							checked={col.visible}
							disabled={col.key === "title" || !canCustomizeColumns}
							onSelect={(e) => e.preventDefault()}
							onCheckedChange={() => onToggleColumn(col.key)}
						>
							{label}
						</ContextMenuCheckboxItem>
					);
				})}
				<ContextMenuSeparator />
				<ContextMenuItem onSelect={() => setCreatePropOpen(true)}>
					<Plus className="size-3.5 mr-1.5" />
					{t("papersLibrary.customProperties.addProperty")}
				</ContextMenuItem>
				<ContextMenuSeparator />
				<ContextMenuItem
					disabled={!canCustomizeColumns}
					onSelect={() => onResetColumns()}
				>
					{t("papersLibrary.resetColumns")}
				</ContextMenuItem>
			</ContextMenuContent>
			<CreatePropertyDialog
				open={createPropOpen}
				onOpenChange={setCreatePropOpen}
				vaultPath={vaultPath}
			/>
			<RenamePropertyDialog
				property={renamePropTarget}
				open={Boolean(renamePropTarget)}
				onOpenChange={(open) => !open && setRenamePropTarget(null)}
			/>
			<DeletePropertyDialog
				property={deletePropTarget}
				open={Boolean(deletePropTarget)}
				onOpenChange={(open) => !open && setDeletePropTarget(null)}
			/>
		</ContextMenu>
	);
});
