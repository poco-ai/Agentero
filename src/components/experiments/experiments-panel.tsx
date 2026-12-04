/**
 * Experiments surface: grouped list (Linear-style) and an optional read-only
 * board, both backed by the local vault mirror. Rows open a right-side detail
 * with the live event tail, artifacts and cancel/retry.
 */

import { Columns3, FlaskConical, List, Plus, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ExperimentDetail } from "@/components/experiments/experiment-detail";
import { ExperimentRow } from "@/components/experiments/experiment-row";
import {
	type ExperimentPhase,
	nodeLabel,
	PHASE_ORDER,
	phaseIcon,
	phaseLabelKey,
	phaseOf,
	timeLabel,
} from "@/components/experiments/experiment-status";
import { SubmitDialog } from "@/components/experiments/submit-dialog";
import { PaneHeader } from "@/components/shell/pane-header";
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
import { readJsonStorage, writeStorageRaw } from "@/lib/core/storage";
import { toSafeDisposer } from "@/lib/core/tauri-events";

type BoardView = "list" | "board";

const VIEW_KEY = "agentero-experiments-view";

function initialView(): BoardView {
	const raw = readJsonStorage<unknown>(VIEW_KEY, "list");
	return raw === "board" ? "board" : "list";
}

export function ExperimentsPanel({ vaultPath }: { vaultPath: string | null }) {
	const { t } = useTranslation("experiments");
	const [tasks, setTasks] = useState<TaskRecordWire[] | null>(null);
	const [nodes, setNodes] = useState<NodeTarget[]>([]);
	const [nodeHealth, setNodeHealth] = useState<Record<string, boolean>>({});
	const [dialogOpen, setDialogOpen] = useState(false);
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [view, setView] = useState<BoardView>(initialView);
	const pollingStarted = useRef(false);

	const setBoardView = useCallback((next: BoardView) => {
		setView(next);
		writeStorageRaw(VIEW_KEY, JSON.stringify(next));
	}, []);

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
					requestId: crypto.randomUUID(),
				}),
			).catch((error) => notifyError(errorText(error)));
		},
		[vaultPath],
	);

	const groups = useMemo(() => {
		const buckets = new Map<ExperimentPhase, TaskRecordWire[]>();
		for (const phase of PHASE_ORDER) buckets.set(phase, []);
		for (const task of tasks ?? []) {
			buckets.get(phaseOf(task.status))?.push(task);
		}
		return PHASE_ORDER.map((phase) => ({
			phase,
			items: buckets.get(phase) ?? [],
		}));
	}, [tasks]);

	const selected = useMemo(
		() => (tasks ?? []).find((task) => task.id === selectedId) ?? null,
		[tasks, selectedId],
	);

	const empty = useMemo(() => tasks !== null && tasks.length === 0, [tasks]);

	return (
		<div className="flex h-full min-h-0 flex-col">
			<PaneHeader
				trailing={
					<>
						<div className="flex items-center rounded-md border border-border p-0.5">
							<button
								type="button"
								aria-label={t("view.list")}
								aria-pressed={view === "list"}
								onClick={() => setBoardView("list")}
								className={`rounded p-1 ${view === "list" ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground"}`}
							>
								<List className="size-3.5" aria-hidden />
							</button>
							<button
								type="button"
								aria-label={t("view.board")}
								aria-pressed={view === "board"}
								onClick={() => setBoardView("board")}
								className={`rounded p-1 ${view === "board" ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground"}`}
							>
								<Columns3 className="size-3.5" aria-hidden />
							</button>
						</div>
						<Button
							variant="ghost"
							size="icon"
							onClick={() => void reload()}
							aria-label={t("refresh")}
						>
							<RefreshCw className="size-4" aria-hidden />
						</Button>
						<Button size="sm" onClick={() => setDialogOpen(true)}>
							<Plus className="size-4" aria-hidden />
							{t("new")}
						</Button>
					</>
				}
			>
				<span className="shrink-0 font-medium">{t("title")}</span>
				<div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
					{nodes.map((node) => (
						<span
							key={node.sessionId}
							className="flex shrink-0 items-center gap-1 rounded border border-border px-1.5 py-0.5 text-muted-foreground text-xs"
							title={
								nodeHealth[node.sessionId] === false
									? t("daemonDown")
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
							<span className="max-w-40 truncate">
								{node.destination || node.remotePath}
							</span>
						</span>
					))}
				</div>
			</PaneHeader>
			<div className="flex min-h-0 flex-1">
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
							<span className="text-muted-foreground text-sm">
								{t("empty")}
							</span>
							<span className="text-muted-foreground/70 text-xs">
								{nodes.length === 0 ? t("noNodes") : t("emptyHint")}
							</span>
						</div>
					) : view === "list" ? (
						<div>
							{groups
								.filter((group) => group.items.length > 0)
								.map((group) => (
									<section key={group.phase}>
										<div className="sticky top-0 z-10 flex items-center gap-1.5 border-b border-border/50 bg-background/95 px-3 py-1.5 backdrop-blur">
											{phaseIcon(group.phase)}
											<span className="font-medium text-muted-foreground text-xs">
												{t(phaseLabelKey(group.phase))}
											</span>
											<span className="text-muted-foreground/60 text-xs tabular-nums">
												{group.items.length}
											</span>
										</div>
										{group.items.map((task) => (
											<ExperimentRow
												key={task.id}
												task={task}
												selected={task.id === selectedId}
												onSelect={(next) =>
													setSelectedId((prev) =>
														prev === next.id ? null : next.id,
													)
												}
											/>
										))}
									</section>
								))}
						</div>
					) : (
						<div className="flex h-full gap-2 overflow-x-auto p-3">
							{groups.map((group) => (
								<section
									key={group.phase}
									className="flex w-60 shrink-0 flex-col gap-1.5"
								>
									<div className="flex items-center gap-1.5 px-1">
										{phaseIcon(group.phase)}
										<span className="font-medium text-muted-foreground text-xs">
											{t(phaseLabelKey(group.phase))}
										</span>
										<span className="text-muted-foreground/60 text-xs tabular-nums">
											{group.items.length}
										</span>
									</div>
									<div className="flex flex-col gap-1.5">
										{group.items.map((task) => (
											<button
												key={task.id}
												type="button"
												onClick={() =>
													setSelectedId((prev) =>
														prev === task.id ? null : task.id,
													)
												}
												className={`flex flex-col gap-1 rounded-md border border-border/70 bg-card p-2 text-left transition-colors hover:bg-muted/50 ${
													task.id === selectedId ? "ring-1 ring-primary/50" : ""
												}`}
											>
												<span className="line-clamp-2 font-medium text-sm">
													{task.title ?? task.id}
												</span>
												<span className="flex items-center gap-1 text-muted-foreground text-xs">
													<span className="truncate">{nodeLabel(task)}</span>
													{timeLabel(task) ? (
														<span className="ml-auto shrink-0 tabular-nums">
															{timeLabel(task)}
														</span>
													) : null}
												</span>
											</button>
										))}
									</div>
								</section>
							))}
						</div>
					)}
				</div>
				{vaultPath && selected ? (
					<ExperimentDetail
						key={selected.id}
						task={selected}
						vaultPath={vaultPath}
						nodes={nodes}
						onRetry={retry}
						onClose={() => setSelectedId(null)}
					/>
				) : null}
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
