import { Loader2 } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { OpenReviewIcon } from "@/components/icons/paper-service-icons";
import { OpenReviewBadge } from "@/components/paper/openreview-badge";
import {
	OpenReviewDialog,
	type ReviewTarget,
} from "@/components/paper/openreview-discovery";
import { OpenReviewFilters } from "@/components/paper/openreview-filters";
import {
	MoreReviewResults,
	ReviewSearchBar,
	useReviewSearch,
} from "@/components/paper/openreview-picker";
import { PaperTitle } from "@/components/paper/paper-title";
import { useReviewImports } from "@/components/plaza/plaza-openreview-import";
import { Button } from "@/components/ui/button";
import { useLibraryStore, useVaultStore } from "@/hooks/use-app-stores";
import {
	REVIEW_PAGE_SIZE,
	useOpenReviewResults,
} from "@/hooks/use-openreview-results";
import { cn } from "@/lib/core/utils";
import {
	matchesReviewFilter,
	NO_REVIEW_FILTER,
	paperForum,
	type ReviewCandidate,
	reviewListing,
} from "@/lib/paper/openreview-discovery";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";

export function PlazaOpenReviewView({
	className,
	active = true,
}: {
	className?: string;
	active?: boolean;
}) {
	const { t } = useTranslation("sidebar", { keyPrefix: "openReviewDiscovery" });
	const vault = useVaultStore((s) => s.vaultPath);
	const search = useReviewSearch();
	return (
		<div className={cn("flex h-full min-h-0 flex-col", className)}>
			<div className="shrink-0 border-b bg-(--surface-header) px-4 py-3">
				<ReviewSearchBar search={search} />
			</div>
			{search.items?.length ? (
				<Results
					key={vault ?? ""}
					vault={vault}
					search={search}
					active={active}
				/>
			) : (
				<div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
					<OpenReviewIcon className="size-9" />
					<h2 className="font-semibold">OpenReview</h2>
					<p className="max-w-md text-sm text-muted-foreground">
						{t("publicSearch")}
					</p>
					<p className="max-w-md text-xs text-muted-foreground">
						{t("plazaNote")}
					</p>
					<MoreReviewResults search={search} />
				</div>
			)}
		</div>
	);
}

function Results({
	search,
	vault,
	active,
}: {
	search: ReturnType<typeof useReviewSearch>;
	vault: string | null;
	active: boolean;
}) {
	const { t } = useTranslation("sidebar", { keyPrefix: "openReviewDiscovery" });
	const [limit, setLimit] = useState(REVIEW_PAGE_SIZE);
	const [filter, setFilter] = useState(NO_REVIEW_FILTER);
	const [target, setTarget] = useState<ReviewTarget | null>(null);
	const library = useLibraryStore((s) => s.papers);
	const items = useMemo(
		() => search.items?.slice(0, limit) ?? [],
		[search.items, limit],
	);
	const urls = useMemo(() => items.map((item) => item.url), [items]);
	const owners = useMemo(() => {
		const map = new Map<string, (typeof library)[number]>();
		const visible = new Set(urls);
		if (vault && !isRemoteVaultHandle(vault)) {
			for (const paper of library) {
				const url = paperForum(paper);
				if (url && visible.has(url)) map.set(url, paper);
			}
		}
		return map;
	}, [library, urls, vault]);
	const renderImport = useReviewImports(vault);
	const checks = useOpenReviewResults(urls, owners, active && !target);
	const rows = items.map((item) => {
		const summary = checks.summaries.get(item.url);
		return {
			item:
				item.title === item.url && summary?.title
					? { ...item, title: summary.title, venue: summary.venue }
					: item,
			listing: {
				...reviewListing(item.url, summary ?? undefined, item.venue),
				problem:
					summary === null
						? ("notPublic" as const)
						: checks.error?.url === item.url
							? checks.error.reason
							: undefined,
			},
		};
	});
	const shown = rows.filter((row) => matchesReviewFilter(row.listing, filter));
	const remaining = (search.items?.length ?? 0) - items.length;
	const blocked = items.find((item) => item.url === checks.error?.url);
	function preview(item: ReviewCandidate) {
		setTarget({
			url: item.url,
			hints: { ...item, publication: item.venue },
			paper: owners.get(item.url),
			preview: checks.preview(item.url),
		});
	}
	return (
		<>
			<div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-2 text-xs text-muted-foreground">
				<OpenReviewFilters
					onlyLinked
					rows={rows.map((row) => row.listing)}
					filter={filter}
					onChange={setFilter}
				/>
				<span className="ml-auto tabular-nums" role="status">
					{t("checkedCount", {
						checked: checks.summaries.size,
						total: items.length,
					})}
				</span>
				{checks.pending && (
					<Button
						size="xs"
						type="button"
						variant="ghost"
						onClick={checks.pause}
					>
						{t("pause")}
					</Button>
				)}
				{checks.paused && (
					<Button
						size="xs"
						type="button"
						variant="outline"
						onClick={checks.resume}
					>
						{t("resume")}
					</Button>
				)}
			</div>
			{blocked && checks.error && (
				<div
					className="flex flex-wrap items-center gap-2 border-b bg-muted/40 px-4 py-2 text-xs"
					role="status"
				>
					{t(
						checks.error.reason === "rateLimited"
							? "batchRateLimited"
							: checks.error.reason === "notPublic"
								? "noPublic"
								: checks.error.reason === "failed"
									? "checkFailed"
									: "batchAccess",
					)}
					<Button
						type="button"
						variant="outline"
						size="xs"
						onClick={() => preview(blocked)}
					>
						{t("preview")}
					</Button>
				</div>
			)}
			<div className="agentero-scroll min-h-0 flex-1 overflow-y-auto px-4 py-3">
				<div className="mx-auto grid max-w-5xl gap-3">
					{shown.map(({ item, listing }) => (
						<article
							key={item.url}
							className="flex min-w-0 flex-col gap-2 rounded-(--radius-card) border bg-card p-4"
						>
							<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
								<span className="min-w-0 flex-1 truncate font-medium">
									{item.venue || "OpenReview"}
								</span>
								{checks.pending === item.url && (
									<Loader2 className="size-3.5 animate-spin" aria-hidden />
								)}
								<OpenReviewBadge
									listing={listing}
									onClick={() => preview(item)}
								/>
							</div>
							<h2>
								<button
									type="button"
									className="text-left text-sm font-semibold break-words hover:underline"
									onClick={() => preview(item)}
								>
									<PaperTitle text={item.title} title="" />
								</button>
							</h2>
							<p
								className="line-clamp-2 text-xs leading-relaxed text-muted-foreground"
								title={item.authors.join(", ")}
							>
								{item.authors.join(", ") || t("noAuthors")}
							</p>
							<div className="flex flex-wrap items-center gap-2">
								<Button
									size="xs"
									variant="secondary"
									type="button"
									onClick={() => preview(item)}
								>
									{t("preview")}
								</Button>
								{listing.summary && renderImport(item, owners.has(item.url))}
							</div>
						</article>
					))}
					{!shown.length && (
						<div className="flex flex-col items-center gap-2 p-6 text-sm text-muted-foreground">
							{t("noMatches")}
							<Button
								type="button"
								variant="outline"
								size="sm"
								onClick={() => setFilter(NO_REVIEW_FILTER)}
							>
								{t("clearResults")}
							</Button>
						</div>
					)}
					{remaining > 0 ? (
						<Button
							type="button"
							size="sm"
							variant="outline"
							disabled={!!checks.pending}
							onClick={() => setLimit((n) => n + REVIEW_PAGE_SIZE)}
						>
							{t("checkNext", { count: Math.min(remaining, REVIEW_PAGE_SIZE) })}
						</Button>
					) : (
						<MoreReviewResults search={search} />
					)}
				</div>
			</div>
			{target && active && (
				<OpenReviewDialog
					target={target}
					vaultPath={vault}
					onClose={() => setTarget(null)}
					onSummary={checks.remember}
					renderImport={renderImport}
				/>
			)}
		</>
	);
}
