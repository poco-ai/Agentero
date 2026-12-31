import {
	createContext,
	useCallback,
	useContext,
	useMemo,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { OpenReviewBadge } from "@/components/paper/openreview-badge";
import { OpenReviewDialog } from "@/components/paper/openreview-discovery";
import { OpenReviewFilters } from "@/components/paper/openreview-filters";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useOpenReviewIndex } from "@/hooks/use-openreview-index";
import { matchesVault } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";
import { setEditMetaDraft } from "@/lib/paper/library-store";
import {
	canCheckOpenReview,
	checkPaperReviews,
} from "@/lib/paper/openreview-backfill";
import {
	filteringReviews,
	matchesReviewFilter,
	NO_REVIEW_FILTER,
	type ReviewFilter,
	type ReviewListing,
} from "@/lib/paper/openreview-discovery";
import {
	reviewOnImportSince,
	setReviewOnImport,
} from "@/lib/paper/openreview-preferences";
import type { PaperMetadata } from "@/lib/paper/types";
import { notifyError } from "@/lib/platform/notify";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";

type Context = {
	listings: ReadonlyMap<string, ReviewListing>;
	open: (paper: PaperMetadata) => void;
};
export const LibraryReviews = createContext<Context | null>(null);

export function LibraryReviewBadge({
	paper,
	card = false,
}: {
	paper: PaperMetadata;
	card?: boolean;
}) {
	const reviews = useContext(LibraryReviews);
	const listing = reviews?.listings.get(paper.path);
	if (!reviews || !listing) return null;
	const find = !listing.url && !listing.candidates?.length;
	if (card && find) return null;
	return (
		<OpenReviewBadge
			compact
			listing={listing}
			onClick={() => reviews.open(paper)}
			className={cn(
				card ? "mt-1" : "max-w-[48%]",
				find &&
					"right-0 [@media(hover:hover)]:pointer-events-none [@media(hover:hover)]:absolute [@media(hover:hover)]:opacity-0 group-hover/row:pointer-events-auto group-hover/row:static group-hover/row:opacity-100 focus-visible:pointer-events-auto focus-visible:static focus-visible:opacity-100",
			)}
		/>
	);
}

function LibraryReviewActions({
	vaultPath,
	targets,
	selection,
}: {
	vaultPath: string;
	targets: () => PaperMetadata[];
	selection: boolean;
}) {
	const { t } = useTranslation("sidebar", { keyPrefix: "openReviewDiscovery" });
	const [automatic, setAutomatic] = useState(
		() => !!reviewOnImportSince(vaultPath),
	);
	const [queued, setQueued] = useState(false);
	const papers = targets().filter(canCheckOpenReview);
	return (
		<div className="space-y-2 border-t pt-2">
			<Button
				type="button"
				className="w-full"
				size="sm"
				variant="outline"
				disabled={queued || !papers.length}
				onClick={() => {
					setQueued(true);
					void checkPaperReviews(vaultPath, papers).then((ok) => {
						if (!ok) setQueued(false);
					});
				}}
			>
				{t(selection ? "checkSelection" : "checkScope", {
					count: papers.length,
				})}
			</Button>
			<p className="text-xs text-muted-foreground">{t("batchHint")}</p>
			<div className="flex items-center justify-between gap-2 text-xs font-medium">
				{t("auto")}
				<Switch
					aria-label={t("auto")}
					checked={automatic}
					onCheckedChange={(enabled) => {
						try {
							setReviewOnImport(vaultPath, enabled);
							setAutomatic(enabled);
						} catch {
							notifyError(t("saveFailed"));
						}
					}}
				/>
			</div>
			<p className="text-xs text-muted-foreground">{t("autoHint")}</p>
		</div>
	);
}

export function useLibraryReviews(
	vaultPath: string | null,
	papers: PaperMetadata[],
) {
	const local = vaultPath && !isRemoteVaultHandle(vaultPath) ? vaultPath : null;
	const listings = useOpenReviewIndex(local, papers);
	const [state, setState] = useState<{
		vault: string | null;
		filter: ReviewFilter;
	}>({ vault: local, filter: NO_REVIEW_FILTER });
	const filter = matchesVault(local, state.vault)
		? state.filter
		: NO_REVIEW_FILTER;
	const [target, setTarget] = useState<{
		vault: string;
		paper: PaperMetadata;
	} | null>(null);
	const open = useCallback(
		(paper: PaperMetadata) => {
			if (!local) return;
			if (!listings.get(paper.path)?.url && paper.openreview_url?.trim()) {
				setEditMetaDraft(paper);
				return;
			}
			setTarget({ vault: local, paper });
		},
		[local, listings],
	);
	const context = useMemo(
		() => (local ? { listings, open } : null),
		[local, listings, open],
	);
	const active = !!local && filteringReviews(filter);
	const matches = useCallback(
		(paper: PaperMetadata) => {
			const row = listings.get(paper.path);
			return !!row && matchesReviewFilter(row, filter);
		},
		[filter, listings],
	);
	const all = useMemo(() => [...listings.values()], [listings]);
	const listing = target && listings.get(target.paper.path);
	return {
		context,
		active,
		matches,
		open,
		toolbar: (targets: () => PaperMetadata[], selection: boolean) =>
			local && (
				<OpenReviewFilters
					key={local}
					compact
					rows={all}
					filter={filter}
					onChange={(filter) => setState({ vault: local, filter })}
				>
					<LibraryReviewActions
						vaultPath={local}
						targets={targets}
						selection={selection}
					/>
				</OpenReviewFilters>
			),
		dialog: target && matchesVault(local, target.vault) && listing && (
			<OpenReviewDialog
				target={{
					paper: target.paper,
					hints: target.paper,
					url: listing.url,
					candidates: listing.candidates,
				}}
				vaultPath={local}
				onClose={() => setTarget(null)}
			/>
		),
	};
}
