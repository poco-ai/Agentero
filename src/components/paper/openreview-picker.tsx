import { ChevronDown, Link2, Loader2, Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { PaperTitle } from "@/components/paper/paper-title";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { openReviewSourceHref } from "@/lib/paper/external-links";
import {
	type ReviewCandidate,
	type ReviewHints,
	rankCandidates,
} from "@/lib/paper/openreview-discovery";
import {
	type ReviewQuery,
	reviewFailure,
	searchOpenReview,
} from "@/lib/paper/openreview-lookup";

import { notifyError } from "@/lib/platform/notify";

export function useReviewSearch(
	hints?: ReviewHints,
	initial?: ReviewCandidate[],
) {
	const { t } = useTranslation("sidebar", { keyPrefix: "openReviewDiscovery" });
	const [query, setQuery] = useState<ReviewQuery>({
		term: hints?.title ?? "",
		byAuthor: false,
		group: "",
	});
	const [items, setItems] = useState(initial);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<
		"invalid" | "batchRateLimited" | "batchAccess" | "searchFailed" | null
	>(null);
	const [next, setNext] = useState<number | null>(null);
	const generation = useRef(0);
	useEffect(
		() => () => {
			generation.current++;
		},
		[],
	);
	const url = openReviewSourceHref(query.term);
	function change(patch: Partial<ReviewQuery>) {
		const { byAuthor } = patch;
		setQuery({
			...query,
			...patch,
			...(byAuthor !== undefined && hints
				? { term: byAuthor ? (hints.authors[0] ?? "") : hints.title }
				: {}),
		});
		setError(null);
		setNext(null);
	}
	async function run(offset = 0) {
		const term = query.term.trim();
		if (!term || busy) return;
		setError(null);
		if (!offset) {
			setItems(undefined);
			setNext(null);
		}
		if (url) {
			setItems([{ url, title: url, authors: [], venue: null }]);
			return;
		}
		if (/^(?:https?:\/\/|(?:www\.)?openreview\.net\/)/i.test(term)) {
			setError("invalid");
			return;
		}
		const id = ++generation.current;
		setBusy(true);
		try {
			const page = await searchOpenReview(query, offset);
			if (id !== generation.current) return;
			const combined = offset
				? [...(items ?? []), ...page.candidates]
				: page.candidates;
			const unique = [
				...new Map(combined.map((item) => [item.url, item])).values(),
			];
			setItems(hints ? rankCandidates(hints, unique) : unique);
			setNext(page.nextOffset);
		} catch (e) {
			if (id !== generation.current) return;
			const reason = reviewFailure(e);
			const message =
				reason === "rateLimited"
					? "batchRateLimited"
					: reason === "accessRequired" || reason === "verification"
						? "batchAccess"
						: "searchFailed";
			setError(message);
			notifyError(t(message));
		} finally {
			if (id === generation.current) setBusy(false);
		}
	}
	return { items, query, busy, error, next, change, run, url };
}

type SearchState = ReturnType<typeof useReviewSearch>;

export function ReviewSearchBar({
	search,
	onPaste,
}: {
	search: SearchState;
	onPaste?: (item: ReviewCandidate) => void;
}) {
	const { t } = useTranslation("sidebar", { keyPrefix: "openReviewDiscovery" });
	const { query, change, run, busy, url, error } = search;
	return (
		<div className="space-y-2">
			<form
				className="flex flex-wrap items-center gap-1.5"
				onSubmit={(event) => {
					event.preventDefault();
					event.stopPropagation();
					if (url && onPaste)
						onPaste({ url, title: url, authors: [], venue: null });
					else void run();
				}}
			>
				<Select
					value={query.byAuthor ? "author" : "title"}
					disabled={busy}
					onValueChange={(value) => change({ byAuthor: value === "author" })}
				>
					<SelectTrigger
						size="sm"
						aria-label={t("searchBy")}
						className="max-w-full text-xs"
					>
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="title">{t("titleSearch")}</SelectItem>
						<SelectItem value="author">{t("authorSearch")}</SelectItem>
					</SelectContent>
				</Select>
				<Input
					className="h-7 min-w-32 flex-[3_1_11rem] text-xs"
					type="search"
					disabled={busy}
					value={query.term}
					maxLength={512}
					aria-label={t(query.byAuthor ? "queryAuthor" : "queryTitle")}
					placeholder={t(query.byAuthor ? "queryAuthor" : "queryTitle")}
					onChange={(event) => change({ term: event.target.value })}
				/>
				{!url && (
					<Input
						className="h-7 min-w-24 flex-[1_1_7rem] text-xs"
						disabled={busy}
						maxLength={128}
						value={query.group}
						aria-label={t("venue")}
						placeholder={t("queryGroup")}
						onChange={(event) => change({ group: event.target.value })}
					/>
				)}
				<Button type="submit" size="sm" disabled={!query.term.trim() || busy}>
					{busy ? (
						<Loader2 className="animate-spin" aria-hidden />
					) : url ? (
						<Link2 aria-hidden />
					) : (
						<Search aria-hidden />
					)}
					{t(busy ? "searchBusy" : url ? "paste" : "search")}
				</Button>
			</form>
			{error && (
				<p className="text-xs text-destructive" role="alert">
					{t(error)}
				</p>
			)}
			{!busy && !error && search.items?.length === 0 && (
				<p className="text-xs text-muted-foreground" role="status">
					{t("searchEmpty")}
				</p>
			)}
		</div>
	);
}

export function MoreReviewResults({ search }: { search: SearchState }) {
	const { t } = useTranslation("sidebar", { keyPrefix: "openReviewDiscovery" });
	const { next, busy, run } = search;
	if (next === null) return null;
	return (
		<Button
			type="button"
			variant="ghost"
			size="sm"
			disabled={busy}
			className="w-full"
			onClick={() => void run(next)}
		>
			<ChevronDown aria-hidden />
			{t("loadMore")}
		</Button>
	);
}

export function OpenReviewPicker({
	hints,
	initial,
	onSelect,
	draft = false,
}: {
	hints: ReviewHints;
	initial?: ReviewCandidate[];
	onSelect: (candidate: ReviewCandidate) => void;
	draft?: boolean;
}) {
	const { t } = useTranslation("sidebar", { keyPrefix: "openReviewDiscovery" });
	const search = useReviewSearch(hints, initial);
	return (
		<div className="flex min-h-0 flex-col gap-2">
			<ReviewSearchBar search={search} onPaste={onSelect} />
			<p className="text-xs text-muted-foreground">
				{t(draft ? "draftHint" : "searchHint")}
			</p>
			<div className="agentero-scroll min-h-0 divide-y overflow-y-auto overscroll-contain">
				{search.items?.map((item) => (
					<button
						type="button"
						className="group flex w-full flex-col gap-1 rounded-md px-2 py-2.5 text-left hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
						onClick={() => onSelect(item)}
						key={item.url}
					>
						<span
							className="line-clamp-2 text-sm font-medium"
							title={item.title}
						>
							<PaperTitle text={item.title} title="" />
						</span>
						<span
							className="line-clamp-2 text-xs text-muted-foreground"
							title={item.authors.join(", ")}
						>
							{item.authors.join(", ") || t("noAuthors")}
						</span>
						<span className="flex w-full items-center gap-2 text-xs">
							<span className="truncate text-muted-foreground">
								{item.venue || "OpenReview"} · {item.url.split("id=")[1]}
							</span>
							<span className="ml-auto shrink-0 text-primary group-hover:underline">
								{t(draft ? "selectSubmission" : "preview")}
							</span>
						</span>
					</button>
				))}
				<MoreReviewResults search={search} />
			</div>
		</div>
	);
}
