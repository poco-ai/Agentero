import type {
	ChartAggregate,
	ChartError,
	TableChart,
} from "@/lib/research-chart/model";
import type {
	CellValue,
	ResearchTable,
	TableField,
} from "@/lib/research-table/model";

export type ChartGroup = {
	key: string;
	label: string;
	values: number[];
	n: number;
	center: number;
	sd: number | null;
	se: number | null;
	median: number;
	q1: number;
	q3: number;
};

export type ChartPoint = { x: number; y: number; series: string; id: string };

export type ChartData =
	| { kind: "groups"; groups: ChartGroup[]; excluded: number }
	| {
			kind: "points";
			points: ChartPoint[];
			series: string[];
			excluded: number;
	  };

function numeric(value: CellValue): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function cellLabel(value: CellValue): string {
	if (value === null || value === undefined || value === "") return "—";
	return String(value);
}

function quantile(sorted: readonly number[], p: number): number {
	if (!sorted.length) return 0;
	const pos = (sorted.length - 1) * p;
	const lo = Math.floor(pos);
	return sorted[lo] + (sorted[Math.ceil(pos)] - sorted[lo]) * (pos - lo);
}

export function aggregateValue(
	values: readonly number[],
	aggregate: ChartAggregate,
): number {
	if (!values.length) return 0;
	switch (aggregate) {
		case "sum":
			return values.reduce((a, b) => a + b, 0);
		case "count":
			return values.length;
		case "min":
			return Math.min(...values);
		case "max":
			return Math.max(...values);
		case "median":
			return quantile(
				[...values].sort((a, b) => a - b),
				0.5,
			);
		default:
			return values.reduce((a, b) => a + b, 0) / values.length;
	}
}

function summarize(
	key: string,
	label: string,
	values: readonly number[],
	aggregate: ChartAggregate,
): ChartGroup {
	const sorted = [...values].sort((a, b) => a - b);
	const center = aggregateValue(values, aggregate);
	const mean = values.length
		? values.reduce((a, b) => a + b, 0) / values.length
		: 0;
	const sd =
		values.length > 1
			? Math.sqrt(
					values.reduce((sum, v) => sum + (v - mean) ** 2, 0) /
						(values.length - 1),
				)
			: null;
	return {
		key,
		label,
		values: sorted,
		n: values.length,
		center,
		sd,
		se: sd === null ? null : sd / Math.sqrt(values.length),
		median: quantile(sorted, 0.5),
		q1: quantile(sorted, 0.25),
		q3: quantile(sorted, 0.75),
	};
}

export function errorExtent(
	group: ChartGroup,
	error: ChartError,
): [number, number] | null {
	const spread = error === "sd" ? group.sd : error === "se" ? group.se : null;
	if (spread === null) return null;
	return [group.center - spread, group.center + spread];
}

/** Fields referenced by the chart that no longer exist on the table. */
export function missingChartFields(
	table: ResearchTable,
	chart: TableChart,
): string[] {
	const ids = new Set(table.fields.map((field) => field.id));
	return [chart.x, chart.y, chart.series].filter(
		(id): id is string => !!id && !ids.has(id),
	);
}

function fieldById(table: ResearchTable, id: string): TableField | undefined {
	return table.fields.find((field) => field.id === id);
}

/** Archived rows never enter a chart; null cells are excluded, not zeroed. */
export function computeChartData(
	table: ResearchTable,
	chart: TableChart,
): ChartData {
	const rows = table.rows.filter((row) => !row.archivedAt);
	const yField = fieldById(table, chart.y);
	const xField = fieldById(table, chart.x);
	if (!yField || !xField || yField.type !== "number")
		return { kind: "groups", groups: [], excluded: rows.length };
	if (chart.kind === "scatter" || chart.kind === "line") {
		if (chart.kind === "scatter" && xField.type !== "number")
			return { kind: "points", points: [], series: [], excluded: rows.length };
		const seriesField = chart.series
			? fieldById(table, chart.series)
			: undefined;
		const points: ChartPoint[] = [];
		let excluded = 0;
		for (const row of rows) {
			const y = numeric(row.values[chart.y] ?? null);
			const rawX = row.values[chart.x] ?? null;
			const x =
				chart.kind === "line" && xField.type === "date"
					? typeof rawX === "string"
						? Date.parse(rawX)
						: Number.NaN
					: numeric(rawX);
			if (y === null || x === null || !Number.isFinite(x)) {
				excluded += 1;
				continue;
			}
			points.push({
				x,
				y,
				series: seriesField
					? cellLabel(row.values[seriesField.id] ?? null)
					: "",
				id: row.id,
			});
		}
		points.sort((a, b) => a.x - b.x);
		return {
			kind: "points",
			points,
			series: [...new Set(points.map((point) => point.series))],
			excluded,
		};
	}
	const buckets = new Map<string, { label: string; values: number[] }>();
	let excluded = 0;
	for (const row of rows) {
		const y = numeric(row.values[chart.y] ?? null);
		if (y === null) {
			excluded += 1;
			continue;
		}
		const label = cellLabel(row.values[chart.x] ?? null);
		const bucket = buckets.get(label) ?? { label, values: [] };
		bucket.values.push(y);
		buckets.set(label, bucket);
	}
	const groups = [...buckets.entries()].map(([key, bucket]) =>
		summarize(key, bucket.label, bucket.values, chart.aggregate),
	);
	return { kind: "groups", groups, excluded };
}
