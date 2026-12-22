import { z } from "zod";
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
