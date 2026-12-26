import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	ActivityHeatmap,
	ActivityWeekBars,
	ActivityWorkflows,
	durationText,
	MetricSwitch,
} from "@/components/settings/activity/activity-charts";
import {
	PageTitle,
	SettingsSectionLabel,
	settingsCardClassName,
} from "@/components/settings/settings-layout";
import { events, type UiRequestPayload } from "@/generated/bindings";
import { useUsageBoard } from "@/hooks/use-usage-board";
import {
	type ActivityMetric,
	boardQueryRange,
	formatTokenCount,
	paperLabel,
	sumDays,
	tokensReported,
} from "@/lib/activity/board";
import { track } from "@/lib/activity/track";
import { errorText } from "@/lib/core/error";
import { cn } from "@/lib/core/utils";
import { notifyError } from "@/lib/platform/notify";
import { emitToWindowSafe } from "@/lib/platform/tauri-events";

export function ActivityPane({ vaultPath }: { vaultPath?: string | null }) {
	const { t } = useTranslation("settings");
	const { board, today, weekStartsOn } = useUsageBoard(vaultPath);
	const [metric, setMetric] = useState<ActivityMetric>("reading");

	useEffect(() => {
		track("activity.view");
	}, []);

	const range = boardQueryRange(today, weekStartsOn);
	const reading = sumDays(
		board.days,
		range.weekStart,
		range.endDay,
		(day) => day.readingMs,
	);
	const previousReading = sumDays(
		board.days,
		range.prevStart,
		range.prevEnd,
		(day) => day.readingMs,
	);
	const runs = sumDays(
		board.days,
		range.weekStart,
		range.endDay,
		(day) => day.agentRuns,
	);
	const previousRuns = sumDays(
		board.days,
		range.prevStart,
		range.prevEnd,
		(day) => day.agentRuns,
	);
	const tokens = sumDays(
		board.days,
		range.weekStart,
		range.endDay,
		(day) => day.tokens,
	);
	const previousTokens = sumDays(
		board.days,
		range.prevStart,
		range.prevEnd,
		(day) => day.tokens,
	);
	const reported = tokensReported(board);
	/** Whole-window totals anchor the six-month heatmap. */
	const periodReading = sumDays(
		board.days,
		range.startDay,
		range.endDay,
		(day) => day.readingMs,
	);
	const periodTokens = sumDays(
		board.days,
		range.startDay,
		range.endDay,
		(day) => day.tokens,
	);
	const periodValue =
		metric === "reading"
			? durationText(t, periodReading)
			: reported
				? formatTokenCount(periodTokens)
				: t("activity.week.unreported");

	const weekStats: {
		label: string;
		value: string;
		delta?: number;
		deltaText?: string;
		deltaTone?: "growth" | "neutral";
	}[] = [
		{
			label: t("activity.week.reading"),
			value: durationText(t, reading),
			delta: reading - previousReading,
			deltaText: durationText(t, Math.abs(reading - previousReading)),
			deltaTone: "growth",
		},
		{
			label: t("activity.week.papers"),
			value: String(board.weekPaperCount),
		},
		{
			label: t("activity.week.agent"),
			value: String(runs),
			delta: runs - previousRuns,
			deltaText: String(Math.abs(runs - previousRuns)),
			deltaTone: "neutral",
		},
		{
			label: t("activity.week.tokens"),
			value: reported
				? formatTokenCount(tokens)
				: t("activity.week.unreported"),
			delta: reported ? tokens - previousTokens : undefined,
			deltaText: formatTokenCount(Math.abs(tokens - previousTokens)),
			deltaTone: "neutral",
		},
	];

	const showWorkflows = board.workflows.length > 0;
	const showPapers = board.papers.length > 0;

	return (
		<div className="flex flex-col gap-6">
			<PageTitle className="mb-0" title={t("activity.title")} />

			{/* Six-month overview: the page's headline is the heatmap, not the cards. */}
			<section className={cn(settingsCardClassName, "p-4 sm:p-5")}>
				<div className="flex items-center justify-between gap-3">
					<h3 className="min-w-0 font-semibold text-sm">
						{t("activity.heatmap.reading")}
					</h3>
					<MetricSwitch value={metric} onChange={setMetric} />
				</div>
				<div className="mt-2.5 flex items-baseline gap-1.5">
					<span className="font-medium text-caption text-muted-foreground">
						{t(
							metric === "reading"
								? "activity.metric.reading"
								: "activity.metric.tokens",
						)}
					</span>
					<span className="truncate font-semibold text-lg tabular-nums">
						{periodValue}
					</span>
				</div>
				<div className="mt-3">
					<ActivityHeatmap
						days={board.days}
						today={today}
						weekStartsOn={weekStartsOn}
						metric={metric}
					/>
				</div>
			</section>

			{/* This week's detail sits under its own label so the two periods never mix. */}
			<section className="flex flex-col">
				<SettingsSectionLabel>{t("activity.thisWeek")}</SettingsSectionLabel>
				<div className={cn(settingsCardClassName, "@container/board")}>
					<div className="grid grid-cols-2 @[560px]/board:grid-cols-4">
						{weekStats.map((stat, index) => (
							<div
								key={stat.label}
								className={cn(
									"min-w-0 border-(--hairline) px-4 py-3.5",
									index % 2 === 1 && "border-l",
									index > 0 && "@[560px]/board:border-l",
									index >= 2 && "border-t @[560px]/board:border-t-0",
								)}
							>
								<p className="truncate font-medium text-caption text-muted-foreground">
									{stat.label}
								</p>
								<p className="mt-1 truncate font-semibold text-base tabular-nums">
									{stat.value}
								</p>
								<StatDelta
									delta={stat.delta}
									deltaText={stat.deltaText}
									tone={stat.deltaTone}
								/>
							</div>
						))}
					</div>
					<div className="border-t border-(--hairline) px-4 py-4">
						<ActivityWeekBars
							days={board.days}
							today={today}
							weekStartsOn={weekStartsOn}
							metric={metric}
						/>
					</div>
				</div>
			</section>

			<div
				className={cn(
					"grid items-stretch gap-4",
					showWorkflows && showPapers && "sm:grid-cols-2",
				)}
			>
				{showWorkflows && (
					<section className={cn(settingsCardClassName, "flex flex-col p-4")}>
						<h3 className="font-semibold text-sm">{t("activity.workflows")}</h3>
						<div className="mt-3 flex-1">
							<ActivityWorkflows board={board} />
						</div>
					</section>
				)}
				{showPapers && (
					<section className={cn(settingsCardClassName, "flex flex-col p-4")}>
						<h3 className="font-semibold text-sm">{t("activity.papers")}</h3>
						<ol className="-mx-1 mt-1 flex flex-col">
							{board.papers.map((paper, index) => (
								<li key={paper.path}>
									<button
										type="button"
										className="group flex w-full items-center gap-2.5 rounded-(--radius-item) px-1.5 py-1.5 text-left outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring/45"
										onClick={() => {
											if (!vaultPath) return;
											void openActivityPaper(
												vaultPath,
												paper.path,
												t("activity.openFailed"),
											);
										}}
									>
										<span className="w-3.5 shrink-0 text-right font-medium text-caption text-muted-foreground tabular-nums">
											{index + 1}
										</span>
										<span className="min-w-0 flex-1 truncate text-sm group-hover:underline">
											{paperLabel(paper.path, paper.title)}
										</span>
										<span className="shrink-0 text-caption text-muted-foreground tabular-nums">
											{durationText(t, paper.readingMs)}
										</span>
									</button>
								</li>
							))}
						</ol>
					</section>
				)}
			</div>
		</div>
	);
}

/** Week-over-week change: positive reading growth uses quiet success ink; volume changes stay neutral. */
function StatDelta({
	delta,
	deltaText,
	tone = "neutral",
}: {
	delta?: number;
	deltaText?: string;
	tone?: "growth" | "neutral";
}) {
	if (delta == null || delta === 0 || !deltaText) {
		return <p className="mt-1 text-caption leading-none">&nbsp;</p>;
	}
	return (
		<p
			className={cn(
				"mt-1 truncate text-caption tabular-nums leading-none",
				tone === "growth" && delta > 0
					? "text-success-ink"
					: "text-muted-foreground",
			)}
		>
			{`${delta > 0 ? "+" : "−"}${deltaText}`}
		</p>
	);
}

/** Ask the main window to open this paper, then bring that window forward. */
async function openActivityPaper(
	vaultPath: string,
	path: string,
	failure: string,
): Promise<void> {
	try {
		const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
		const main = await WebviewWindow.getByLabel("main");
		if (!main) {
			notifyError(failure);
			return;
		}
		const request: UiRequestPayload = {
			action: "open-paper",
			vaultPath,
			path,
		};
		await emitToWindowSafe(events.uiRequest, "main", request);
		try {
			await main.setFocus();
		} catch {
			// The paper still opens when the main window cannot take focus.
		}
	} catch (error) {
		notifyError(errorText(error) || failure);
	}
}
