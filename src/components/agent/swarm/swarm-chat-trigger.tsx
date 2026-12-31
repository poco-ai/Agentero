import { Button } from "@/components/ui/button";
/**
 * Inline text-only Swarm trigger (`SwarmChatTrigger`) rendered right at the
 * bottom of the conversation reply inside `ChatTranscript`, styled to match
 * Agentero's quiet `Trace` / `TraceLine` typography with zero orb or theme
 * color chrome.
 */

import { ChevronRight } from "lucide-react";
import { memo, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { countSwarmTaskProgress } from "@/components/agent/swarm/swarm-primitives";
import {
	Trace,
	TraceDescription,
	TraceIcon,
	TraceLine,
	TraceTitle,
} from "@/components/ui/trace";
import type { SwarmSnapshot } from "@/lib/agent/swarm-types";
import { cn } from "@/lib/core/utils";

export type SwarmChatTriggerProps = {
	swarm: SwarmSnapshot;
	isOpen: boolean;
	onToggle: () => void;
	className?: string;
};

export const SwarmChatTrigger = memo(function SwarmChatTrigger({
	swarm,
	isOpen,
	onToggle,
	className,
}: SwarmChatTriggerProps) {
	const { t } = useTranslation("agent");
	const progress = useMemo(() => countSwarmTaskProgress(swarm), [swarm]);

	const title = swarm.title.trim() || swarm.goal.trim();
	const isRunning = swarm.status === "running";
	const isFailed = swarm.status === "failed";
	const progressLabel =
		progress.total > 0 ? `${progress.done}/${progress.total}` : null;
	const metaParts = [title, progressLabel].filter(Boolean);

	return (
		<Trace className={cn("not-prose pt-1", className)}>
			<Button
				variant="ghost"
				size="xs"
				type="button"
				aria-expanded={isOpen}
				data-swarm-chat-trigger
				onClick={onToggle}
				className="group/swarm-trigger h-auto px-0 flex w-fit max-w-full min-w-0 cursor-pointer items-center rounded-md py-1 text-left outline-none focus-visible:ring-1 focus-visible:ring-ring"
			>
				<TraceLine
					status={isRunning ? "running" : isFailed ? "error" : undefined}
				>
					<TraceTitle className="font-medium text-xs">
						{isOpen ? t("swarm.hideUi") : t("swarm.openUi")}
					</TraceTitle>
					{metaParts.length > 0 ? (
						<TraceDescription className="min-w-0 max-w-64 truncate text-xs">
							{metaParts.join(" · ")}
						</TraceDescription>
					) : null}
					<TraceIcon className="text-muted-foreground/70 transition-transform duration-150 group-hover/swarm-trigger:translate-x-0.5 motion-reduce:transition-none">
						<ChevronRight
							className={cn(
								"size-3.5 transition-transform duration-150 motion-reduce:transition-none",
								isOpen && "rotate-180",
							)}
						/>
					</TraceIcon>
				</TraceLine>
			</Button>
		</Trace>
	);
});
