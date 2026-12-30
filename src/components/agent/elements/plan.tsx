import { Check, Circle, ListChecks } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Spinner } from "@/components/ui/spinner";
import {
	Trace,
	TraceCollapsible,
	TraceCollapsibleContent,
	TraceCollapsibleTrigger,
	TraceDescription,
	TraceIcon,
	TraceLine,
	TraceTitle,
} from "@/components/ui/trace";
import type { AgentPlanEntry } from "@/lib/agent/api";
import { cn } from "@/lib/core/utils";

export function Plan({
	entries,
	streaming,
	open,
	onOpenChange,
}: {
	entries: AgentPlanEntry[];
	streaming: boolean;
	open: boolean;
	onOpenChange: (next: boolean) => void;
}) {
	const { t } = useTranslation(["agent", "aiElements"]);
	const completed = entries.filter(
		(entry) => entry.status === "completed",
	).length;
	if (!entries.length) return null;
	return (
		<Trace>
			<TraceCollapsible open={open} onOpenChange={onOpenChange}>
				<TraceCollapsibleTrigger className="py-1">
					<TraceLine>
						<TraceIcon>
							<ListChecks />
						</TraceIcon>
						<TraceTitle className="font-medium text-foreground">
							{t("plan.title")}
						</TraceTitle>
						<TraceDescription className="text-xs">
							{t("plan.steps", { completed, total: entries.length })}
						</TraceDescription>
					</TraceLine>
				</TraceCollapsibleTrigger>
				<TraceCollapsibleContent>
					<ol className="space-y-2">
						{entries.map((entry) => {
							const status =
								entry.status === "completed" || entry.status === "in_progress"
									? entry.status
									: "pending";
							const running = streaming && status === "in_progress";
							return (
								<li
									key={`${entry.priority}:${entry.content}`}
									data-slot="plan-step"
								>
									<TraceLine
										status={running ? "running" : undefined}
										className="items-start"
									>
										<TraceIcon className="mt-0.5">
											{status === "completed" ? (
												<Check />
											) : running ? (
												<Spinner className="motion-reduce:animate-none" />
											) : (
												<Circle className="size-2.5" />
											)}
										</TraceIcon>
										<span className="sr-only">
											{t(`aiElements:plan.status.${status}`)}
										</span>
										<TraceTitle
											className={cn(
												"overflow-visible whitespace-normal wrap-anywhere",
												running && "text-foreground",
											)}
										>
											{entry.content}
										</TraceTitle>
									</TraceLine>
								</li>
							);
						})}
					</ol>
				</TraceCollapsibleContent>
			</TraceCollapsible>
		</Trace>
	);
}
