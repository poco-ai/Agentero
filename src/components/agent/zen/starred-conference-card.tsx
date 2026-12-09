import { RefreshCw, Star } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { settingsCardClassName } from "@/components/settings/settings-layout";
import { Button } from "@/components/ui/button";
import { agentDock } from "@/lib/agent/agent-dock-registry";
import { closeAgentWindow } from "@/lib/agent/agent-window";
import { cn } from "@/lib/core/utils";
import { plazaSourceForPath } from "@/lib/plaza";
import {
	type CcfDeadlineItem,
	loadCcfDeadlines,
} from "@/lib/plaza/ccf-deadlines";
import { useCcfStarredStore } from "@/lib/plaza/ccf-starred";
import { openPlazaSource } from "@/lib/workspace/navigation";

const DAY_MS = 86_400_000;

export function StarredConferenceCard() {
	const { t } = useTranslation("sidebar");
	const starredKeys = useCcfStarredStore((state) => state.starredKeys);
	const cardVisible = useCcfStarredStore((state) => state.cardVisible);
	const showStarredConferences = useCcfStarredStore(
		(state) => state.showStarredConferences,
	);
	const [items, setItems] = useState<CcfDeadlineItem[]>([]);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState(false);
	const [refreshVersion, setRefreshVersion] = useState(0);
	const [now, setNow] = useState(Date.now);
	const hasStarred = starredKeys.length > 0;
	const shouldShow = hasStarred && cardVisible;

	// biome-ignore lint/correctness/useExhaustiveDependencies: refreshVersion intentionally triggers a retry when the refresh button is clicked.
	useEffect(() => {
		if (!shouldShow) return;
		let active = true;
		setLoading(true);
		setError(false);
		void loadCcfDeadlines()
			.then((data) => {
				if (active) setItems(data);
			})
			.catch(() => {
				if (active) setError(true);
			})
			.finally(() => {
				if (active) setLoading(false);
			});
		return () => {
			active = false;
		};
	}, [shouldShow, refreshVersion]);

	useEffect(() => {
		if (!shouldShow) return;
		const updateTime = () => setNow(Date.now());
		updateTime();
		const timer = window.setInterval(updateTime, 60_000);
		window.addEventListener("focus", updateTime);
		return () => {
			window.clearInterval(timer);
			window.removeEventListener("focus", updateTime);
		};
	}, [shouldShow]);

	// The existing loader orders deadlines chronologically, unknown times last.
	const upcomingFavorites = items.filter(
		(item) =>
			starredKeys.includes(item.key) && (item.at === null || item.at > now),
	);
	const nearestFavorites = upcomingFavorites.slice(0, 4);
	const unavailableCount = Math.max(
		0,
		starredKeys.length - upcomingFavorites.length,
	);

	const openAllStarred = () => {
		const source = plazaSourceForPath("agentero:plaza/ccf-deadlines");
		if (!source) return;
		showStarredConferences();
		const dock = agentDock();
		if (dock) {
			dock.openSurface(source.path);
			return;
		}
		closeAgentWindow();
		openPlazaSource(source);
	};

	if (!shouldShow) return null;

	return (
		<section
			aria-label={t("plaza.ccfDeadlines.starredCardTitle")}
			className={cn(
				settingsCardClassName,
				"flex w-full max-w-56 flex-col self-start p-3",
			)}
		>
			<div className="flex items-center justify-between gap-2">
				<h3 className="flex items-center gap-1.5 font-medium text-sm">
					<Star aria-hidden className="size-3.5 text-muted-foreground" />
					{t("plaza.ccfDeadlines.starredCardTitle")}
				</h3>
				<Button
					type="button"
					variant="ghost"
					size="xs"
					className="h-6 shrink-0 px-1.5 text-caption text-muted-foreground"
					aria-label={t("plaza.ccfDeadlines.viewAllStarredLabel")}
					onClick={openAllStarred}
				>
					{t("plaza.ccfDeadlines.viewAllStarred")}
				</Button>
			</div>

			{loading && (
				<p
					role="status"
					className="mt-3 flex flex-1 items-center text-caption text-muted-foreground"
				>
					{t("plaza.ccfDeadlines.starredCardLoading")}
				</p>
			)}

			{!loading && error && (
				<div className="mt-3 flex flex-1 items-center gap-2">
					<p role="alert" className="flex-1 text-caption text-muted-foreground">
						{t("plaza.ccfDeadlines.starredCardLoadFailed")}
					</p>
					<Button
						type="button"
						variant="ghost"
						size="icon-sm"
						aria-label={t("plaza.ccfDeadlines.refreshStarred")}
						title={t("plaza.ccfDeadlines.refreshStarred")}
						onClick={() => setRefreshVersion((value) => value + 1)}
					>
						<RefreshCw aria-hidden className="size-3.5" />
					</Button>
				</div>
			)}

			{!loading && !error && (
				<div className="mt-3 flex min-h-0 flex-1 flex-col gap-2">
					<ul className="grid min-h-0 flex-1 grid-cols-2 grid-rows-2 gap-2">
						{nearestFavorites.map((item) => {
							const days =
								item.at === null ? null : Math.ceil((item.at - now) / DAY_MS);
							const countdown =
								days === null
									? t("plaza.ccfDeadlines.deadlineUnknown")
									: t("plaza.ccfDeadlines.daysLeft", { days });
							return (
								<li
									key={item.key}
									title={`${item.title} ${item.year} · ${item.comment ?? ""} · ${item.deadline} ${item.timezone}`}
									className="flex min-h-0 min-w-0 flex-col justify-center rounded-lg bg-foreground/5 px-2.5 py-2"
								>
									<p className="truncate font-medium text-sm">{item.title}</p>
									<p
										className={cn(
											"mt-1 font-semibold tabular-nums",
											days === null
												? "text-caption text-muted-foreground"
												: "text-xl",
										)}
									>
										{countdown}
									</p>
								</li>
							);
						})}
					</ul>
					{unavailableCount > 0 && (
						<p className="text-caption text-muted-foreground">
							{t("plaza.ccfDeadlines.starredUnavailable", {
								count: unavailableCount,
							})}
						</p>
					)}
				</div>
			)}
		</section>
	);
}
