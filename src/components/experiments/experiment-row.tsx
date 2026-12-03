/** One compact experiment row for the grouped list. */

import { useTranslation } from "react-i18next";
import {
	nodeLabel,
	phaseLabelKey,
	phaseOf,
	timeLabel,
} from "@/components/experiments/experiment-status";
import type { TaskRecordWire } from "@/lib/core/bindings";

export interface ExperimentRowProps {
	task: TaskRecordWire;
	selected: boolean;
	onSelect: (task: TaskRecordWire) => void;
}

export function ExperimentRow({
	task,
	selected,
	onSelect,
}: ExperimentRowProps) {
	const { t } = useTranslation("experiments");
	return (
		<button
			type="button"
			onClick={() => onSelect(task)}
			className={`flex w-full items-center gap-2 border-b border-border/40 px-3 py-2 text-left last:border-b-0 hover:bg-muted/50 ${
				selected ? "bg-muted/70" : ""
			}`}
		>
			<span className="min-w-0 flex-1">
				<span className="block truncate font-medium text-sm">
					{task.title ?? task.id}
				</span>
				<span className="block truncate text-muted-foreground text-xs">
					{nodeLabel(task)}
				</span>
			</span>
			{timeLabel(task) ? (
				<span className="shrink-0 text-muted-foreground text-xs tabular-nums">
					{timeLabel(task)}
				</span>
			) : null}
			<span className="sr-only">{t(phaseLabelKey(phaseOf(task.status)))}</span>
		</button>
	);
}
