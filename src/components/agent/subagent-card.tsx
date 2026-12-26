/**
 * Subagent display components styled with Apple-design surfaces & motion:
 *  - `SubagentToolCard`: inset hairline surface card (`apple-surface-card`),
 *    single ambient lifecycle indicator (`motion-22`), smooth grid-row reveal
 *    (`motion-12`), and concentric inner report blocks (`design-1`).
 *  - `SessionSubagentsPopover`: frosted glass popover (`apple-glass-popover`).
 */

import {
	Bot,
	ChevronRight,
	CircleCheck,
	CircleX,
	ExternalLink,
} from "lucide-react";
import { memo, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import type { ChatLine, ToolUiState } from "@/lib/agent/chat-state";
import { cn } from "@/lib/core/utils";

/** Single ambient lifecycle dot/icon (motion-22) so status reads cleanly at a glance. */
function SubagentStatusIndicator({
	status,
}: {
	status: ToolUiState["status"];
}) {
	switch (status) {
		case "completed":
			return <CircleCheck className="size-3.5 shrink-0 text-success" />;
		case "failed":
			return <CircleX className="size-3.5 shrink-0 text-destructive" />;
		default:
			return (
				<span className="relative flex size-3.5 shrink-0 items-center justify-center">
					<span className="absolute size-2.5 animate-ping rounded-full bg-brand/35 motion-reduce:hidden" />
					<span className="relative size-2 rounded-full bg-brand" />
				</span>
			);
	}
}

function summarizeOutput(output: unknown): string | null {
	if (output == null) return null;
	if (typeof output === "string") return output.trim() || null;
	if (typeof output === "object") {
		const obj = output as Record<string, unknown>;
		for (const key of [
			"result",
			"content",
			"summary",
			"text",
			"message",
			"output",
		]) {
			if (typeof obj[key] === "string" && obj[key].trim()) {
				return (obj[key] as string).trim();
			}
		}
		try {
			return JSON.stringify(output, null, 2);
		} catch {
			return null;
		}
	}
	return String(output);
}

function extractTaskPrompt(tool: ToolUiState): string | null {
	if (tool.input && typeof tool.input === "object") {
		const obj = tool.input as Record<string, unknown>;
		for (const key of ["prompt", "Prompt", "task", "description"]) {
			if (typeof obj[key] === "string" && obj[key].trim()) {
				return (obj[key] as string).trim();
			}
		}
	}
	return tool.subagent?.description?.trim() || null;
}

export const SubagentToolCard = memo(function SubagentToolCard({
	tool,
	onOpenChildSession,
}: {
	tool: ToolUiState;
	onOpenChildSession?: (childSessionId: string, label: string) => void;
}) {
	const { t } = useTranslation("agent");
	const [open, setOpen] = useState(false);
	const subagent = tool.subagent;
	const label =
		subagent?.description?.trim() || tool.title?.trim() || t("subagents.task");
	const agentType = subagent?.agentType?.trim() || null;
	const childSessionId = subagent?.childSessionId?.trim() || null;
	const promptText = useMemo(() => extractTaskPrompt(tool), [tool]);
	const reportText = useMemo(() => summarizeOutput(tool.output), [tool.output]);
	const hasBody = Boolean(promptText || reportText);

	return (
		<div className="apple-surface-card my-1.5 overflow-hidden rounded-(--radius-card) transition-shadow duration-(--motion-duration-fast)">
			<div className="flex items-center gap-2 px-3 py-2">
				<button
					type="button"
					disabled={!hasBody}
					aria-expanded={open}
					onClick={() => hasBody && setOpen((prev) => !prev)}
					className="apple-press flex min-w-0 flex-1 items-center gap-2 rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/45"
				>
					<ChevronRight
						className={cn(
							"size-3.5 shrink-0 text-muted-foreground/80 transition-transform duration-(--motion-duration-fast) ease-(--motion-ease-out) motion-reduce:transition-none",
							open && "rotate-90",
							!hasBody && "opacity-35",
						)}
					/>
					<SubagentStatusIndicator status={tool.status} />
					<span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-foreground/[0.06] px-2 py-0.5 text-caption font-medium text-foreground/85">
						<Bot className="size-3 text-muted-foreground" />
						<span>{agentType ?? t("subagents.badge")}</span>
					</span>
					<span className="min-w-0 flex-1 truncate text-xs font-medium tracking-[-0.004em] text-foreground">
						{label}
					</span>
					{subagent?.background ? (
						<span className="shrink-0 rounded-full bg-brand/12 px-2 py-0.5 text-caption font-medium text-brand">
							{t("subagents.background")}
						</span>
					) : null}
				</button>
				{childSessionId && onOpenChildSession ? (
					<Tooltip>
						<TooltipTrigger asChild>
							<button
								type="button"
								aria-label={t("subagents.openSession")}
								onClick={(e) => {
									e.stopPropagation();
									onOpenChildSession(childSessionId, label);
								}}
								className="apple-press flex size-6 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"
							>
								<ExternalLink className="size-3.5" />
							</button>
						</TooltipTrigger>
						<TooltipContent side="top" className="text-xs">
							{t("subagents.openSession")}
						</TooltipContent>
					</Tooltip>
				) : null}
			</div>

			{/* Choreographed smooth height reveal (motion-12) */}
			{hasBody ? (
				<div
					className={cn(
						"grid transition-[grid-template-rows,opacity] duration-(--motion-duration-normal) ease-(--motion-ease-out) motion-reduce:transition-none",
						open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
					)}
				>
					<div className="overflow-hidden">
						<div className="space-y-2.5 border-(--hairline) border-t bg-foreground/[0.02] px-3 py-2.5 text-xs">
							{promptText ? (
								<div className="space-y-1">
									<div className="text-caption font-medium tracking-[0.01em] text-muted-foreground">
										{t("subagents.prompt")}
									</div>
									<div className="max-h-32 overflow-y-auto whitespace-pre-wrap rounded-lg bg-background/80 p-2.5 font-mono text-caption text-foreground/85 ring-1 ring-inset ring-(--hairline-ring)">
										{promptText}
									</div>
								</div>
							) : null}
							{reportText ? (
								<div className="space-y-1">
									<div className="text-caption font-medium tracking-[0.01em] text-muted-foreground">
										{t("subagents.report")}
									</div>
									<div className="max-h-48 overflow-y-auto whitespace-pre-wrap rounded-lg bg-background/80 p-2.5 text-xs leading-relaxed text-foreground/90 ring-1 ring-inset ring-(--hairline-ring)">
										{reportText}
									</div>
								</div>
							) : null}
						</div>
					</div>
				</div>
			) : null}
		</div>
	);
});

/** Collect all subagent tool calls across a conversation transcript. */
export function collectSubagentsFromLines(lines: ChatLine[]): ToolUiState[] {
	const result: ToolUiState[] = [];
	const seen = new Set<string>();
	for (const line of lines) {
		if (line.kind !== "agent") continue;
		for (const part of line.parts) {
			if (
				part.type === "tool" &&
				part.tool.subagent &&
				!seen.has(part.tool.id)
			) {
				seen.add(part.tool.id);
				result.push(part.tool);
			}
		}
	}
	return result;
}

export const SessionSubagentsPopover = memo(function SessionSubagentsPopover({
	lines,
	onOpenChildSession,
}: {
	lines: ChatLine[];
	onOpenChildSession?: (childSessionId: string, label: string) => void;
}) {
	const { t } = useTranslation("agent");
	const subagents = useMemo(() => collectSubagentsFromLines(lines), [lines]);
	if (subagents.length === 0) return null;

	const runningCount = subagents.filter(
		(s) => s.status === "pending" || s.status === "in_progress",
	).length;
	const doneCount = subagents.filter((s) => s.status === "completed").length;

	return (
		<Popover>
			<Tooltip>
				<TooltipTrigger asChild>
					<PopoverTrigger asChild>
						<button
							type="button"
							className={cn(
								"apple-press inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium outline-none",
								runningCount > 0
									? "bg-brand/12 text-brand hover:bg-brand/18"
									: "text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground",
							)}
						>
							{runningCount > 0 ? (
								<span className="relative flex size-2.5 items-center justify-center">
									<span className="absolute size-2.5 animate-ping rounded-full bg-brand/40 motion-reduce:hidden" />
									<span className="relative size-1.5 rounded-full bg-brand" />
								</span>
							) : (
								<Bot className="size-3.5" />
							)}
							<span className="tabular-nums">
								{runningCount > 0
									? `${runningCount}/${subagents.length}`
									: `${doneCount}/${subagents.length}`}
							</span>
						</button>
					</PopoverTrigger>
				</TooltipTrigger>
				<TooltipContent side="bottom" className="text-xs">
					{t("subagents.title")} ({doneCount}/{subagents.length})
				</TooltipContent>
			</Tooltip>
			<PopoverContent
				align="end"
				sideOffset={8}
				className="apple-glass-popover w-84 space-y-2.5 rounded-(--radius-card) border-0 p-3.5"
			>
				<div className="flex items-center justify-between px-0.5">
					<span className="flex items-center gap-1.5 text-sm font-medium tracking-[-0.008em] text-foreground">
						<Bot className="size-3.5 text-muted-foreground" />
						<span>{t("subagents.title")}</span>
					</span>
					<span className="rounded-full bg-foreground/[0.06] px-2 py-0.5 text-caption font-medium tabular-nums text-muted-foreground">
						{doneCount}/{subagents.length}
					</span>
				</div>
				<div className="max-h-72 space-y-1.5 overflow-y-auto">
					{subagents.map((sub) => {
						const label =
							sub.subagent?.description?.trim() ||
							sub.title?.trim() ||
							t("subagents.task");
						const childId = sub.subagent?.childSessionId?.trim();
						return (
							<div
								key={sub.id}
								className="flex items-start gap-2 rounded-lg bg-foreground/[0.035] px-2.5 py-2 ring-1 ring-inset ring-(--hairline-ring) transition-colors hover:bg-foreground/[0.06]"
							>
								<div className="mt-0.5">
									<SubagentStatusIndicator status={sub.status} />
								</div>
								<div className="min-w-0 flex-1">
									<div className="flex items-center gap-1.5">
										{sub.subagent?.agentType ? (
											<span className="rounded-full bg-foreground/[0.07] px-1.5 py-0.5 text-caption font-medium text-muted-foreground">
												{sub.subagent.agentType}
											</span>
										) : null}
										<span className="truncate text-xs font-medium text-foreground">
											{label}
										</span>
									</div>
								</div>
								{childId && onOpenChildSession ? (
									<button
										type="button"
										aria-label={t("subagents.openSession")}
										onClick={() => onOpenChildSession(childId, label)}
										className="apple-press flex size-6 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-background/80 hover:text-foreground"
									>
										<ExternalLink className="size-3.5" />
									</button>
								) : null}
							</div>
						);
					})}
				</div>
			</PopoverContent>
		</Popover>
	);
});
