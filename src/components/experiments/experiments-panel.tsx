/**
 * Experiments feature panel (singleton `feature-experiments` window).
 *
 * Bootstraps from the local vault mirror, starts the host poller, and keeps
 * rows live through `experiment:changed` broadcasts. Node chips show daemon
 * reachability; the New dialog submits through the host.
 */

import { FlaskConical, Plus, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ExperimentRow } from "@/components/experiments/experiment-row";
import { SubmitDialog } from "@/components/experiments/submit-dialog";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
	commands,
	events,
	type NodeTarget,
	type TaskRecordWire,
} from "@/lib/core/bindings";
import { errorText } from "@/lib/core/error";
import { callApiResult } from "@/lib/core/ipc";
import { logger } from "@/lib/core/logger";
import { notifyError } from "@/lib/core/notify";
import { toSafeDisposer } from "@/lib/core/tauri-events";

export function ExperimentsPanel({ vaultPath }: { vaultPath: string | null }) {
	const { t } = useTranslation(["experiments"]);
	const [tasks, setTasks] = useState<TaskRecordWire[] | null>(null);
	const [nodes, setNodes] = useState<NodeTarget[]>([]);
	const [nodeHealth, setNodeHealth] = useState<Record<string, boolean>>({});
	const [dialogOpen, setDialogOpen] = useState(false);
	const pollingStarted = useRef(false);

	const reload = useCallback(async () => {
		if (!vaultPath) return;
		try {
			const records = await callApiResult(() =>
				commands.experimentsList(vaultPath),
			);
			setTasks(
				[...(records ?? [])].sort((a, b) =>
					b.createdAt.localeCompare(a.createdAt),
				),
			);
		} catch (error) {
			notifyError(errorText(error));
			setTasks([]);
		}
	}, [vaultPath]);

	// Bootstrap: mirror list, node targets, and the host-side poller.
	useEffect(() => {
		if (!vaultPath) return;
		void reload();
		callApiResult(() => commands.experimentsNodes())
			.then((targets) => {
				const list = targets ?? [];
				setNodes(list);
				for (const node of list) {
					callApiResult(() => commands.experimentsNodeStatus(node.sessionId))
						.then((info) => {
							setNodeHealth((prev) => ({
								...prev,
								[node.sessionId]: Boolean(info),
							}));
						})
						.catch(() => {
							setNodeHealth((prev) => ({ ...prev, [node.sessionId]: false }));
						});
				}
			})
			.catch((error) => logger.warn("experiments nodes failed", { error }));
		if (!pollingStarted.current) {
			pollingStarted.current = true;
			commands
				.experimentsStartPolling(vaultPath)
				.then((res) => {
					if (res.status === "error") notifyError(res.error);
				})
				.catch((error) => notifyError(errorText(error)));
		}
	}, [vaultPath, reload]);

	// Live updates: merge changed records into the row list.
	useEffect(() => {
		const dispose = toSafeDisposer(
			events.experimentChanged.listen((event) => {
				const record = event.payload as unknown as TaskRecordWire;
				setTasks((prev) => {
					if (!prev) return prev;
					const next = prev.filter((task) => task.id !== record.id);
					next.unshift(record);
					next.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
					return next;
				});
			}),
		);
		return () => dispose();
	}, []);

	const retry = useCallback(
		(task: TaskRecordWire) => {
			if (!vaultPath || !task.node.destination) return;
			callApiResult(() =>
				commands.experimentsSubmit({
					vault: vaultPath,
					target: task.node.destination,
					prompt: task.spec.prompt,
					title: task.title ?? null,
					agent: task.agentLabel || "opencode",
					gpus: task.spec.resources?.gpus ?? 0,
					gpuMemGb: task.spec.resources?.gpuMemGb ?? 0,
					force: false,
					requestId: crypto.randomUUID(),
				}),
			).catch((error) => notifyError(errorText(error)));
		},
		[vaultPath],
	);

	const empty = useMemo(() => tasks !== null && tasks.length === 0, [tasks]);

	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="flex items-center gap-2 border-b border-border/60 px-3 py-2">
				<span className="text-sm font-medium">{t("experiments:title")}</span>
				<div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
					{nodes.map((node) => (
						<span
							key={node.sessionId}
							className="flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-xs text-muted-foreground"
							title={
								nodeHealth[node.sessionId] === false
									? t("experiments:daemonDown")
									: node.remotePath
							}
						>
							<span
								aria-hidden
								className={`size-1.5 rounded-full ${
									nodeHealth[node.sessionId]
										? "bg-emerald-500"
										: "bg-muted-foreground/40"
								}`}
							/>
							{node.destination || node.remotePath}
						</span>
					))}
				</div>
				<Button
					variant="ghost"
					size="icon"
					onClick={() => void reload()}
					aria-label={t("experiments:events")}
				>
					<RefreshCw className="size-4" aria-hidden />
				</Button>
				<Button size="sm" onClick={() => setDialogOpen(true)}>
					<Plus className="size-4" aria-hidden />
					{t("experiments:new")}
				</Button>
			</div>
			<div className="min-h-0 flex-1 overflow-auto">
				{tasks === null ? (
					<div className="flex flex-col gap-2 p-3">
						<Skeleton className="h-10 w-full" />
						<Skeleton className="h-10 w-full" />
					</div>
				) : empty ? (
					<div className="flex h-full flex-col items-center justify-center gap-1 p-6 text-center">
						<FlaskConical
							className="size-8 text-muted-foreground/50"
							aria-hidden
						/>
						<span className="text-sm text-muted-foreground">
							{t("experiments:empty")}
						</span>
						<span className="text-xs text-muted-foreground/70">
							{nodes.length === 0
								? t("experiments:noNodes")
								: t("experiments:emptyHint")}
						</span>
					</div>
				) : (
					tasks.map((task) => (
						<ExperimentRow
							key={task.id}
							task={task}
							vaultPath={vaultPath ?? ""}
							onRetry={retry}
						/>
					))
				)}
			</div>
			{vaultPath ? (
				<SubmitDialog
					open={dialogOpen}
					onOpenChange={setDialogOpen}
					vaultPath={vaultPath}
					nodes={nodes}
					onSubmitted={() => void reload()}
				/>
			) : null}
		</div>
	);
}
