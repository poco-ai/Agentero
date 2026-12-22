/**
 * Pure-SVG W&B / TensorBoard style mini charts for Campaigns & Runs:
 *  - FrontierMiniChart: campaign iteration progress (Keep / Discard / Baseline / Target)
 *  - LiveMetricsChart: multi-run overlaid scalar curves with EMA smoothing & log-Y
 */

import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { MetricPoint, PrimaryMetric } from "@/generated/bindings";
import { cn } from "@/lib/core/utils";
import type { LabRun } from "@/lib/experiments/lab-store";

const PALETTE = [
	"var(--chart-1)",
	"var(--chart-2)",
	"var(--chart-3)",
	"var(--chart-4)",
	"var(--chart-5)",
	"var(--brand)",
];

function fmtVal(n: number): string {
	if (!Number.isFinite(n)) return "-";
	if (Math.abs(n) >= 1000) return n.toFixed(1);
	if (Math.abs(n) >= 10) return n.toFixed(2);
	return Number(n.toPrecision(4)).toString();
}

function emaSmooth(values: number[], alpha: number): number[] {
	if (alpha <= 0 || values.length === 0) return values;
	const out: number[] = [];
	let acc = values[0];
	for (const v of values) {
		acc = alpha * acc + (1 - alpha) * v;
		out.push(acc);
	}
	return out;
}

export function FrontierMiniChart({
	runs,
	primaryMetric,
	selectedRunId,
	onSelectRun,
	compact = false,
}: {
	runs: LabRun[];
	primaryMetric?: PrimaryMetric | null;
	selectedRunId?: string | null;
	onSelectRun?: (runId: string) => void;
	compact?: boolean;
}) {
	const { t } = useTranslation("experiments");
	const metricName = primaryMetric?.name;

	const points = useMemo(() => {
		if (!metricName) return [];
		return runs
			.map((run, index) => {
				const value = run.latestMetrics[metricName];
				if (typeof value !== "number" || !Number.isFinite(value)) return null;
				return { run, index: index + 1, value };
			})
			.filter((p): p is NonNullable<typeof p> => p !== null);
	}, [runs, metricName]);

	if (!metricName || points.length === 0) {
		return (
			<div
				className={cn(
					"flex items-center justify-center rounded-lg border border-dashed text-xs text-muted-foreground",
					compact ? "h-16" : "h-40",
				)}
			>
				{metricName
					? t("charts.noMetricPoints", { metric: metricName })
					: t("charts.noPrimaryMetric")}
			</div>
		);
	}

	const W = compact ? 240 : 420;
	const H = compact ? 64 : 156;
	const PAD = compact
		? { l: 8, r: 8, t: 8, b: 8 }
		: { l: 42, r: 14, t: 16, b: 24 };
	const plotW = W - PAD.l - PAD.r;
	const plotH = H - PAD.t - PAD.b;

	const allVals = points.map((p) => p.value);
	if (primaryMetric?.baseline != null) allVals.push(primaryMetric.baseline);
	if (primaryMetric?.target != null) allVals.push(primaryMetric.target);
	const rawMin = Math.min(...allVals);
	const rawMax = Math.max(...allVals);
	const span = rawMax - rawMin || Math.abs(rawMax) * 0.1 || 1;
	const yMin = rawMin - span * 0.12;
	const yMax = rawMax + span * 0.12;

	const px = (i: number) =>
		points.length === 1
			? PAD.l + plotW / 2
			: PAD.l + (plotW * i) / (points.length - 1);
	const py = (v: number) => PAD.t + plotH * (1 - (v - yMin) / (yMax - yMin));

	// Running frontier envelope across Keep/Pending points
	const higher = primaryMetric?.direction !== "lower";
	let bestSoFar: number | null = primaryMetric?.baseline ?? null;
	const frontierCoords: Array<{ x: number; y: number }> = [];
	points.forEach((pt, idx) => {
		if (pt.run.decision !== "discard") {
			if (
				bestSoFar == null ||
				(higher ? pt.value > bestSoFar : pt.value < bestSoFar)
			) {
				bestSoFar = pt.value;
			}
		}
		if (bestSoFar != null) {
			frontierCoords.push({ x: px(idx), y: py(bestSoFar) });
		}
	});

	return (
		<div className="relative w-full">
			<svg
				viewBox={`0 0 ${W} ${H}`}
				className="block h-auto w-full select-none"
				role="img"
				aria-label={metricName}
			>
				{!compact &&
					[0, 0.5, 1].map((tRatio) => {
						const val = yMin + (yMax - yMin) * tRatio;
						const y = py(val);
						return (
							<g key={tRatio}>
								<line
									x1={PAD.l}
									x2={W - PAD.r}
									y1={y}
									y2={y}
									stroke="currentColor"
									strokeOpacity={0.08}
									strokeDasharray="2 3"
								/>
								<text
									x={PAD.l - 5}
									y={y + 3}
									textAnchor="end"
									className="fill-muted-foreground text-[9px] tabular-nums"
								>
									{fmtVal(val)}
								</text>
							</g>
						);
					})}

				{primaryMetric?.baseline != null && (
					<line
						x1={PAD.l}
						x2={W - PAD.r}
						y1={py(primaryMetric.baseline)}
						y2={py(primaryMetric.baseline)}
						stroke="var(--muted-foreground)"
						strokeOpacity={0.45}
						strokeDasharray="4 3"
					/>
				)}
				{primaryMetric?.target != null && (
					<line
						x1={PAD.l}
						x2={W - PAD.r}
						y1={py(primaryMetric.target)}
						y2={py(primaryMetric.target)}
						stroke="var(--chart-2)"
						strokeOpacity={0.55}
						strokeDasharray="2 2"
					/>
				)}

				{frontierCoords.length > 1 && (
					<path
						d={frontierCoords
							.map((c, i) => `${i === 0 ? "M" : "L"}${c.x},${c.y}`)
							.join(" ")}
						fill="none"
						stroke="var(--chart-2)"
						strokeWidth={compact ? 1.5 : 1.75}
						strokeOpacity={0.85}
					/>
				)}

				{points.map((pt, idx) => {
					const cx = px(idx);
					const cy = py(pt.value);
					const isKeep = pt.run.decision === "keep";
					const isDiscard = pt.run.decision === "discard";
					const isSel = pt.run.id === selectedRunId;
					return (
						<circle
							key={pt.run.id}
							cx={cx}
							cy={cy}
							r={compact ? 2.6 : isSel ? 5 : 3.8}
							fill={
								isKeep
									? "var(--chart-2)"
									: isDiscard
										? "var(--background)"
										: "var(--chart-1)"
							}
							stroke={
								isSel
									? "var(--foreground)"
									: isDiscard
										? "var(--muted-foreground)"
										: "var(--background)"
							}
							strokeWidth={isSel ? 2 : 1.4}
						>
							<title>{`${pt.run.id} (${pt.run.title}): ${fmtVal(pt.value)} [${t(`decision.${pt.run.decision}`)}]`}</title>
						</circle>
					);
				})}
			</svg>
			{onSelectRun &&
				points.map((pt, idx) => {
					const cx = px(idx);
					const cy = py(pt.value);
					return (
						<button
							key={pt.run.id}
							type="button"
							aria-label={`${pt.run.id} (${pt.run.title}): ${fmtVal(pt.value)}`}
							title={`${pt.run.id} (${pt.run.title}): ${fmtVal(pt.value)} [${t(`decision.${pt.run.decision}`)}]`}
							onClick={() => onSelectRun(pt.run.id)}
							style={{
								left: `${(cx / W) * 100}%`,
								top: `${(cy / H) * 100}%`,
							}}
							className="absolute -translate-x-1/2 -translate-y-1/2 h-3.5 w-3.5 rounded-full bg-transparent hover:ring-2 hover:ring-foreground/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
						/>
					);
				})}
		</div>
	);
}

export function LiveMetricsChart({
	runs,
	metricsByRun,
	campaignId,
}: {
	runs: LabRun[];
	metricsByRun: Record<string, MetricPoint[]>;
	campaignId: string;
}) {
	const { t } = useTranslation("experiments");
	const [selectedMetric, setSelectedMetric] = useState<string | null>(null);
	const [smoothing, setSmoothing] = useState(0);
	const [logScale, setLogScale] = useState(false);
	const [hoverStep, setHoverStep] = useState<number | null>(null);

	const availableMetrics = useMemo(() => {
		const keys = new Set<string>();
		for (const run of runs) {
			const pts = metricsByRun[`${campaignId}/${run.id}`] ?? [];
			for (const pt of pts) {
				for (const k of Object.keys(pt.metrics ?? {})) keys.add(k);
			}
			for (const k of Object.keys(run.latestMetrics)) keys.add(k);
		}
		return [...keys].sort();
	}, [runs, metricsByRun, campaignId]);

	const activeMetric =
		selectedMetric && availableMetrics.includes(selectedMetric)
			? selectedMetric
			: (availableMetrics[0] ?? null);

	const seriesList = useMemo(() => {
		if (!activeMetric) return [];
		return runs
			.map((run, idx) => {
				const rawPts = metricsByRun[`${campaignId}/${run.id}`] ?? [];
				const filtered = rawPts
					.map((pt) => {
						const v = pt.metrics?.[activeMetric];
						if (typeof v !== "number" || !Number.isFinite(v)) return null;
						if (logScale && v <= 0) return null;
						return { step: Number(pt.step ?? 0), raw: v };
					})
					.filter((p): p is { step: number; raw: number } => p !== null);
				const smoothed = emaSmooth(
					filtered.map((p) => p.raw),
					smoothing,
				);
				return {
					run,
					color: PALETTE[idx % PALETTE.length],
					points: filtered.map((p, i) => ({
						step: p.step,
						y: logScale ? Math.log10(smoothed[i]) : smoothed[i],
						raw: p.raw,
					})),
				};
			})
			.filter((s) => s.points.length > 0);
	}, [runs, metricsByRun, campaignId, activeMetric, smoothing, logScale]);

	if (availableMetrics.length === 0) {
		return (
			<div className="flex h-40 items-center justify-center rounded-lg border border-dashed text-xs text-muted-foreground">
				{t("charts.noLiveMetrics")}
			</div>
		);
	}

	const W = 440;
	const H = 156;
	const PAD = { l: 44, r: 12, t: 14, b: 22 };
	const plotW = W - PAD.l - PAD.r;
	const plotH = H - PAD.t - PAD.b;

	const allPts = seriesList.flatMap((s) => s.points);
	const steps = allPts.map((p) => p.step);
	const ys = allPts.map((p) => p.y);
	const xMin = steps.length ? Math.min(...steps) : 0;
	const xMax = steps.length ? Math.max(...steps, xMin + 1) : 1;
	const rawYMin = ys.length ? Math.min(...ys) : 0;
	const rawYMax = ys.length ? Math.max(...ys) : 1;
	const ySpan = rawYMax - rawYMin || Math.abs(rawYMax) * 0.1 || 1;
	const yMin = rawYMin - ySpan * 0.1;
	const yMax = rawYMax + ySpan * 0.1;

	const px = (s: number) => PAD.l + (plotW * (s - xMin)) / (xMax - xMin || 1);
	const py = (y: number) =>
		PAD.t + plotH * (1 - (y - yMin) / (yMax - yMin || 1));

	return (
		<div className="flex flex-col gap-1.5">
			<div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
				<div className="flex flex-wrap items-center gap-1">
					{availableMetrics.map((m) => (
						<button
							key={m}
							type="button"
							onClick={() => setSelectedMetric(m)}
							className={cn(
								"rounded px-1.5 py-0.5 font-mono transition-colors",
								m === activeMetric
									? "bg-primary text-primary-foreground"
									: "bg-muted text-muted-foreground hover:text-foreground",
							)}
						>
							{m}
						</button>
					))}
				</div>
				<div className="flex items-center gap-2 text-muted-foreground">
					<label className="flex items-center gap-1">
						<span>{t("charts.smooth")}</span>
						<input
							type="range"
							min={0}
							max={0.9}
							step={0.1}
							value={smoothing}
							onChange={(e) => setSmoothing(Number(e.target.value))}
							className="h-1 w-14 accent-primary"
						/>
					</label>
					<button
						type="button"
						onClick={() => setLogScale((v) => !v)}
						aria-label={t("charts.logScale")}
						title={t("charts.logScale")}
						className={cn(
							"rounded border px-1.5 py-0.5",
							logScale ? "border-primary text-primary" : "border-border",
						)}
					>
						log
					</button>
				</div>
			</div>

			{seriesList.length === 0 ? (
				<div className="flex h-32 items-center justify-center rounded-lg border border-dashed text-xs text-muted-foreground">
					{t("charts.selectRunsHint")}
				</div>
			) : (
				<svg
					viewBox={`0 0 ${W} ${H}`}
					className="block h-auto w-full select-none"
					onMouseMove={(e) => {
						const rect = e.currentTarget.getBoundingClientRect();
						const relX = ((e.clientX - rect.left) / rect.width) * W;
						const ratio = Math.min(1, Math.max(0, (relX - PAD.l) / plotW));
						setHoverStep(xMin + ratio * (xMax - xMin));
					}}
					onMouseLeave={() => setHoverStep(null)}
				>
					<title>{activeMetric || "metrics"}</title>
					{[0, 0.5, 1].map((r) => {
						const val = yMin + (yMax - yMin) * r;
						const y = py(val);
						const shown = logScale ? 10 ** val : val;
						return (
							<g key={r}>
								<line
									x1={PAD.l}
									x2={W - PAD.r}
									y1={y}
									y2={y}
									stroke="currentColor"
									strokeOpacity={0.08}
									strokeDasharray="2 3"
								/>
								<text
									x={PAD.l - 5}
									y={y + 3}
									textAnchor="end"
									className="fill-muted-foreground text-[9px] tabular-nums"
								>
									{fmtVal(shown)}
								</text>
							</g>
						);
					})}

					{seriesList.map((s) => (
						<g key={s.run.id}>
							<path
								d={s.points
									.map(
										(p, i) => `${i === 0 ? "M" : "L"}${px(p.step)},${py(p.y)}`,
									)
									.join(" ")}
								fill="none"
								stroke={s.color}
								strokeWidth={1.7}
							/>
							{s.points.length === 1 && (
								<circle
									cx={px(s.points[0].step)}
									cy={py(s.points[0].y)}
									r={3}
									fill={s.color}
								/>
							)}
						</g>
					))}

					{hoverStep != null && (
						<line
							x1={px(hoverStep)}
							x2={px(hoverStep)}
							y1={PAD.t}
							y2={H - PAD.b}
							stroke="currentColor"
							strokeOpacity={0.25}
							strokeDasharray="2 2"
						/>
					)}
				</svg>
			)}

			{seriesList.length > 0 && (
				<div className="flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground">
					{seriesList.map((s) => {
						const nearest =
							hoverStep != null
								? s.points.reduce((best, p) =>
										Math.abs(p.step - hoverStep) <
										Math.abs(best.step - hoverStep)
											? p
											: best,
									)
								: s.points[s.points.length - 1];
						return (
							<span key={s.run.id} className="inline-flex items-center gap-1">
								<span
									className="inline-block size-2 rounded-full"
									style={{ background: s.color }}
								/>
								<span className="font-mono">{s.run.id}</span>
								<span className="tabular-nums text-foreground">
									{fmtVal(nearest.raw)}
								</span>
							</span>
						);
					})}
				</div>
			)}
		</div>
	);
}
