import { z } from "zod";
import type { TableField } from "@/lib/research-table/field";

export const MAX_TABLE_CHARTS = 20;
export const chartKinds = ["bar", "scatter", "line", "box"] as const;
export const chartAggregates = [
	"mean",
	"sum",
	"count",
	"min",
	"max",
	"median",
] as const;
export const chartErrors = ["none", "sd", "se"] as const;
export type ChartKind = (typeof chartKinds)[number];
export type ChartAggregate = (typeof chartAggregates)[number];
export type ChartError = (typeof chartErrors)[number];

export const chartSchema = z
	.object({
		id: z
			.string()
			.min(1)
			.refine((id) => !["__proto__", "constructor", "prototype"].includes(id)),
		title: z.string().trim().min(1).max(120),
		kind: z.enum(chartKinds),
		x: z.string().min(1),
		y: z.string().min(1),
		series: z.string().min(1).optional(),
		aggregate: z.enum(chartAggregates).default("mean"),
		error: z.enum(chartErrors).default("sd"),
	})
	.strict();
export type TableChart = z.infer<typeof chartSchema>;
export const chartsSchema = z.array(chartSchema).max(MAX_TABLE_CHARTS);

export function createChart(
	x: string,
	y: string,
	title: string,
	kind: ChartKind = "bar",
): TableChart {
	return {
		id: crypto.randomUUID(),
		title,
		kind,
		x,
		y,
		aggregate: "mean",
		error: "sd",
	};
}

export function upsertChart(
	charts: readonly TableChart[] | undefined,
	chart: TableChart,
): TableChart[] {
	const list = charts ?? [];
	const index = list.findIndex((item) => item.id === chart.id);
	if (index >= 0) return list.map((item, i) => (i === index ? chart : item));
	if (list.length >= MAX_TABLE_CHARTS) throw new Error("chart limit");
	return [...list, chart];
}

export function removeChart(
	charts: readonly TableChart[] | undefined,
	id: string,
): TableChart[] | undefined {
	const next = (charts ?? []).filter((chart) => chart.id !== id);
	return next.length ? next : undefined;
}

/** Numeric-only axes per kind; other kinds accept any field on x. */
export function chartAxisRules(kind: ChartKind): {
	x: "number" | "number-or-date" | "any";
	series: boolean;
	aggregate: boolean;
	error: boolean;
} {
	switch (kind) {
		case "scatter":
			return { x: "number", series: true, aggregate: false, error: false };
		case "line":
			return {
				x: "number-or-date",
				series: true,
				aggregate: false,
				error: false,
			};
		case "box":
			return { x: "any", series: false, aggregate: false, error: false };
		default:
			return { x: "any", series: false, aggregate: true, error: true };
	}
}

/** Fields eligible for the x axis under a kind's axis rule. */
export function chartXFields(
	fields: readonly TableField[],
	kind: ChartKind,
): TableField[] {
	const rule = chartAxisRules(kind).x;
	if (rule === "number") return fields.filter((f) => f.type === "number");
	if (rule === "number-or-date")
		return fields.filter((f) => f.type === "number" || f.type === "date");
	return [...fields];
}
