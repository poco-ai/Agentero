import { z } from "zod";

// Leaf module for the field schema so the table and chart models can share
// the TableField type without a model-to-model cycle (table model validates
// embedded charts; chart model filters fields per chart kind).
export const fieldTypes = [
	"text",
	"number",
	"boolean",
	"date",
	"select",
	"link",
] as const;

export const fieldSchema = z
	.object({
		id: z
			.string()
			.min(1)
			.refine((id) => !["__proto__", "constructor", "prototype"].includes(id)),
		name: z.string().trim().min(1).max(120),
		type: z.enum(fieldTypes),
		unit: z.string().max(40).default(""),
		options: z.array(z.string().min(1)).max(200).default([]),
		target: z.string().optional(),
		width: z.number().int().min(80).max(480).optional(),
	})
	.strict();

export type TableField = z.infer<typeof fieldSchema>;
