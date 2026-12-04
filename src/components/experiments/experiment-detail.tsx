/** Right-side detail for one experiment: prompt, live event tail, artifacts. */

import { FileText, Loader2, Server, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentLogo } from "@/components/agent/agent-logo";
import {
	isTerminalPhase,
	phaseIcon,
	phaseLabelKey,
	phaseOf,
	timeLabel,
} from "@/components/experiments/experiment-status";
import { Button } from "@/components/ui/button";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import {
	commands,
	type NodeTarget,
	type TaskRecordWire,
} from "@/lib/core/bindings";
import { errorText } from "@/lib/core/error";
import { callApiResult } from "@/lib/core/ipc";
import { logger } from "@/lib/core/logger";
import { notifyError } from "@/lib/core/notify";
import { joinVaultPath } from "@/lib/vault";
import { openPath } from "@/lib/workspace/actions";

export function ExperimentDetail({
	task,
	vaultPath,
	nodes,
	onRetry,
	onClose,
}: {
	task: TaskRecordWire;
	vaultPath: string;
	nodes: NodeTarget[];
	onRetry: (task: TaskRecordWire) => void;
	onClose: () => void;
}) {
	const { t } = useTranslation(["experiments", "common"]);
	const [lines, setLines] = useState<string[] | null>(null);
	const [cancelling, setCancelling] = useState(false);

	// Artifacts live in the node's vault. Prefer the live remote session (the
	// board is local); fall back to the local mirror when it has the file.
	const remoteSessionId = nodes.find(
		(node) =>
			node.destination === task.node.destination &&
			node.remotePath === task.node.vaultPath,
	)?.sessionId;

	const artifactPath = (artifact: string) => {
		const rel = artifact.replace(/^\/+/, "");
		return remoteSessionId
			? `remote:${remoteSessionId}/${rel}`
			: joinVaultPath(vaultPath, rel);
	};

	useEffect(() => {
		setLines(null);
		let cancelled = false;
		callApiResult(() =>
			commands.experimentsEvents({ vault: vaultPath, id: task.id }),
		)
			.then((events) => {
				if (cancelled) return;
				setLines(
					(events ?? [])
						.filter((event) => event.text)
						.slice(-40)
						.map((event) => `${event.text}`),
				);
			})
			.catch((error) => {
				if (cancelled) return;
				setLines([]);
				logger.warn("experiment events load failed", { error });
			});
		return () => {
			cancelled = true;
		};
	}, [task.id, vaultPath]);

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
		<aside className="flex h-full w-80 shrink-0 flex-col border-border/60 border-l">
			<div className="flex items-center gap-2 border-b border-border/60 px-3 py-2">
				<span title={t(phaseLabelKey(phaseOf(task.status)))}>
					{phaseIcon(phaseOf(task.status))}
				</span>
				<span className="sr-only">
					{t(phaseLabelKey(phaseOf(task.status)))}
				</span>
				<span className="min-w-0 flex-1 truncate font-medium text-sm">
					{task.title ?? task.id}
				</span>
				<Tooltip>
					<TooltipTrigger asChild>
						<span className="flex shrink-0 items-center">
							<AgentLogo
								template={task.agentLabel || "opencode"}
								plain
								iconClassName="size-3.5"
							/>
						</span>
					</TooltipTrigger>
					<TooltipContent>{task.agentLabel || "opencode"}</TooltipContent>
				</Tooltip>
				<Tooltip>
					<TooltipTrigger asChild>
						<span className="flex min-w-0 max-w-24 shrink items-center gap-1 text-muted-foreground text-xs">
							<Server className="size-3.5 shrink-0" aria-hidden />
							<span className="truncate">
								{task.node.destination || task.node.vaultPath}
							</span>
						</span>
					</TooltipTrigger>
					<TooltipContent>
						{task.node.destination}
						{task.node.vaultPath ? ` · ${task.node.vaultPath}` : ""}
					</TooltipContent>
				</Tooltip>
				{timeLabel(task) ? (
					<span className="shrink-0 text-muted-foreground text-xs tabular-nums">
						{timeLabel(task)}
					</span>
				) : null}
				<Button
					variant="ghost"
					size="icon"
					aria-label={t("common:close")}
					onClick={onClose}
				>
					<X className="size-4" aria-hidden />
				</Button>
			</div>

			<div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-3 text-sm">
				<div className="flex flex-wrap gap-1.5">
					{!isTerminalPhase(phaseOf(task.status)) ? (
						<Button
							variant="outline"
							size="sm"
							disabled={cancelling}
							onClick={() => void cancel()}
						>
							{cancelling ? (
								<Loader2 className="size-3.5 animate-spin" aria-hidden />
							) : null}
							{t("experiments:cancel")}
						</Button>
					) : null}
					{task.status === "failed" || task.status === "cancelled" ? (
						<Button variant="outline" size="sm" onClick={() => onRetry(task)}>
							{t("experiments:retry")}
						</Button>
					) : null}
				</div>

				<section className="flex flex-col gap-1">
					<span className="font-medium text-muted-foreground text-xs">
						{t("experiments:prompt")}
					</span>
					<pre className="whitespace-pre-wrap break-words rounded bg-muted/50 p-2 text-xs leading-relaxed">
						{task.spec.prompt}
					</pre>
				</section>

				<section className="flex flex-col gap-1">
					<span className="font-medium text-muted-foreground text-xs">
						{t("experiments:events")}
					</span>
					{lines === null ? (
						<span className="text-muted-foreground text-xs">…</span>
					) : lines.length > 0 ? (
						<pre className="max-h-56 overflow-auto rounded bg-muted/50 p-2 text-xs leading-relaxed text-muted-foreground">
							{lines.join("\n")}
						</pre>
					) : (
						<span className="text-muted-foreground text-xs">
							{t("experiments:noEvents")}
						</span>
					)}
				</section>

				{(task.artifacts ?? []).length > 0 ? (
					<section className="flex flex-col gap-1">
						<span className="font-medium text-muted-foreground text-xs">
							{t("experiments:artifacts")}
						</span>
						{(task.artifacts ?? []).map((artifact) => (
							<button
								key={artifact}
								type="button"
								onClick={() => openPath(artifactPath(artifact))}
								className="flex min-w-0 items-center gap-1.5 rounded px-1 py-0.5 text-left text-muted-foreground text-xs hover:bg-muted hover:text-foreground"
								title={artifact}
							>
								<FileText className="size-3.5 shrink-0" aria-hidden />
								<span className="truncate">
									{artifact.split("/").pop() ?? artifact}
								</span>
							</button>
						))}
					</section>
				) : null}

				{task.result?.summary ? (
					<section className="flex flex-col gap-1">
						<span className="font-medium text-muted-foreground text-xs">
							{t("experiments:result")}
						</span>
						<p className="rounded bg-muted/50 p-2 text-xs">
							{task.result.summary}
						</p>
					</section>
				) : null}
			</div>
		</aside>
	);
}
