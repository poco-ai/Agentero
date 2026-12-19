import { BookOpen, ExternalLink, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { PaperTitle } from "@/components/paper/paper-title";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { bridgeRpc } from "@/lib/bridge/client";
import type { RecommendItem, RecommendResult } from "@/lib/core/bindings";
import { cn } from "@/lib/core/utils";

export function MobileFeedPage({
	items,
	loading,
	error,
	onRefresh,
}: {
	items: RecommendItem[];
	loading: boolean;
	error: string | null;
	onRefresh: () => void;
}) {
	const { t } = useTranslation("mobile");
	return (
		<section className="flex h-full min-h-0 select-none flex-col">
			<div className="shrink-0 border-b px-4 py-2 md:px-6">
				<div className="flex items-center justify-between gap-3">
					<h2 className="font-semibold text-base">{t("feed.title")}</h2>
					<Button
						type="button"
						variant="outline"
						size="sm"
						className="h-9 shrink-0"
						onClick={onRefresh}
						disabled={loading}
					>
						<RefreshCw
							className={cn("size-4 shrink-0", loading && "animate-spin")}
						/>
						{t("feed.refresh")}
					</Button>
				</div>
			</div>
			<div className="agentero-scroll flex-1">
				{loading && items.length === 0 ? (
					<ul className="divide-y" aria-busy="true">
						<li className="sr-only" role="status">
							{t("feed.loading")}
						</li>
						{["one", "two", "three"].map((key) => (
							<li
								key={key}
								className="flex items-center gap-3 px-4 py-4.5 md:px-6"
							>
								<Skeleton className="size-11 shrink-0 rounded-lg" />
								<span className="min-w-0 flex-1 space-y-2">
									<Skeleton className="h-4 w-3/4" />
									<Skeleton className="h-3 w-1/2" />
								</span>
							</li>
						))}
					</ul>
				) : error ? (
					<div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center text-sm">
						<p className="text-destructive">{error}</p>
						<Button type="button" onClick={onRefresh}>
							{t("feed.retry")}
						</Button>
					</div>
				) : items.length === 0 ? (
					<div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center text-muted-foreground text-sm">
						<p>{t("feed.empty")}</p>
					</div>
				) : (
					<ul className="divide-y">
						{items.map((item) => (
							<li key={item.arxivId}>
								<a
									href={item.url}
									target="_blank"
									rel="noopener noreferrer"
									className={cn(
										"flex w-full items-start gap-3 px-4 py-4 text-left transition-colors hover:bg-muted/40 md:px-6",
									)}
								>
									<div className="mt-0.5 grid size-11 shrink-0 place-items-center rounded-lg border bg-muted text-muted-foreground">
										<BookOpen className="size-5" />
									</div>
									<span className="min-w-0 flex-1">
										<span className="line-clamp-2 block font-medium text-base leading-6">
											<PaperTitle text={item.title} />
										</span>
										{item.abstract && (
											<span className="mt-1 line-clamp-2 block text-muted-foreground text-sm leading-5">
												{item.abstract}
											</span>
										)}
										<span className="mt-1.5 flex flex-wrap items-center gap-2 text-muted-foreground text-xs">
											<span>arXiv:{item.arxivId}</span>
											{item.publishedAt && <span>{item.publishedAt}</span>}
										</span>
									</span>
									<ExternalLink className="mt-1 size-4 shrink-0 text-muted-foreground" />
								</a>
							</li>
						))}
					</ul>
				)}
			</div>
		</section>
	);
}

export function useMobileFeed({
	paired,
	connected,
	visible,
}: {
	paired: boolean;
	connected: boolean;
	visible: boolean;
}) {
	const { t } = useTranslation("mobile");
	const [items, setItems] = useState<RecommendItem[]>([]);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const requestId = useRef(0);
	const loadedRef = useRef(false);

	const load = useCallback(
		async (force: boolean) => {
			if (!paired || !connected) return;
			const id = ++requestId.current;
			setLoading(true);
			setError(null);
			try {
				const result = await bridgeRpc<RecommendResult>("recommend_arxiv", {
					topN: 20,
					force,
				});
				if (id !== requestId.current) return;
				setItems(result.items);
				loadedRef.current = true;
			} catch {
				if (id !== requestId.current) return;
				setError(t("feed.loadFailed"));
			} finally {
				if (id === requestId.current) {
					setLoading(false);
				}
			}
		},
		[paired, connected, t],
	);

	const refresh = useCallback(() => {
		void load(true);
	}, [load]);

	useEffect(() => {
		if (!paired || !connected || !visible || loadedRef.current) return;
		void load(false);
	}, [paired, connected, visible, load]);

	return { items, loading, error, refresh };
}
