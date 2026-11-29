import {
	BookOpen,
	Compass,
	RefreshCw,
	SlidersHorizontal,
	Sparkles,
} from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { MobileBottomSheet } from "@/components/mobile/mobile-bottom-sheet";
import type {
	MobileRecommendationItem,
	RecommendServiceConfig,
} from "@/components/mobile/recommend/types";
import { PaperTitle } from "@/components/paper/paper-title";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/core/utils";

export function MobileRecommendPage({
	items,
	loading,
	error,
	connected,
	config,
	onUpdateConfig,
	onRefresh,
	onOpenPdf,
	onAskAgent,
}: {
	items: MobileRecommendationItem[];
	loading: boolean;
	error: string | null;
	connected: boolean;
	config: RecommendServiceConfig;
	onUpdateConfig: (next: RecommendServiceConfig) => void;
	onRefresh: () => void;
	onOpenPdf: (item: MobileRecommendationItem) => void;
	onAskAgent: (item: MobileRecommendationItem) => void;
}) {
	const { t } = useTranslation("mobile");
	const [selectedCategory, setSelectedCategory] = useState<string>("all");
	const [expandedId, setExpandedId] = useState<string | null>(null);
	const [settingsOpen, setSettingsOpen] = useState(false);
	const [draftEndpoint, setDraftEndpoint] = useState(config.endpointUrl);

	const categories = useMemo(() => {
		const set = new Set<string>();
		for (const item of items) {
			for (const cat of item.categories.slice(0, 2)) {
				set.add(cat);
			}
		}
		return ["all", ...set];
	}, [items]);

	const filtered = useMemo(() => {
		if (selectedCategory === "all") return items;
		return items.filter((item) => item.categories.includes(selectedCategory));
	}, [items, selectedCategory]);

	return (
		<section className="flex h-full min-h-0 select-none flex-col">
			{/* Action & category bar */}
			<div className="shrink-0 space-y-2.5 border-b bg-background/60 px-4 py-3 md:px-6">
				<div className="flex items-center justify-between gap-2">
					<div className="flex min-w-0 items-center gap-2">
						<span className="inline-flex items-center gap-1.5 rounded-full bg-primary/10 px-2.5 py-1 font-medium text-primary text-xs">
							<Compass className="size-3.5" />
							{config.endpointUrl.trim()
								? t("discover.customServiceActive")
								: t("discover.serviceSlotBadge")}
						</span>
					</div>
					<div className="flex shrink-0 items-center gap-1.5">
						<Button
							type="button"
							variant="outline"
							size="icon-sm"
							className="size-9 rounded-xl"
							aria-label={t("discover.configure")}
							onClick={() => {
								setDraftEndpoint(config.endpointUrl);
								setSettingsOpen(true);
							}}
						>
							<SlidersHorizontal className="size-4" />
						</Button>
						<Button
							type="button"
							variant="outline"
							size="icon-sm"
							className="size-9 rounded-xl"
							aria-label={t("library.refresh")}
							disabled={loading || (!connected && !config.endpointUrl.trim())}
							onClick={onRefresh}
						>
							<RefreshCw className={cn("size-4", loading && "animate-spin")} />
						</Button>
					</div>
				</div>

				{categories.length > 1 ? (
					<div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
						{categories.map((cat) => {
							const active = selectedCategory === cat;
							return (
								<button
									key={cat}
									type="button"
									onClick={() => setSelectedCategory(cat)}
									className={cn(
										"h-7 shrink-0 rounded-full px-3 font-medium text-xs transition-colors active:scale-95",
										active
											? "bg-foreground text-background"
											: "bg-muted/70 text-muted-foreground hover:text-foreground",
									)}
								>
									{cat === "all" ? t("library.filter.all") : cat}
								</button>
							);
						})}
					</div>
				) : null}
			</div>

			{/* Feed or reserved state */}
			<div className="agentero-scroll min-h-0 flex-1 overflow-y-auto px-4 py-4 md:px-6">
				{loading && items.length === 0 ? (
					<div className="space-y-3" aria-busy="true">
						{["a", "b", "c"].map((k) => (
							<div key={k} className="space-y-2.5 rounded-2xl border p-4">
								<Skeleton className="h-4 w-5/6" />
								<Skeleton className="h-3 w-1/2" />
								<Skeleton className="h-12 w-full" />
							</div>
						))}
					</div>
				) : filtered.length === 0 ? (
					<div className="mx-auto flex max-w-md flex-col items-center justify-center rounded-2xl border border-dashed bg-muted/20 px-6 py-10 text-center">
						<div className="grid size-12 place-items-center rounded-2xl bg-primary/10 text-primary">
							<Compass className="size-6" />
						</div>
						<h2 className="mt-4 font-semibold text-base tracking-[-0.01em]">
							{t("discover.reservedTitle")}
						</h2>
						<p className="mt-1.5 text-muted-foreground text-sm leading-relaxed">
							{t("discover.reservedDescription")}
						</p>
						{error ? (
							<p className="mt-3 text-destructive text-xs">{error}</p>
						) : null}
						<div className="mt-5 flex w-full flex-col gap-2 sm:flex-row">
							<Button
								type="button"
								className="h-10 flex-1 rounded-xl"
								disabled={loading || !connected}
								onClick={onRefresh}
							>
								<RefreshCw
									className={cn("size-4", loading && "animate-spin")}
								/>
								{t("discover.fetchDesktop")}
							</Button>
							<Button
								type="button"
								variant="outline"
								className="h-10 flex-1 rounded-xl"
								onClick={() => {
									setDraftEndpoint(config.endpointUrl);
									setSettingsOpen(true);
								}}
							>
								<SlidersHorizontal className="size-4" />
								{t("discover.configure")}
							</Button>
						</div>
					</div>
				) : (
					<ul className="space-y-3 pb-4">
						{filtered.map((item) => {
							const expanded = expandedId === item.id;
							return (
								<li
									key={item.id}
									className="rounded-2xl border bg-card p-4 shadow-xs transition-colors"
								>
									<button
										type="button"
										className="w-full text-left"
										onClick={() =>
											setExpandedId((cur) => (cur === item.id ? null : item.id))
										}
									>
										<div className="flex items-start justify-between gap-2">
											<h3 className="font-semibold text-[15px] leading-snug tracking-[-0.01em]">
												<PaperTitle text={item.title} />
											</h3>
											{typeof item.score === "number" ? (
												<span className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 font-medium text-[11px] text-primary tabular-nums">
													{Math.round(item.score * 100)}%
												</span>
											) : null}
										</div>
										<p className="mt-1 truncate text-muted-foreground text-xs">
											{item.authors.slice(0, 3).join(", ")}
											{item.authors.length > 3 ? " et al." : ""}
											{item.publishedAt
												? ` · ${item.publishedAt.slice(0, 10)}`
												: ""}
										</p>
										{item.summary ? (
											<p
												className={cn(
													"mt-2 text-muted-foreground text-sm leading-relaxed",
													!expanded && "line-clamp-3",
												)}
											>
												{item.summary}
											</p>
										) : null}
									</button>

									<div className="mt-3 flex items-center justify-between gap-2 border-t pt-3">
										<div className="flex flex-wrap gap-1">
											{item.categories.slice(0, 2).map((cat) => (
												<span
													key={cat}
													className="rounded-md bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground"
												>
													{cat}
												</span>
											))}
										</div>
										<div className="flex shrink-0 items-center gap-1.5">
											{item.pdfUrl ? (
												<Button
													type="button"
													size="sm"
													variant="outline"
													className="h-8 gap-1.5 rounded-xl px-3 text-xs"
													onClick={() => onOpenPdf(item)}
												>
													<BookOpen className="size-3.5" />
													{t("discover.readPdf")}
												</Button>
											) : null}
											<Button
												type="button"
												size="sm"
												variant="secondary"
												className="h-8 gap-1.5 rounded-xl px-3 text-xs"
												disabled={!connected}
												onClick={() => onAskAgent(item)}
											>
												<Sparkles className="size-3.5 text-primary" />
												{t("discover.askAgent")}
											</Button>
										</div>
									</div>
								</li>
							);
						})}
					</ul>
				)}
			</div>

			{/* Reserved Recommendation Service Endpoint Settings Sheet */}
			<MobileBottomSheet
				open={settingsOpen}
				onClose={() => setSettingsOpen(false)}
				title={t("discover.configure")}
				subtitle={t("discover.configureSubtitle")}
				closeLabel={t("settings.closeMenu")}
				heightClassName="max-h-[55dvh]"
				footer={
					<Button
						type="button"
						className="h-11 w-full rounded-xl"
						onClick={() => {
							onUpdateConfig({
								...config,
								endpointUrl: draftEndpoint.trim(),
							});
							setSettingsOpen(false);
						}}
					>
						{t("discover.saveService")}
					</Button>
				}
			>
				<div className="space-y-3 px-4 py-4">
					<div className="space-y-1.5">
						<label
							htmlFor="mobile-recommend-endpoint"
							className="block font-medium text-xs text-muted-foreground"
						>
							{t("discover.endpointLabel")}
						</label>
						<Input
							id="mobile-recommend-endpoint"
							value={draftEndpoint}
							onChange={(event) => setDraftEndpoint(event.target.value)}
							placeholder="https://recommend.example.com/v1/feed"
							className="h-10 rounded-xl font-mono text-base md:text-xs"
							autoCapitalize="off"
							autoCorrect="off"
							spellCheck={false}
						/>
					</div>
					<p className="text-muted-foreground text-xs leading-relaxed">
						{t("discover.endpointHint")}
					</p>
				</div>
			</MobileBottomSheet>
		</section>
	);
}
