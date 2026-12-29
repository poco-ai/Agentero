import { CircleX, Terminal } from "lucide-react";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import {
	CodeBlock,
	CodeBlockActions,
	CodeBlockContent,
	CodeBlockCopyButton,
	CodeBlockFooter,
} from "@/components/ui/code-block";
import {
	Trace,
	TraceCollapsible,
	TraceCollapsibleContent,
	TraceCollapsibleTrigger,
	TraceIcon,
	TraceLine,
	TraceTitle,
} from "@/components/ui/trace";
import type { ToolUiState } from "@/lib/agent/chat-state";
import { type TerminalToolData, toolFailed } from "@/lib/agent/terminal-tool";
import { cn } from "@/lib/core/utils";

/** Terminal pattern composed from upstream primitives; ACP remains in business code. */
export function TerminalTool({
	data,
	tool,
	open,
	onOpenChange,
	compact,
}: {
	data: TerminalToolData;
	tool: ToolUiState;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	compact: boolean;
}) {
	const { t } = useTranslation("aiElements");
	const failed = toolFailed(tool, data);
	const running = tool.status === "pending" || tool.status === "in_progress";
	const status = failed ? "error" : running ? "running" : undefined;
	const receivedOutput = useRef(false);
	useEffect(() => {
		if (!running || !data.output || receivedOutput.current) return;
		receivedOutput.current = true;
		// Persist the initial reveal in lifted state across completion and
		// virtual row remounts, while respecting a previously closed row.
		if (open) onOpenChange(true);
	}, [running, data.output, open, onOpenChange]);
	return (
		<Trace className={cn("not-prose", !compact && "mb-1.5")}>
			<TraceCollapsible open={open} onOpenChange={onOpenChange}>
				<TraceCollapsibleTrigger
					className={compact ? "px-2 py-1.5" : undefined}
				>
					<TraceLine status={status}>
						<TraceIcon>{failed ? <CircleX /> : <Terminal />}</TraceIcon>
						<TraceTitle className="font-mono text-xs">
							{data.command}
						</TraceTitle>
						<span className="sr-only" aria-live="polite">
							{t(
								failed
									? "tool.status.error"
									: running
										? "tool.status.running"
										: "tool.status.completed",
							)}
						</span>
					</TraceLine>
				</TraceCollapsibleTrigger>
				<TraceCollapsibleContent
					className={cn("space-y-1.5", compact && "px-2 py-2")}
				>
					{data.cwd ? (
						<p className="break-all font-mono text-muted-foreground text-xs">
							{data.cwd}
						</p>
					) : null}
					<CodeBlock size="sm" variant={failed ? "destructive" : "default"}>
						<CodeBlockActions>
							<CodeBlockCopyButton
								value={[data.command, data.output].filter(Boolean).join("\n")}
							/>
						</CodeBlockActions>
						<CodeBlockContent wrap className="max-h-64 data-wrap:wrap-anywhere">
							<span className="text-foreground">{data.command}</span>
							{data.output ? (
								<span className={failed ? undefined : "text-muted-foreground"}>
									{data.output}
								</span>
							) : null}
						</CodeBlockContent>
						{data.exitCode !== undefined ? (
							<CodeBlockFooter
								className={cn("tabular-nums", failed && "text-destructive")}
							>
								{t("tool.exitCode", { code: data.exitCode })}
							</CodeBlockFooter>
						) : null}
					</CodeBlock>
					{data.metadata ? (
						<CodeBlock size="sm">
							<CodeBlockContent wrap className="max-h-32">
								{JSON.stringify(data.metadata, null, 2)}
							</CodeBlockContent>
						</CodeBlock>
					) : null}
				</TraceCollapsibleContent>
			</TraceCollapsible>
		</Trace>
	);
}
