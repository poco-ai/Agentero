import {
	BookOpen,
	CheckCircle2,
	ChevronRight,
	Circle,
	RefreshCw,
	Search,
	X,
} from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { PaperTitle } from "@/components/paper/paper-title";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/core/utils";
import type { PaperMetadata } from "@/lib/paper/types";

type LibraryFilter = "all" | "unread" | "read";

export function MobileLibraryPage({
	papers,
	loading,
	selected,
	onSelect,
	onRefresh,
	onToggleRead,
	query,
	onQueryChange,
}: {
	papers: PaperMetadata[];
	loading: boolean;
	selected: PaperMetadata | null;
	onSelect: (paper: PaperMetadata) => void;
	onRefresh?: () => void;
	onToggleRead?: (paper: PaperMetadata) => void;
	query: string;
	onQueryChange: (next: string) => void;
}) {
	const { t } = useTranslation("mobile");
	const [filter, setFilter] = useState<LibraryFilter>("all");

	const counts = useMemo(() => {
		let unread = 0;
		let read = 0;
		for (const p of papers) {
			if (p.is_read) read += 1;
			else unread += 1;
		}
		return { all: papers.length, unread, read };
	}, [papers]);

	const filtered = useMemo(() => {
		const normalized = query.trim().toLowerCase();
		return papers.filter((paper) => {
			if (filter === "unread" && paper.is_read) return false;
			if (filter === "read" && !paper.is_read) return false;
			if (!normalized) return true;
			const tagNames =
				paper.tags
					?.map((tag) => (typeof tag === "string" ? tag : tag.name))
					.join(" ") ?? "";
			return `${paper.title} ${paper.authors.join(" ")} ${paper.publication ?? ""} ${tagNames}`
				.toLowerCase()
				.includes(normalized);
		});
	}, [filter, papers, query]);

	return (
		<section className="flex h-full min-h-0 select-none flex-col">
			{/* Search + filter strip */}
			<div className="shrink-0 space-y-2.5 border-b bg-background/60 px-4 py-3 md:px-6">
				<div className="flex items-center gap-2">
					<div className="relative flex-1">
						<Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
						<Input
							value={query}
							onChange={(event) => onQueryChange(event.target.value)}
							placeholder={t("library.search")}
							aria-label={t("library.search")}
							className="h-10 w-full rounded-xl bg-muted/50 pr-9 pl-9 text-base md:text-sm"
						/>
						{query ? (
							<button
								type="button"
								aria-label={t("library.clearSearch")}
								onClick={() => onQueryChange("")}
								className="absolute top-1/2 right-2 grid size-6 -translate-y-1/2 place-items-center rounded-full text-muted-foreground hover:bg-muted"
							>
								<X className="size-3.5" />
							</button>
						) : null}
					</div>
					{onRefresh ? (
						<Button
							type="button"
							variant="outline"
							size="icon"
							aria-label={t("library.refresh")}
							disabled={loading}
							onClick={onRefresh}
							className="size-10 shrink-0 rounded-xl"
						>
							<RefreshCw className={cn("size-4", loading && "animate-spin")} />
						</Button>
					) : null}
				</div>

				<div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
					{(["all", "unread", "read"] as const).map((id) => {
						const active = filter === id;
						return (
							<button
								key={id}
								type="button"
								onClick={() => setFilter(id)}
								className={cn(
									"inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 font-medium text-xs transition-all duration-150 active:scale-[0.96]",
									active
										? "bg-foreground text-background"
										: "bg-muted/70 text-muted-foreground hover:text-foreground",
								)}
							>
								<span>{t(`library.filter.${id}`)}</span>
								<span
									className={cn(
										"tabular-nums text-[11px]",
										active ? "opacity-75" : "opacity-60",
									)}
								>
									{counts[id]}
								</span>
							</button>
						);
					})}
				</div>
			</div>

			{/* Paper list */}
			<div className="agentero-scroll min-h-0 flex-1 overflow-y-auto">
				{loading && papers.length === 0 ? (
					<ul className="divide-y" aria-busy="true">
						<li className="sr-only" role="status">
							{t("library.loading")}
						</li>
						{["one", "two", "three", "four", "five", "six"].map((key) => (
							<li
								key={key}
								aria-hidden="true"
								className="flex items-center gap-3 px-4 py-4 md:px-6"
							>
								<Skeleton className="size-11 shrink-0 rounded-xl" />
								<span className="min-w-0 flex-1 space-y-2">
									<Skeleton className="h-4 w-4/5" />
									<Skeleton className="h-3 w-1/2" />
								</span>
							</li>
						))}
					</ul>
				) : filtered.length === 0 ? (
					<div className="grid h-full min-h-48 place-items-center p-6 text-center text-muted-foreground text-sm">
						{t("library.empty")}
					</div>
				) : (
					<ul className="content-arrive divide-y">
						{filtered.map((paper) => (
							<li key={paper.path ?? paper.id} className="flex items-stretch">
								<button
									type="button"
									onClick={() => onSelect(paper)}
									className={cn(
										"flex min-w-0 flex-1 items-center gap-3 px-4 py-3.5 text-left transition-colors duration-100 active:bg-muted/70 md:px-6",
										selected?.id === paper.id && "bg-muted/60",
									)}
								>
									<div
										className={cn(
											"relative grid size-11 shrink-0 place-items-center rounded-xl border",
											paper.is_read
												? "bg-muted/40 text-muted-foreground/70"
												: "bg-primary/5 text-primary",
										)}
									>
										<BookOpen className="size-5" />
										{!paper.is_read ? (
											<span
												aria-hidden
												className="absolute -top-0.5 -right-0.5 size-2.5 rounded-full border-2 border-background bg-primary"
											/>
										) : null}
									</div>
									<span className="min-w-0 flex-1">
										<span className="line-clamp-2 block font-medium text-[15px] leading-snug tracking-[-0.01em]">
											<PaperTitle text={paper.title} />
										</span>
										<span className="mt-1 block truncate text-muted-foreground text-xs">
											{paper.authors.slice(0, 3).join(", ")}
											{paper.authors.length > 3 ? " et al." : ""}
											{paper.year ? ` · ${paper.year}` : ""}
											{paper.publication ? ` · ${paper.publication}` : ""}
										</span>
										{paper.tags && paper.tags.length > 0 ? (
											<span className="mt-1.5 flex flex-wrap gap-1">
												{paper.tags.slice(0, 3).map((tag) => {
													const name = typeof tag === "string" ? tag : tag.name;
													return (
														<span
															key={name}
															className="inline-flex max-w-28 truncate rounded-md bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground"
														>
															{name}
														</span>
													);
												})}
											</span>
										) : null}
									</span>
									<ChevronRight className="size-4 shrink-0 text-muted-foreground/60" />
								</button>
								{onToggleRead && paper.path ? (
									<button
										type="button"
										aria-label={
											paper.is_read
												? t("library.markUnread")
												: t("library.markRead")
										}
										onClick={(event) => {
											event.stopPropagation();
											onToggleRead(paper);
										}}
										className="flex w-11 shrink-0 items-center justify-center text-muted-foreground/70 transition-colors active:scale-95 hover:text-foreground"
									>
										{paper.is_read ? (
											<CheckCircle2 className="size-4 text-emerald-600 dark:text-emerald-400" />
										) : (
											<Circle className="size-4" />
										)}
									</button>
								) : null}
							</li>
						))}
					</ul>
				)}
			</div>
		</section>
	);
}
