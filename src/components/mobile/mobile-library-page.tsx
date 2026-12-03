import { BookOpen, ChevronRight } from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import {
	filterLibraryPapers,
	type LibraryFilters,
	libraryFilterOptions,
} from "@/components/mobile/library-filters";
import { PaperTitle } from "@/components/paper/paper-title";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/core/utils";
import type { PaperMetadata } from "@/lib/paper/types";

export function MobileLibraryPage({
	papers,
	loading,
	selected,
	onSelect,
	query,
	filters,
	onFiltersChange,
	onClear,
}: {
	papers: PaperMetadata[];
	loading: boolean;
	selected: PaperMetadata | null;
	onSelect: (paper: PaperMetadata) => void;
	query: string;
	filters: LibraryFilters;
	onFiltersChange: (filters: LibraryFilters) => void;
	onClear: () => void;
}) {
	const { t } = useTranslation("mobile");
	const options = useMemo(() => libraryFilterOptions(papers), [papers]);
	const filtered = useMemo(
		() => filterLibraryPapers(papers, query, filters),
		[papers, query, filters],
	);
	const isFiltered = Boolean(
		query.trim() || Object.values(filters).some(Boolean),
	);
	const initialLoading = loading && papers.length === 0;
	const clearButton = (
		<Button variant="ghost" className="h-11" onClick={onClear}>
			{t("library.clearFilters")}
		</Button>
	);
	return (
		<section className="flex h-full min-h-0 select-none flex-col">
			{!initialLoading && (papers.length > 0 || isFiltered) && (
				<div className="shrink-0 border-b">
					{/* Scrolling filter controls must not trigger the app's tab swipe. */}
					<div
						className="flex gap-2 overflow-x-auto px-4 py-2 md:px-6"
						onTouchStart={(event) => event.stopPropagation()}
					>
						<FilterSelect
							label={t("library.folder")}
							value={filters.folder}
							options={options.folders.map(([key, label]) => [
								key,
								key === "papers"
									? t("library.rootFolder")
									: label.replace(/^papers\//i, ""),
							])}
							onChange={(folder) => onFiltersChange({ ...filters, folder })}
						/>
						<FilterSelect
							label={t("library.tag")}
							value={filters.tag}
							options={options.tags.map((tag) => [tag, tag])}
							onChange={(tag) => onFiltersChange({ ...filters, tag })}
						/>
						<FilterSelect
							label={t("library.year")}
							value={filters.year}
							options={options.years.map((year) => [
								String(year),
								String(year),
							])}
							onChange={(year) => onFiltersChange({ ...filters, year })}
						/>
						<FilterSelect
							label={t("library.author")}
							value={filters.author}
							options={options.authors.map((author) => [author, author])}
							onChange={(author) => onFiltersChange({ ...filters, author })}
						/>
						<FilterSelect
							label={t("library.readStatus")}
							value={filters.read}
							options={[
								["read", t("library.read")],
								["unread", t("library.unread")],
							]}
							onChange={(value) =>
								onFiltersChange({
									...filters,
									read: value === "read" || value === "unread" ? value : "",
								})
							}
						/>
					</div>
					<div className="flex min-h-8 items-center justify-between px-4 text-muted-foreground text-sm md:px-6">
						<output aria-live="polite">
							{t("library.resultCount", { count: filtered.length })}
						</output>
						{isFiltered && filtered.length > 0 && clearButton}
					</div>
				</div>
			)}
			<div className="agentero-scroll flex-1">
				{initialLoading ? (
					<ul className="divide-y" aria-busy="true">
						<li className="sr-only" role="status">
							{t("library.loading")}
						</li>
						{["one", "two", "three", "four", "five", "six"].map((key) => (
							<li
								key={key}
								aria-hidden="true"
								className="flex items-center gap-3 px-4 py-4.5 md:px-6"
							>
								<Skeleton className="size-11 shrink-0 rounded-lg" />
								<span className="min-w-0 flex-1 space-y-2">
									<Skeleton className="h-4 w-4/5" />
									<Skeleton className="h-3 w-1/2" />
								</span>
							</li>
						))}
					</ul>
				) : (
					<>
						<ul className="content-arrive divide-y">
							{filtered.map((paper) => (
								<li key={paper.path ?? paper.id}>
									<button
										type="button"
										onClick={() => onSelect(paper)}
										className={cn(
											"flex w-full items-center gap-3 px-4 py-4.5 text-left md:px-6",
											selected?.id === paper.id && "bg-muted/60",
										)}
									>
										<div className="grid size-11 shrink-0 place-items-center rounded-lg border bg-muted text-muted-foreground">
											<BookOpen className="size-5" />
										</div>
										<span className="min-w-0 flex-1">
											<span className="line-clamp-2 block font-medium text-base leading-6">
												<PaperTitle text={paper.title} />
											</span>
											<span className="mt-1 block truncate text-muted-foreground text-sm">
												{paper.authors.join(", ")}
												{paper.year ? ` · ${paper.year}` : ""}
											</span>
										</span>
										<ChevronRight className="size-5 shrink-0 text-muted-foreground" />
									</button>
								</li>
							))}
						</ul>
						{filtered.length === 0 ? (
							<div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center text-muted-foreground text-sm">
								{isFiltered ? t("library.noMatches") : t("library.empty")}
								{isFiltered && clearButton}
							</div>
						) : null}
					</>
				)}
			</div>
		</section>
	);
}

function FilterSelect({
	label,
	value,
	options,
	onChange,
}: {
	label: string;
	value: string;
	options: [string, string][];
	onChange: (value: string) => void;
}) {
	return (
		<select
			aria-label={label}
			value={value}
			onChange={(event) => onChange(event.target.value)}
			className={cn(
				"h-11 max-w-44 shrink-0 truncate rounded-md border bg-background px-2 text-base md:text-sm",
				value && "border-primary",
			)}
		>
			<option value="">{label}</option>
			{value && !options.some(([key]) => key === value) && (
				<option value={value}>{value}</option>
			)}
			{options.map(([key, name]) => (
				<option key={key} value={key}>
					{name}
				</option>
			))}
		</select>
	);
}
