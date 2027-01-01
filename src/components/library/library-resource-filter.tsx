import {
	BookOpen,
	ChevronDown,
	Filter,
	Languages,
	type LucideIcon,
	NotebookPen,
	RefreshCw,
	ScanText,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import type { PaperRow } from "@/components/library/library-row-utils";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/core/utils";
import type { ReadingState } from "@/lib/paper/reading-progress";
import { paperResources, type ResourceRow } from "@/lib/paper/resources";
import type { PaperLibraryRow } from "@/lib/paper/types";

type Selection = {
	notes: "hasNotes" | "noNotes";
	translation: ResourceRow["translation"] | "working" | "translated";
	layout: ResourceRow["layout"]["status"] | "working";
};
export type ResourceFilter = Partial<{
	[K in keyof Selection]: Selection[K][];
}>;

export function matchesResources(
	row: ResourceRow | undefined,
	filter: ResourceFilter,
) {
	if (!row) return false;
	const { notes, translation, layout } = filter;
	return (
		(!notes?.length || notes.includes(row.notes ? "hasNotes" : "noNotes")) &&
		(!translation?.length ||
			translation.includes(row.translation) ||
			(translation.includes("translated") &&
				["ready", "available", "partial"].includes(row.translation)) ||
			(translation.includes("working") &&
				["queued", "running"].includes(row.translation))) &&
		(!layout?.length ||
			layout.includes(row.layout.status) ||
			(layout.includes("working") &&
				["queued", "running"].includes(row.layout.status)))
	);
}

export function canRepairLayout(row?: ResourceRow) {
	return (
		!!row &&
		(row.layout.status === "missing" || row.layout.status === "failed") &&
		row.translation !== "queued" &&
		row.translation !== "running"
	);
}

function FilterSelect<T extends string>({
	icon: Icon,
	label,
	selected,
	options,
	onChange,
	multiple = false,
}: {
	icon: LucideIcon;
	label: string;
	selected: readonly T[];
	options: readonly [T, string][];
	onChange: (values: T[]) => void;
	multiple?: boolean;
}) {
	const { t, i18n } = useTranslation("sidebar");
	const all = t("papersLibrary.progressFilterAll");
	const labels = options
		.filter(([value]) => selected.includes(value))
		.map(([, text]) => text);
	const summary = labels.length
		? labels.join(i18n.language.startsWith("zh") ? "、" : ", ")
		: all;
	return (
		<div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)] items-center gap-2">
			<span className="inline-flex items-center gap-2 text-xs font-medium">
				<Icon
					className="size-4 shrink-0 text-muted-foreground"
					strokeWidth={1.75}
					aria-hidden
				/>
				{label}
			</span>
			<DropdownMenu modal={false}>
				<DropdownMenuTrigger asChild>
					<button
						type="button"
						data-resource-selector={label}
						aria-label={`${label} ${summary}`}
						title={summary}
						className={cn(
							"flex h-7 min-w-0 items-center justify-between gap-1.5 rounded-lg border border-(--hairline) bg-card px-2.5 text-xs shadow-xs outline-none transition-colors hover:border-border hover:bg-accent/70 focus-visible:ring-2 focus-visible:ring-ring/50 data-[state=open]:bg-accent/80",
							!labels.length && "text-muted-foreground",
						)}
					>
						<span className="flex min-w-0 items-center gap-1.5">
							<span className="truncate">
								{labels.length > 2 ? labels[0] : summary}
							</span>
							{labels.length > 2 && (
								<span className="shrink-0 tabular-nums text-muted-foreground">
									+{labels.length - 1}
								</span>
							)}
						</span>
						<ChevronDown
							aria-hidden
							className="size-3.5 shrink-0 text-muted-foreground"
						/>
					</button>
				</DropdownMenuTrigger>
				<DropdownMenuContent
					align="end"
					className="min-w-40"
					aria-label={label}
				>
					<DropdownMenuCheckboxItem
						checked={!selected.length}
						className="text-xs"
						onCheckedChange={() => onChange([])}
					>
						{all}
					</DropdownMenuCheckboxItem>
					<DropdownMenuSeparator />
					{options.map(([value, text]) => {
						const checked = selected.includes(value);
						return (
							<DropdownMenuCheckboxItem
								key={value}
								checked={checked}
								className="text-xs"
								onSelect={(event) => {
									if (multiple) event.preventDefault();
								}}
								onCheckedChange={() =>
									onChange(
										checked
											? selected.filter((item) => item !== value)
											: multiple
												? [...selected, value]
												: [value],
									)
								}
							>
								{text}
							</DropdownMenuCheckboxItem>
						);
					})}
				</DropdownMenuContent>
			</DropdownMenu>
		</div>
	);
}

export function LibraryResourceFilter({
	filters,
	onChange,
	reading,
	onReadingChange,
	rows,
	onRepair,
}: {
	filters: ResourceFilter;
	onChange: (filter: ResourceFilter) => void;
	reading: ReadingState | "all";
	onReadingChange: (state: ReadingState | "all") => void;
	rows: PaperRow[];
	onRepair: (papers: PaperLibraryRow[]) => void;
}) {
	const { t } = useTranslation("sidebar");
	const [open, setOpen] = useState(false);
	const resources = useStore(paperResources, (s) => (open ? s.rows : null));
	const repair = resources
		? rows
				.filter(
					({ paper }) =>
						paper.type !== "html" &&
						paper.has_pdf !== false &&
						canRepairLayout(resources.get(paper.path ?? "")),
				)
				.map((r) => r.paper)
		: [];
	const count = Object.keys(filters).length + Number(reading !== "all");
	function update<K extends keyof Selection>(key: K, values: Selection[K][]) {
		const next = { ...filters, [key]: values };
		if (!values.length) delete next[key];
		onChange(next);
	}
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger asChild>
				<Button
					variant="ghost"
					size={count ? "sm" : "icon-sm"}
					className={cn(
						"text-muted-foreground",
						count > 0 && "bg-accent text-foreground",
					)}
					title={t("resources.filter")}
					aria-label={t("resources.filter")}
				>
					<Filter className="size-3.5" aria-hidden />
					{count || null}
				</Button>
			</PopoverTrigger>
			<PopoverContent
				align="end"
				className="w-[19rem] max-w-[90vw] gap-2 px-3.5 py-3"
			>
				<div className="mb-1.5 flex items-center justify-between">
					<span className="text-sm font-medium">{t("resources.filter")}</span>
					<button
						type="button"
						className="text-xs text-muted-foreground hover:text-foreground disabled:opacity-40"
						disabled={!count}
						onClick={() => {
							onChange({});
							onReadingChange("all");
						}}
					>
						{t("resources.clear")}
					</button>
				</div>
				<FilterSelect<ReadingState>
					icon={BookOpen}
					label={t("papersLibrary.colProgress")}
					selected={reading === "all" ? [] : [reading]}
					onChange={(values) => onReadingChange(values[0] ?? "all")}
					options={(["unread", "reading", "read"] as const).map((value) => [
						value,
						t(`papersLibrary.progressState.${value}`),
					])}
				/>
				<FilterSelect<Selection["notes"]>
					icon={NotebookPen}
					label={t("resources.notes")}
					selected={filters.notes ?? []}
					onChange={(values) => update("notes", values)}
					options={[
						["hasNotes", t("resources.hasNotes")],
						["noNotes", t("resources.noNotes")],
					]}
				/>
				<FilterSelect<Selection["translation"]>
					icon={Languages}
					label={t("resources.translation")}
					selected={filters.translation ?? []}
					multiple
					onChange={(values) => update("translation", values)}
					options={[
						["translated", t("resources.translated")],
						["ready", t("resources.translationState.ready")],
						["partial", t("resources.translationState.partial")],
						["missing", t("resources.translationState.missing")],
						["working", t("resources.working")],
						["failed", t("resources.translationState.failed")],
					]}
				/>
				<FilterSelect<Selection["layout"]>
					icon={ScanText}
					label={t("resources.layout")}
					selected={filters.layout ?? []}
					multiple
					onChange={(values) => update("layout", values)}
					options={[
						["ready", t("resources.layoutState.ready")],
						["warning", t("resources.layoutState.warning")],
						["incomplete", t("resources.layoutState.incomplete")],
						["missing", t("resources.layoutState.missing")],
						["failed", t("resources.layoutState.failed")],
						["no_pdf", t("resources.layoutState.no_pdf")],
						["working", t("resources.working")],
					]}
				/>
				<div className="mt-1 border-(--hairline) border-t pt-2">
					<Button
						className="w-full justify-start gap-2 px-0 text-xs hover:bg-transparent hover:text-brand-ink"
						variant="ghost"
						size="sm"
						disabled={!repair.length}
						onClick={() => {
							setOpen(false);
							onRepair(repair);
						}}
					>
						<RefreshCw aria-hidden className="size-3.5" />
						{t("resources.repair", { count: repair.length })}
					</Button>
				</div>
			</PopoverContent>
		</Popover>
	);
}
