import type { LucideIcon } from "lucide-react";
import { Bot, ChartNoAxesColumn, Folder, Gauge, Plug } from "lucide-react";

/**
 * Section catalog for the Agent work-status rail. Order is the render order
 * and the order of the section menu; new sections only need an id, a label
 * key in the `agent` namespace, and an icon.
 */
export const WORK_STATUS_SECTIONS = [
	{ id: "usage", labelKey: "workStatus.section.usage", icon: Gauge },
	{ id: "project", labelKey: "workStatus.section.project", icon: Folder },
	{
		id: "turns",
		labelKey: "workStatus.section.turns",
		icon: ChartNoAxesColumn,
	},
	{ id: "subagents", labelKey: "workStatus.section.subagents", icon: Bot },
	{ id: "mcp", labelKey: "workStatus.section.mcp", icon: Plug },
] as const satisfies ReadonlyArray<{
	id: string;
	labelKey: string;
	icon: LucideIcon;
}>;

export type WorkStatusSection = (typeof WORK_STATUS_SECTIONS)[number];

export type WorkStatusSectionId = WorkStatusSection["id"];

export const WORK_STATUS_SECTION_IDS: readonly WorkStatusSectionId[] =
	WORK_STATUS_SECTIONS.map((section) => section.id);

export function isWorkStatusSectionId(
	value: unknown,
): value is WorkStatusSectionId {
	return (WORK_STATUS_SECTION_IDS as readonly unknown[]).includes(value);
}
