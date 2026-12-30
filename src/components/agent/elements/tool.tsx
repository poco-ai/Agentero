import { CircleX, Wrench } from "lucide-react";
import { memo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { CodeBlock } from "@/components/agent/rendering/code-block";
import { Spinner } from "@/components/ui/spinner";
import {
	TraceCollapsible,
	TraceCollapsibleContent,
	TraceCollapsibleTrigger,
	TraceDescription,
	TraceIcon,
	TraceLine,
	TraceTitle,
} from "@/components/ui/trace";
import type { ToolUiState } from "@/lib/agent/chat-state";

const statusLabelKeys = {
	pending: "tool.status.pending",
	in_progress: "tool.status.running",
	completed: "tool.status.completed",
	failed: "tool.status.error",
} as const;

// Keep serialization below the disclosure so large results cost nothing until inspected.
const ToolDetails = memo(function ToolDetails({ tool }: { tool: ToolUiState }) {
	const { t } = useTranslation("aiElements");
	return (
		<>
			{(["input", "output"] as const).map((key) => {
				const value = tool[key];
				if (value == null || value === "") return null;
				return (
					<div key={key} className="min-w-0 space-y-1">
						<h4 className="text-muted-foreground text-xs">
							{t(
								key === "input"
									? "tool.parameters"
									: tool.status === "failed"
										? "tool.error"
										: "tool.result",
							)}
						</h4>
						<CodeBlock
							code={
								typeof value === "string"
									? value
									: JSON.stringify(value, null, 2)
							}
							language={typeof value === "string" ? "text" : "json"}
						/>
					</div>
				);
			})}
		</>
	);
});

export function Tool({
	tool,
	open,
	onOpenChange,
	children,
}: {
	tool: ToolUiState;
	open: boolean;
	onOpenChange: (next: boolean) => void;
	children?: ReactNode;
}) {
	const { t } = useTranslation(["aiElements", "agent"]);
	const failed = tool.status === "failed";
	const line = (
		<TraceLine
			status={
				failed
					? "error"
					: tool.status === "in_progress"
						? "running"
						: tool.status === "pending"
							? "pending"
							: undefined
			}
		>
			<TraceIcon>
				{failed ? (
					<CircleX />
				) : tool.status === "in_progress" ? (
					<Spinner className="motion-reduce:animate-none" />
				) : (
					<Wrench />
				)}
			</TraceIcon>
			<TraceTitle className="text-[13px]" title={tool.title}>
				{tool.title || t("agent:tool.defaultTitle")}
			</TraceTitle>
			<TraceDescription
				aria-live="polite"
				className={failed ? "text-xs text-destructive" : "sr-only"}
			>
				{t(statusLabelKeys[tool.status])}
			</TraceDescription>
		</TraceLine>
	);
	if (
		!children &&
		tool.input == null &&
		(tool.output == null || tool.output === "")
	)
		return line;
	return (
		<TraceCollapsible open={open} onOpenChange={onOpenChange}>
			<TraceCollapsibleTrigger className="py-1">{line}</TraceCollapsibleTrigger>
			<TraceCollapsibleContent className="space-y-2 text-foreground">
				{children ?? <ToolDetails tool={tool} />}
			</TraceCollapsibleContent>
		</TraceCollapsible>
	);
}
