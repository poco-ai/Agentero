import { useId, useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { TableChart } from "@/lib/research-chart/model";
import {
	type ChartData,
	type ChartGroup,
	computeChartData,
	errorExtent,
} from "@/lib/research-chart/series";
import type { ResearchTable } from "@/lib/research-table/model";

const W = 560;
const H = 300;
const PAD = { left: 52, right: 16, top: 26, bottom: 46 };
const SERIES_VARS = [
	"var(--chart-1)",
	"var(--chart-2)",
	"var(--chart-3)",
	"var(--chart-4)",
	"var(--chart-5)",
	"var(--brand)",
];

function seriesColor(index: number): string {
	return SERIES_VARS[index % SERIES_VARS.length];
}

function axisLabel(table: ResearchTable, fieldId: string | undefined): string {
	const field = table.fields.find((item) => item.id === fieldId);
	if (!field) return "";
	return field.unit ? `${field.name} (${field.unit})` : field.name;
}

function niceMax(value: number): number {
	if (value <= 0) return 1;
	const magnitude = 10 ** Math.floor(Math.log10(value));
	for (const step of [1, 2, 2.5, 5, 10]) {
		if (value <= step * magnitude) return step * magnitude;
	}
	return 10 * magnitude;
}

function formatTick(value: number): string {
	if (Math.abs(value) >= 10000)
		return value.toLocaleString(undefined, { maximumFractionDigits: 0 });
	return String(Number(value.toFixed(2)));
}

function formatDateTick(ms: number): string {
	const d = new Date(ms);
	if (Number.isNaN(d.getTime())) return formatTick(ms);
	const yyyy = d.getFullYear();
	const mm = String(d.getMonth() + 1).padStart(2, "0");
	const dd = String(d.getDate()).padStart(2, "0");
	return `${yyyy}-${mm}-${dd}`;
}

type Scale = { min: number; max: number; y: (value: number) => number };

function makeScale(values: readonly number[], includeZero: boolean): Scale {
	const lo = includeZero ? Math.min(0, ...values) : Math.min(...values);
	const hi = Math.max(...values, lo + 1e-9);
	const min = lo < 0 ? -niceMax(-lo) : 0;
	const max = niceMax(hi);
	const plotH = H - PAD.top - PAD.bottom;
	return {
		min,
		max,
		y: (value) => PAD.top + plotH * (1 - (value - min) / (max - min)),
	};
}

function Grid({ scale }: { scale: Scale }) {
	const ticks = [0, 1, 2, 3, 4].map(
		(i) => scale.min + ((scale.max - scale.min) * i) / 4,
	);
	return (
		<g>
			{ticks.map((tick) => (
				<g key={tick}>
					<line
						x1={PAD.left}
						x2={W - PAD.right}
						y1={scale.y(tick)}
						y2={scale.y(tick)}
						className="stroke-border"
						strokeDasharray="3 4"
					/>
					<text
						x={PAD.left - 8}
						y={scale.y(tick) + 4}
						textAnchor="end"
						className="fill-muted-foreground text-[10px] tabular-nums"
					>
						{formatTick(tick)}
					</text>
				</g>
			))}
		</g>
	);
}

function GroupBars({
	groups,
	chart,
	scale,
}: {
	groups: ChartGroup[];
	chart: TableChart;
	scale: Scale;
}) {
	const plotW = W - PAD.left - PAD.right;
	return (
		<g>
			{groups.map((group, index) => {
				const x = PAD.left + (plotW * (index + 0.5)) / groups.length;
				const barW = Math.min(72, (plotW / groups.length) * 0.45);
				const extent =
					chart.error === "none" ? null : errorExtent(group, chart.error);
				const base = scale.y(Math.max(0, scale.min));
				const top = scale.y(group.center);
				return (
					<g key={group.key}>
						<rect
							x={x - barW / 2}
							y={Math.min(top, base)}
							width={barW}
							height={Math.max(1, Math.abs(base - top))}
							rx={3}
							fill={seriesColor(index)}
							opacity={0.75}
						>
							<title>
								{`${group.label}: ${formatTick(group.center)}${
									group.sd === null ? "" : ` ± ${formatTick(group.sd)} SD`
								} (n=${group.n})`}
							</title>
						</rect>
						{extent ? (
							<g className="stroke-foreground" strokeWidth={1.2}>
								<line
									x1={x}
									x2={x}
									y1={scale.y(extent[0])}
									y2={scale.y(extent[1])}
								/>
								<line
									x1={x - 6}
									x2={x + 6}
									y1={scale.y(extent[0])}
									y2={scale.y(extent[0])}
								/>
								<line
									x1={x - 6}
									x2={x + 6}
									y1={scale.y(extent[1])}
									y2={scale.y(extent[1])}
								/>
							</g>
						) : null}
						<text
							x={x}
							y={H - PAD.bottom + 18}
							textAnchor="middle"
							className="fill-muted-foreground text-[10px]"
						>
							{group.label.length > 12
								? `${group.label.slice(0, 11)}…`
								: group.label}
						</text>
						<text
							x={x}
							y={H - PAD.bottom + 32}
							textAnchor="middle"
							className="fill-muted-foreground text-[9px] tabular-nums"
						>
							{`n=${group.n}`}
						</text>
					</g>
				);
			})}
		</g>
	);
}

function GroupBoxes({ groups, scale }: { groups: ChartGroup[]; scale: Scale }) {
	const plotW = W - PAD.left - PAD.right;
	return (
		<g>
			{groups.map((group, index) => {
				const x = PAD.left + (plotW * (index + 0.5)) / groups.length;
				const boxW = Math.min(64, (plotW / groups.length) * 0.4);
				const color = seriesColor(index);
				const lowerFence = group.q1 - 1.5 * (group.q3 - group.q1);
				const upperFence = group.q3 + 1.5 * (group.q3 - group.q1);
				const inside = group.values.filter(
					(v) => v >= lowerFence && v <= upperFence,
				);
				const whiskerLo = inside[0] ?? group.q1;
				const whiskerHi = inside[inside.length - 1] ?? group.q3;
				return (
					<g key={group.key} stroke={color}>
						<line
							x1={x}
							x2={x}
							y1={scale.y(whiskerLo)}
							y2={scale.y(whiskerHi)}
						/>
						<line
							x1={x - 10}
							x2={x + 10}
							y1={scale.y(whiskerLo)}
							y2={scale.y(whiskerLo)}
						/>
						<line
							x1={x - 10}
							x2={x + 10}
							y1={scale.y(whiskerHi)}
							y2={scale.y(whiskerHi)}
						/>
						<rect
							x={x - boxW / 2}
							y={scale.y(group.q3)}
							width={boxW}
							height={Math.max(2, scale.y(group.q1) - scale.y(group.q3))}
							fill={color}
							fillOpacity={0.2}
						>
							<title>{`${group.label}: Q1 ${formatTick(group.q1)} · ${formatTick(group.median)} · Q3 ${formatTick(group.q3)} (n=${group.n})`}</title>
						</rect>
						<line
							x1={x - boxW / 2}
							x2={x + boxW / 2}
							y1={scale.y(group.median)}
							y2={scale.y(group.median)}
							strokeWidth={2}
						/>
						{group.values
							.filter((v) => v < lowerFence || v > upperFence)
							.map((v, occurrence) => ({
								v,
								key: `${group.key}-outlier-${occurrence}`,
							}))
							.map((outlier) => (
								<circle
									key={outlier.key}
									cx={x}
									cy={scale.y(outlier.v)}
									r={3}
									fill={color}
									stroke="none"
								/>
							))}
						<text
							x={x}
							y={H - PAD.bottom + 18}
							textAnchor="middle"
							stroke="none"
							className="fill-muted-foreground text-[10px]"
						>
							{group.label.length > 12
								? `${group.label.slice(0, 11)}…`
								: group.label}
						</text>
						<text
							x={x}
							y={H - PAD.bottom + 32}
							textAnchor="middle"
							stroke="none"
							className="fill-muted-foreground text-[9px] tabular-nums"
						>
							{`n=${group.n}`}
						</text>
					</g>
				);
			})}
		</g>
	);
}

export function ChartPlot({
	table,
	chart,
}: {
	table: ResearchTable;
	chart: TableChart;
}) {
	const { t } = useTranslation("editor");
	const clipId = useId();
	const data: ChartData = useMemo(
		() => computeChartData(table, chart),
		[table, chart],
	);
	const yLabel = axisLabel(table, chart.y);
	const xField = table.fields.find((item) => item.id === chart.x);
	const isDateX = xField?.type === "date";
	const xLabel = axisLabel(table, chart.x);
	if (
		(data.kind === "groups" && !data.groups.length) ||
		(data.kind === "points" && !data.points.length)
	)
		return (
			<p className="py-10 text-center text-sm text-muted-foreground">
				{t("researchChart.noData")}
			</p>
		);
	if (data.kind === "groups") {
		const values = data.groups.flatMap((group) => {
			if (chart.kind === "box") return group.values;
			const extent =
				chart.error === "none" ? null : errorExtent(group, chart.error);
			return extent ? [group.center, ...extent] : [group.center];
		});
		const scale = makeScale(values, true);
		return (
			<figure className="m-0">
				<svg
					viewBox={`0 0 ${W} ${H}`}
					className="block h-auto w-full"
					role="img"
					aria-label={`${chart.title}: ${yLabel}`}
				>
					<Grid scale={scale} />
					<text
						x={PAD.left}
						y={14}
						className="fill-muted-foreground text-[10px]"
					>
						{yLabel}
					</text>
					{chart.kind === "box" ? (
						<GroupBoxes groups={data.groups} scale={scale} />
					) : (
						<GroupBars groups={data.groups} chart={chart} scale={scale} />
					)}
				</svg>
				<figcaption className="text-center text-[10px] text-muted-foreground">
					{xLabel}
				</figcaption>
			</figure>
		);
	}
	const plotW = W - PAD.left - PAD.right;
	const xs = data.points.map((p) => p.x);
	const rawXMin = Math.min(...xs);
	const rawXMax = Math.max(...xs);
	const xMin = isDateX
		? rawXMin === rawXMax
			? rawXMin - 86_400_000
			: rawXMin
		: Math.min(0, rawXMin);
	const xMax = isDateX
		? rawXMin === rawXMax
			? rawXMax + 86_400_000
			: rawXMax
		: niceMax(rawXMax);
	const formatX = (v: number) => (isDateX ? formatDateTick(v) : formatTick(v));
	const px = (value: number) =>
		PAD.left + (plotW * (value - xMin)) / (xMax - xMin || 1);
	const scale = makeScale(
		data.points.map((p) => p.y),
		chart.kind === "scatter",
	);
	const bySeries = new Map<string, typeof data.points>();
	for (const point of data.points) {
		const list = bySeries.get(point.series) ?? [];
		list.push(point);
		bySeries.set(point.series, list);
	}
	const seriesNames = [...bySeries.keys()];
	return (
		<figure className="m-0">
			<svg
				viewBox={`0 0 ${W} ${H}`}
				className="block h-auto w-full"
				role="img"
				aria-label={`${chart.title}: ${yLabel}`}
			>
				<defs>
					<clipPath id={clipId}>
						<rect
							x={PAD.left}
							y={PAD.top}
							width={plotW}
							height={H - PAD.top - PAD.bottom}
						/>
					</clipPath>
				</defs>
				<Grid scale={scale} />
				<text x={PAD.left} y={14} className="fill-muted-foreground text-[10px]">
					{yLabel}
				</text>
				{[0, 1, 2, 3, 4].map((i) => {
					const tick = xMin + ((xMax - xMin) * i) / 4;
					return (
						<text
							key={i}
							x={px(tick)}
							y={H - PAD.bottom + 18}
							textAnchor="middle"
							className="fill-muted-foreground text-[10px] tabular-nums"
						>
							{formatX(tick)}
						</text>
					);
				})}
				<g clipPath={`url(#${clipId})`}>
					{seriesNames.map((name, index) => {
						const points = bySeries.get(name) ?? [];
						const color = seriesColor(index);
						return (
							<g key={name || "all"}>
								{chart.kind === "line" ? (
									<path
										d={points
											.map(
												(point, i) =>
													`${i ? "L" : "M"}${px(point.x)},${scale.y(point.y)}`,
											)
											.join(" ")}
										fill="none"
										stroke={color}
										strokeWidth={1.8}
									/>
								) : null}
								{points.map((point) => (
									<circle
										key={point.id}
										cx={px(point.x)}
										cy={scale.y(point.y)}
										r={chart.kind === "line" ? 3 : 4}
										fill={color}
										opacity={0.85}
									>
										<title>{`${name ? `${name} · ` : ""}${formatX(point.x)}, ${formatTick(point.y)}`}</title>
									</circle>
								))}
							</g>
						);
					})}
				</g>
			</svg>
			<figcaption className="flex flex-wrap items-center justify-center gap-3 text-[10px] text-muted-foreground">
				<span>{xLabel}</span>
				{seriesNames
					.filter((name) => name)
					.map((name, index) => (
						<span key={name} className="inline-flex items-center gap-1">
							<span
								className="inline-block size-2 rounded-full"
								style={{ background: seriesColor(index) }}
							/>
							{name}
						</span>
					))}
			</figcaption>
		</figure>
	);
}
