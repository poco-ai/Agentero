import { X } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { OpenReviewBadge } from "@/components/paper/openreview-badge";
import {
	OpenReviewDialog,
	type ReviewTarget,
} from "@/components/paper/openreview-discovery";
import { OpenReviewFilters } from "@/components/paper/openreview-filters";
import { useReviewImports } from "@/components/plaza/plaza-openreview-import";
import { Button } from "@/components/ui/button";
import { useLibraryStore, useVaultStore } from "@/hooks/use-app-stores";
import { useOpenReviewIndex } from "@/hooks/use-openreview-index";
import { matchesVault } from "@/lib/core/path";

import {
	matchesReviewFilter,
	NO_REVIEW_FILTER,
	type ReviewProblem,
	type ReviewSummary,
	reviewListing,
} from "@/lib/paper/openreview-discovery";
import type { PaperMetadata } from "@/lib/paper/types";
import { bareArxivId } from "@/lib/plaza/imported";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";

type Card = {
	arxivId: string;
	title: string;
	authors?: string[];
	publishedAt?: string | null;
	publishedDate?: string | null;
};
type Selection = {
	url: string;
	summary?: ReviewSummary;
	problem?: ReviewProblem;
};
type Preview = { id: string; target: ReviewTarget; ambiguous: boolean };

export function usePlazaFeedReviews<T extends Card>(
	papers: readonly T[],
	active: boolean,
) {
	const { t } = useTranslation("sidebar", { keyPrefix: "openReviewDiscovery" });
	const vault = useVaultStore((s) => s.vaultPath);
	const library = useLibraryStore((s) => s.papers);
	const local = vault && !isRemoteVaultHandle(vault) ? vault : null;
	const renderImport = useReviewImports(local);
	const [filter, setFilter] = useState(NO_REVIEW_FILTER);
	const [preview, setPreview] = useState<Preview | null>(null);
	const [selected, setSelected] = useState(() => new Map<string, Selection>());
	const [current, setCurrent] = useState<ReviewSummary>();
	const [scope, setScope] = useState(vault);
	if ((scope || vault) && !matchesVault(scope, vault)) {
		setScope(vault);
		setPreview(null);
		setSelected(new Map());
		setCurrent(undefined);
		setFilter(NO_REVIEW_FILTER);
	}
	// Follow the plaza importer's version-insensitive arXiv identity.
	// Never pick a target for a write when a library has several copies.
	const owners = useMemo(() => {
		const result = new Map<string, PaperMetadata | null>();
		if (!local) return result;
		const ids = new Set(papers.map((item) => bareArxivId(item.arxivId)));
		for (const paper of library) {
			const id =
				bareArxivId(paper.arxiv_id ?? "") ??
				bareArxivId(paper.path.split(/[/\\]/).pop() ?? "");
			if (id && ids.has(id)) result.set(id, result.has(id) ? null : paper);
		}
		return result;
	}, [library, local, papers]);
	const matched = useMemo(
		() => [...owners.values()].filter((p) => p !== null),
		[owners],
	);
	const index = useOpenReviewIndex(local, matched);
	const rows = useMemo(
		() =>
			new Map(
				papers.map((item) => {
					const id = item.arxivId;
					const paper = owners.get(bareArxivId(id) ?? id);
					const transient = selected.get(id);
					const year =
						Number((item.publishedAt ?? item.publishedDate)?.slice(0, 4)) ||
						null;
					const listing = (paper && index.get(paper.path)) || {
						...reviewListing(
							transient?.url ?? null,
							transient?.summary,
							null,
							year,
						),
						problem: transient?.problem,
					};
					return [id, { listing, paper, year }];
				}),
			),
		[index, owners, papers, selected],
	);

	function badge(item: T) {
		const id = item.arxivId;
		const row = rows.get(id);
		if (!row) return null;
		const { listing, paper, year } = row;
		return (
			<div className="flex min-w-0 items-center gap-1">
				<OpenReviewBadge
					listing={listing}
					onClick={() => {
						setCurrent(undefined);
						setPreview({
							id,
							ambiguous: paper === null,
							target: {
								hints: paper ?? {
									title: item.title,
									authors: item.authors ?? [],
									year,
								},
								paper: paper ?? undefined,
								url: listing.url,
								candidates: listing.candidates,
							},
						});
					}}
				/>
				{!paper && selected.has(id) && (
					<Button
						type="button"
						size="icon-xs"
						variant="ghost"
						aria-label={t("removeOnCard")}
						title={t("removeOnCard")}
						onClick={() => {
							setSelected((prev) => {
								const next = new Map(prev);
								next.delete(id);
								return next;
							});
						}}
					>
						<X aria-hidden />
					</Button>
				)}
			</div>
		);
	}
	const visible = useMemo(
		() =>
			papers.filter((item) => {
				const row = rows.get(item.arxivId);
				return !!row && matchesReviewFilter(row.listing, filter);
			}),
		[papers, rows, filter],
	);
	return {
		visible,
		badge,
		reset: () => setFilter(NO_REVIEW_FILTER),
		filters: (
			<OpenReviewFilters
				compact
				rows={[...rows.values()].map((row) => row.listing)}
				filter={filter}
				onChange={setFilter}
			/>
		),
		dialog: preview && active && (
			<OpenReviewDialog
				target={preview.target}
				vaultPath={local}
				onClose={() => setPreview(null)}
				onSummary={(url, summary, _, problem) => {
					setCurrent(summary);
					if (preview.target.url === url && !preview.target.paper)
						setSelected((prev) =>
							new Map(prev).set(preview.id, { url, summary, problem }),
						);
				}}
				renderImport={(item) => (
					<>
						{preview.ambiguous ? (
							<span className="text-xs text-muted-foreground">
								{t("ambiguous")}
							</span>
						) : (
							<>
								{!preview.target.url && (
									<Button
										size="xs"
										type="button"
										disabled={current?.url !== item.url}
										title={t("cardHint")}
										onClick={() => {
											setSelected((prev) =>
												new Map(prev).set(preview.id, {
													url: item.url,
													summary: current,
												}),
											);
											setPreview(null);
										}}
									>
										{t("showOnCard")}
									</Button>
								)}
								{renderImport(item)}
							</>
						)}
					</>
				)}
			/>
		),
	};
}
