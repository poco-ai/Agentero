/**
 * Remote experiments board: task rows with live status, expandable event
 * tails, artifacts, and cancel/retry. Data comes from the local vault
 * mirror (`experiments_list`) refreshed by the host poller; live updates
 * arrive as `experiment:changed` broadcasts carrying full records.
 */

import {
	ChevronsUpDown,
	CircleCheck,
	CircleDashed,
	CirclePause,
	CircleSlash,
	CircleX,
	FlaskConical,
	Loader2,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { commands, type TaskRecordWire } from "@/lib/core/bindings";
import { errorText } from "@/lib/core/error";
import { callApiResult } from "@/lib/core/ipc";
import { logger } from "@/lib/core/logger";
import { notifyError } from "@/lib/core/notify";

/** Status icon + color, matching the background-tasks panel's language. */
function statusIcon(status: string) {
	switch (status) {
		case "running":
			return (
				<Loader2
					className="size-3.5 shrink-0 animate-spin text-primary"
					aria-hidden
				/>
			);
		case "collecting":
			return (
				<Loader2
					className="size-3.5 shrink-0 animate-spin text-muted-foreground"
					aria-hidden
				/>
			);
		case "queued":
			return (
				<CircleDashed
					className="size-3.5 shrink-0 text-muted-foreground"
					aria-hidden
				/>
			);
		case "held":
			return (
				<CirclePause
					className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
					aria-hidden
				/>
			);
		case "succeeded":
			return (
				<CircleCheck
					className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
					aria-hidden
				/>
			);
		case "failed":
			return (
				<CircleX className="size-3.5 shrink-0 text-destructive" aria-hidden />
			);
		case "cancelled":
			return (
				<CircleSlash
					className="size-3.5 shrink-0 text-muted-foreground"
					aria-hidden
				/>
			);
		default:
			return (
				<CircleDashed
					className="size-3.5 shrink-0 text-muted-foreground"
					aria-hidden
				/>
			);
	}
}

function isTerminal(status: string) {
	return (
		status === "succeeded" || status === "failed" || status === "cancelled"
	);
}

/** Coarse elapsed/finished label; times are RFC 3339 strings. */
function timeLabel(record: TaskRecordWire) {
	const timestamps = record.timestamps ?? {};
	const end = timestamps.endedAt ? Date.parse(timestamps.endedAt) : null;
	const start = timestamps.startedAt
		? Date.parse(timestamps.startedAt)
		: Date.parse(record.createdAt);
	if (!Number.isFinite(start)) return null;
	const seconds = Math.max(0, Math.round(((end ?? Date.now()) - start) / 1000));
	if (seconds < 60) return `${seconds}s`;
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
	return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

export interface ExperimentRowProps {
	task: TaskRecordWire;
	vaultPath: string;
	onRetry: (task: TaskRecordWire) => void;
}

export function ExperimentRow({
	task,
	vaultPath,
	onRetry,
}: ExperimentRowProps) {
	const { t } = useTranslation("experiments");
	const [expanded, setExpanded] = useState(false);
	const [lines, setLines] = useState<string[] | null>(null);
	const [cancelling, setCancelling] = useState(false);

	// Load the event tail on first expand; live updates land via the panel's
	// changed subscription which re-renders this row.
	useEffect(() => {
		if (!expanded || lines !== null) return;
		callApiResult(() =>
			commands.experimentsEvents({ vault: vaultPath, id: task.id }),
		)
			.then((events) => {
				const tail = (events ?? [])
					.filter((event) => event.text)
					.slice(-12)
					.map((event) => `${event.text}`);
				setLines(tail);
			})
			.catch((error) => {
				setLines([]);
				logger.warn("experiment events load failed", { error });
			});
	}, [expanded, lines, task.id, vaultPath]);

	const cancel = async () => {
		setCancelling(true);
		try {
			await callApiResult(() =>
				commands.experimentsCancel({ vault: vaultPath, id: task.id }),
			);
		} catch (error) {
			notifyError(errorText(error));
		} finally {
			setCancelling(false);
		}
	};

	return (
		<div className="flex flex-col border-b border-border/60 px-3 py-2.5 last:border-b-0">
			<button
				type="button"
				className="flex min-w-0 items-start gap-2 text-left"
				onClick={() => setExpanded((value) => !value)}
			>
				<span className="mt-0.5">{statusIcon(task.status)}</span>
				<span className="min-w-0 flex-1">
					<span className="flex items-baseline gap-1.5">
						<span className="truncate text-sm font-medium">
							{task.title ?? task.id}
						</span>
						{task.status === "held" && task.statusReason ? (
							<span
								className="truncate text-xs text-amber-600 dark:text-amber-400"
								title={task.statusReason}
							>
								{task.statusReason}
							</span>
						) : null}
					</span>
					<span className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
						<span className="truncate">
							{task.agentLabel || "agent"} ·{" "}
							{task.node.destination || task.node.vaultPath}
						</span>
						{timeLabel(task) ? (
							<span className="shrink-0 tabular-nums">{timeLabel(task)}</span>
						) : null}
					</span>
				</span>
				<ChevronsUpDown
					className="mt-1 size-3.5 shrink-0 text-muted-foreground/70"
					aria-hidden
				/>
			</button>
			{expanded ? (
				<div className="mt-2 flex flex-col gap-2 pl-5.5">
					<div className="flex flex-wrap gap-1.5">
						{!isTerminal(task.status) ? (
							<Button
								variant="outline"
								size="sm"
								disabled={cancelling}
								onClick={() => void cancel()}
							>
								{cancelling ? (
									<Loader2 className="size-3.5 animate-spin" aria-hidden />
								) : null}
								{t("cancel")}
							</Button>
						) : null}
						{task.status === "failed" || task.status === "cancelled" ? (
							<Button variant="outline" size="sm" onClick={() => onRetry(task)}>
								{t("retry")}
							</Button>
						) : null}
					</div>
					{lines === null ? (
						<div className="text-xs text-muted-foreground">…</div>
					) : lines.length > 0 ? (
						<pre className="max-h-44 overflow-auto rounded bg-muted/60 p-2 text-xs leading-relaxed text-muted-foreground">
							{lines.join("\n")}
						</pre>
					) : null}
					{(task.artifacts ?? []).length > 0 ? (
						<div className="flex flex-col gap-0.5 text-xs">
							{(task.artifacts ?? []).slice(0, 6).map((artifact) => (
								<span
									key={artifact}
									className="truncate font-mono text-muted-foreground"
								>
									{artifact}
								</span>
							))}
						</div>
					) : null}
					{task.result?.summary ? (
						<div className="truncate rounded bg-muted/60 px-2 py-1 text-xs text-foreground/80">
							{task.result.summary}
						</div>
					) : null}
				</div>
			) : null}
		</div>
	);
}

/** Status icon re-export for the panel header / empty state. */
export function ExperimentIcon({ className }: { className?: string }) {
	return <FlaskConical className={className ?? "size-4"} aria-hidden />;
}
