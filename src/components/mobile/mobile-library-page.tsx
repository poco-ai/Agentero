import {
	Bookmark,
	BookOpen,
	CircleCheck,
	CircleEllipsis,
	Download,
	RotateCw,
	SlidersHorizontal,
} from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	filterLibraryPapers,
	type LibraryFilters,
	libraryFilterOptions,
} from "@/components/mobile/library-filters";
import { PaperTitle } from "@/components/paper/paper-title";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { notifyError } from "@/lib/core/notify";
import { readJsonStorage, writeJsonStorage } from "@/lib/core/storage";
import { cn } from "@/lib/core/utils";
import type { PaperMetadata } from "@/lib/paper/types";
import { readReadingPage } from "@/lib/pdf/reading-position";
import type { LibraryState } from "./hooks/use-mobile-papers";
import { MobilePaperDetails } from "./mobile-paper-details";
import { MobileVaultResults } from "./mobile-vault-results";
import { getRecent, markRecent } from "./offline-library";

export function MobileLibraryPage({
	scope,
	libraryState,
	connected,
	canWrite = true,
	papers,
	loading,
	selected,
	onSelect,
	query,
	filters,
	onFiltersChange,
	onClear,
}: {
	scope: string;
	libraryState: LibraryState;
	connected: boolean;
	canWrite?: boolean;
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
	const { failed, storageFailed, updated, refresh, pins, restoring } =
		libraryState;
	const [details, setDetails] = useState<PaperMetadata | null>(null);
	const [showFilters, setShowFilters] = useState(false);
	const [shelf, setShelf] = useState<"all" | "recent" | "saved" | "later">(
		"all",
	);
	const [limit, setLimit] = useState(60);
	const [recent, setRecent] = useState(() => getRecent(scope));
	const laterKey = `mobile-shelf:${scope}`;
	const [later, setLater] = useState<string[]>(() => {
		const ids = readJsonStorage<string[]>(laterKey, []);
		return Array.isArray(ids) ? ids : [];
	});
	const toggleLater = (id: string) => {
		const next = later.includes(id)
			? later.filter((item) => item !== id)
			: [id, ...later];
		if (writeJsonStorage(laterKey, next)) setLater(next);
		else notifyError(t("shelf.storageFailed"));
	};
	const pinMap = useMemo(
		() => new Map(pins.map((pin) => [pin.paper.id, pin])),
		[pins],
	);
	const rows = useMemo(() => {
		const all = new Map(papers.map((p) => [p.id, p]));
		const lookup = (id: string) => all.get(id) ?? pinMap.get(id)?.paper;
		if (shelf === "saved")
			return [...pins]
				.sort((a, b) => b.pinnedAt - a.pinnedAt)
				.map((pin) => all.get(pin.paper.id) ?? pin.paper);
		if (shelf === "all")
			return !updated && !papers.length ? pins.map((pin) => pin.paper) : papers;
		return (shelf === "recent" ? recent : later)
			.map(lookup)
			.filter((row): row is PaperMetadata => !!row);
	}, [papers, pinMap, pins, shelf, recent, later, updated]);
	const filtered = useMemo(
		() => filterLibraryPapers(rows, query, filters),
		[rows, query, filters],
	);
	const activeFilters = Object.values(filters).filter(Boolean).length;
	const isFiltered = !!(query.trim() || activeFilters);
	const initialLoading = loading && !updated && !rows.length;
	const open = (paper: PaperMetadata) => {
		markRecent(scope, paper.id);
		setRecent(getRecent(scope));
		setDetails(null);
		onSelect(paper);
	};
	const clearButton = (
		<Button variant="ghost" size="sm" onClick={onClear}>
			{t("library.clearFilters")}
		</Button>
	);
	return (
		<section className="flex h-full min-h-0 select-none flex-col">
			<div className="shrink-0 border-b">
				<div className="flex items-center gap-1 px-2 md:px-5">
					<div
						className="flex min-w-0 flex-1 overflow-x-auto"
						onTouchStart={(event) => event.stopPropagation()}
					>
						{(["all", "recent", "later", "saved"] as const).map((key) => (
							<button
								key={key}
								type="button"
								aria-pressed={shelf === key}
								className="min-h-11 shrink-0 border-transparent border-b-2 px-2 text-muted-foreground text-sm aria-pressed:border-foreground aria-pressed:font-medium aria-pressed:text-foreground"
								onClick={() => {
									setShelf(key);
									setLimit(60);
								}}
							>
								{t(`shelf.${key}`)}
							</button>
						))}
					</div>
					<Button
						variant="ghost"
						size="icon"
						aria-label={t("shelf.filters")}
						aria-expanded={showFilters}
						onClick={() => setShowFilters(!showFilters)}
					>
						<SlidersHorizontal />
						{activeFilters || null}
					</Button>
					<Button
						variant="ghost"
						size="icon"
						aria-label={t("shelf.refresh")}
						disabled={!connected || loading}
						onClick={() => void refresh()}
					>
						<RotateCw className={loading ? "animate-spin" : ""} />
					</Button>
				</div>
				{showFilters && (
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
				)}
				<div className="flex min-h-8 items-center justify-between gap-1 px-4 text-muted-foreground text-xs md:px-6">
					{!initialLoading && (rows.length > 0 || updated) && (
						<output aria-live="polite">
							{t("library.resultCount", { count: filtered.length })}
							{shelf === "saved" &&
								` · ${(pins.reduce((total, pin) => total + pin.size, 0) / 1048576).toFixed(1)} MiB`}
						</output>
					)}
					{isFiltered && clearButton}
				</div>
			</div>
			<div
				key={shelf + JSON.stringify([query, filters])}
				className="agentero-scroll flex-1"
			>
				{(!connected || failed || storageFailed) && (
					<div
						role="status"
						className="space-y-1 bg-muted/50 px-4 py-3 text-muted-foreground text-sm"
					>
						{(!connected || failed) && (
							<p>{t(connected ? "shelf.failed" : "shelf.offline")}</p>
						)}
						{updated && (
							<p>
								{t("shelf.updated", {
									time: new Date(updated).toLocaleString(),
								})}
							</p>
						)}
						{storageFailed && <p>{t("shelf.storageFailed")}</p>}
					</div>
				)}
				{query.trim() && connected && (
					<MobileVaultResults
						key={query}
						papers={papers}
						query={query.trim()}
						onOpen={open}
					/>
				)}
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
							{filtered.slice(0, limit).map((paper) => {
								const page = readReadingPage(JSON.stringify([scope, paper.id]));
								const pinned = pinMap.has(paper.id);
								const saved = later.includes(paper.id);
								return (
									<li key={paper.id} className="flex items-center gap-1 pr-2">
										<button
											type="button"
											onClick={() => open(paper)}
											className={cn(
												"flex min-w-0 flex-1 items-center gap-3 py-4 pl-4 text-left md:pl-6",
												selected?.id === paper.id && "bg-muted/60",
											)}
										>
											<div className="grid size-11 shrink-0 place-items-center rounded-lg border bg-muted text-muted-foreground">
												{pinned ? (
													<Download
														className="size-5"
														aria-label={t("shelf.downloaded")}
													/>
												) : paper.is_read ? (
													<CircleCheck
														aria-label={t("library.read")}
														className="size-5 text-primary"
													/>
												) : (
													<BookOpen className="size-5" />
												)}
											</div>
											<span className="min-w-0 flex-1">
												<span className="line-clamp-2 block font-medium text-base leading-6">
													<PaperTitle text={paper.title} />
												</span>
												<span className="mt-1 block truncate text-muted-foreground text-sm">
													{page > 1 && (
														<strong>{t("shelf.page", { page })} · </strong>
													)}
													{paper.authors.join(", ")}
													{paper.year ? ` · ${paper.year}` : ""}
												</span>
											</span>
										</button>
										<Button
											variant="ghost"
											size="icon"
											aria-label={t(
												saved ? "shelf.unsaveLater" : "shelf.saveLater",
											)}
											aria-pressed={saved}
											onClick={() => toggleLater(paper.id)}
										>
											<Bookmark className={saved ? "fill-current" : ""} />
										</Button>
										<Button
											variant="ghost"
											size="icon"
											aria-label={t("shelf.details", { title: paper.title })}
											onClick={() => setDetails(paper)}
										>
											<CircleEllipsis />
										</Button>
									</li>
								);
							})}
						</ul>
						{filtered.length > limit && (
							<Button
								className="w-full"
								variant="ghost"
								onClick={() => setLimit((n) => n + 60)}
							>
								{t("shelf.more")}
							</Button>
						)}
						{filtered.length === 0 &&
						!restoring &&
						(shelf !== "all" ||
							rows.length > 0 ||
							(connected && updated && !failed)) ? (
							<div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center text-muted-foreground text-sm">
								{isFiltered
									? t("library.noMatches")
									: shelf === "saved"
										? t("shelf.emptySaved")
										: shelf === "recent"
											? t("shelf.emptyRecent")
											: shelf === "later"
												? t("shelf.emptyLater")
												: t("library.empty")}
							</div>
						) : null}
					</>
				)}
			</div>
			{details && (
				<MobilePaperDetails
					canWrite={canWrite}
					key={details.id}
					scope={scope}
					connected={connected && papers.some((p) => p.id === details.id)}
					initial={details}
					libraryState={libraryState}
					pin={pinMap.get(details.id)}
					onOpen={open}
					onClose={() => setDetails(null)}
				/>
			)}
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
