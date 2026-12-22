/**
 * Right-hand ELN + Curve + Live Log drawer for a selected Run inside CampaignView.
 */

import {
	Check,
	GitBranch,
	Play,
	RefreshCw,
	Square,
	Terminal,
	X,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { commands, type MetricPoint } from "@/generated/bindings";
import { useLabStore } from "@/hooks/use-lab-store";
import { errorText } from "@/lib/core/error";
import { cn } from "@/lib/core/utils";
import type { LabMachine, LabRun } from "@/lib/experiments/lab-store";
import { callCommand } from "@/lib/platform/ipc";
import { notifyError } from "@/lib/platform/notify";
import { LiveMetricsChart } from "./mini-charts";

type DrawerTab = "summary" | "curves" | "logs";

export function RunDetailDrawer({
	vaultPath,
	campaignId,
	run,
	machine,
	metrics,
	onClose,
}: {
	vaultPath: string;
	campaignId: string;
	run: LabRun;
	machine?: LabMachine;
	metrics: MetricPoint[];
	onClose: () => void;
}) {
	const { t } = useTranslation("experiments");
	const startRun = useLabStore((s) => s.startRun);
	const cancelRun = useLabStore((s) => s.cancelRun);
	const decideRun = useLabStore((s) => s.decideRun);
	const loadRunMetrics = useLabStore((s) => s.loadRunMetrics);

	const [tab, setTab] = useState<DrawerTab>("summary");
	const [logs, setLogs] = useState<string>("");
	const [logsLoading, setLogsLoading] = useState(false);
	const [busy, setBusy] = useState(false);

	const fetchLogs = useCallback(async () => {
		if (!run.remoteRunDir) return;
		setLogsLoading(true);
		try {
			const text = await callCommand(() =>
				commands.labRunLogs({
					vault: vaultPath,
					campaignId,
					runId: run.id,
					lines: 200,
				}),
			);
			setLogs(text);
		} catch (err) {
			notifyError(errorText(err));
		} finally {
			setLogsLoading(false);
		}
	}, [vaultPath, campaignId, run.id, run.remoteRunDir]);

	useEffect(() => {
		void loadRunMetrics({ vault: vaultPath, campaignId, runId: run.id });
	}, [vaultPath, campaignId, run.id, loadRunMetrics]);

	useEffect(() => {
		if (tab !== "logs" || !run.remoteRunDir) return;
		void fetchLogs();
		if (run.status !== "running") return;
		const timer = setInterval(() => {
			void fetchLogs();
		}, 4000);
		return () => clearInterval(timer);
	}, [tab, run.status, run.remoteRunDir, fetchLogs]);

	const handleAction = async (fn: () => Promise<unknown>) => {
		setBusy(true);
		try {
			await fn();
		} catch (err) {
			notifyError(errorText(err));
		} finally {
			setBusy(false);
		}
	};

	const metricEntries = Object.entries(run.latestMetrics)
		.filter(([, v]) => typeof v === "number")
		.sort(([a], [b]) => a.localeCompare(b));
	const paramEntries = Object.entries(run.params ?? {}).sort(([a], [b]) =>
		a.localeCompare(b),
	);

	return (
		<aside className="flex w-96 shrink-0 flex-col border-l bg-background">
			<div className="flex items-start justify-between gap-2 border-b px-4 py-3">
				<div className="min-w-0">
					<div className="flex items-center gap-1.5 text-xs text-muted-foreground">
						<span className="font-mono">{run.id}</span>
						{run.registryId ? (
							<span className="rounded bg-muted px-1 font-mono text-[10px]">
								{run.registryId}
							</span>
						) : null}
						<span>·</span>
						<span className="inline-flex items-center gap-1">
							<span
								className="inline-block size-2 rounded-full"
								style={{ background: machine?.color ?? "#64748b" }}
							/>
							{run.machineId}
						</span>
					</div>
					<h3 className="mt-0.5 truncate text-sm font-medium">{run.title}</h3>
				</div>
				<Button
					variant="ghost"
					size="icon"
					className="size-7 shrink-0"
					onClick={onClose}
					aria-label={t("close")}
				>
					<X className="size-4" />
				</Button>
			</div>

			<div className="flex items-center gap-1 border-b px-4 py-1.5 text-xs">
				{(["summary", "curves", "logs"] as const).map((k) => (
					<button
						key={k}
						type="button"
						onClick={() => setTab(k)}
						className={cn(
							"rounded px-2 py-1 font-medium transition-colors",
							tab === k
								? "bg-muted text-foreground"
								: "text-muted-foreground hover:text-foreground",
						)}
					>
						{t(`drawer.${k}`)}
					</button>
				))}
			</div>

			<div className="flex-1 overflow-auto p-4 text-xs">
				{tab === "summary" ? (
					<div className="flex flex-col gap-4">
						<div className="flex flex-wrap items-center gap-1.5">
							{run.status === "proposed" && run.command ? (
								<Button
									size="sm"
									disabled={busy}
									onClick={() =>
										handleAction(() =>
											startRun({ vault: vaultPath, campaignId, runId: run.id }),
										)
									}
								>
									<Play className="mr-1 size-3.5" />
									{t("actions.approveRun")}
								</Button>
							) : null}
							{run.status === "running" ? (
								<Button
									size="sm"
									variant="destructive"
									disabled={busy}
									onClick={() =>
										handleAction(() =>
											cancelRun({
												vault: vaultPath,
												campaignId,
												runId: run.id,
											}),
										)
									}
								>
									<Square className="mr-1 size-3" />
									{t("actions.cancel")}
								</Button>
							) : null}
							{(run.status === "succeeded" || run.status === "failed") && (
								<>
									<Button
										size="sm"
										variant={run.decision === "keep" ? "default" : "outline"}
										disabled={busy}
										onClick={() =>
											handleAction(() =>
												decideRun({
													vault: vaultPath,
													campaignId,
													runId: run.id,
													decision: "keep",
													summary: run.summary ?? null,
												}),
											)
										}
									>
										<Check className="mr-1 size-3.5" />
										{t("decision.keep")}
									</Button>
									<Button
										size="sm"
										variant={
											run.decision === "discard" ? "secondary" : "outline"
										}
										disabled={busy}
										onClick={() =>
											handleAction(() =>
												decideRun({
													vault: vaultPath,
													campaignId,
													runId: run.id,
													decision: "discard",
													summary: run.summary ?? null,
												}),
											)
										}
									>
										{t("decision.discard")}
									</Button>
								</>
							)}
						</div>

						{run.hypothesis ? (
							<div>
								<div className="mb-1 font-medium text-muted-foreground">
									{t("drawer.hypothesis")}
								</div>
								<p className="whitespace-pre-wrap rounded-md border bg-muted/30 p-2.5 leading-relaxed">
									{run.hypothesis}
								</p>
							</div>
						) : null}

						{run.command ? (
							<div>
								<div className="mb-1 flex items-center gap-1 font-medium text-muted-foreground">
									<Terminal className="size-3" />
									{t("drawer.command")}
								</div>
								<pre className="overflow-x-auto rounded-md border bg-muted/40 p-2 font-mono text-[11px]">
									{run.command}
								</pre>
							</div>
						) : null}

						{run.branch ? (
							<div className="flex items-center gap-1.5 text-muted-foreground">
								<GitBranch className="size-3.5" />
								<span className="font-mono text-foreground">{run.branch}</span>
								{run.finalCommit ? (
									<span className="font-mono text-[10px]">
										({run.finalCommit.slice(0, 7)})
									</span>
								) : null}
							</div>
						) : null}

						{metricEntries.length > 0 ? (
							<div>
								<div className="mb-1.5 font-medium text-muted-foreground">
									{t("drawer.metrics")}
								</div>
								<div className="grid grid-cols-2 gap-1.5">
									{metricEntries.map(([k, v]) => (
										<div
											key={k}
											className="flex items-center justify-between rounded border px-2 py-1"
										>
											<span className="truncate font-mono text-muted-foreground">
												{k}
											</span>
											<span className="font-mono font-medium tabular-nums">
												{v != null ? Number(v.toPrecision(5)) : "-"}
											</span>
										</div>
									))}
								</div>
							</div>
						) : null}

						{paramEntries.length > 0 ? (
							<div>
								<div className="mb-1.5 font-medium text-muted-foreground">
									{t("drawer.params")}
								</div>
								<div className="grid grid-cols-2 gap-1.5">
									{paramEntries.map(([k, v]) => (
										<div
											key={k}
											className="flex items-center justify-between rounded border px-2 py-1"
										>
											<span className="truncate font-mono text-muted-foreground">
												{k}
											</span>
											<span className="truncate font-mono">
												{JSON.stringify(v)}
											</span>
										</div>
									))}
								</div>
							</div>
						) : null}

						{run.summary ? (
							<div>
								<div className="mb-1 font-medium text-muted-foreground">
									{t("drawer.summaryNote")}
								</div>
								<p className="whitespace-pre-wrap text-foreground">
									{run.summary}
								</p>
							</div>
						) : null}
					</div>
				) : tab === "curves" ? (
					<LiveMetricsChart
						runs={[run]}
						metricsByRun={{ [`${campaignId}/${run.id}`]: metrics }}
						campaignId={campaignId}
					/>
				) : (
					<div className="flex flex-col gap-2">
						<div className="flex items-center justify-between">
							<span className="text-muted-foreground">
								{run.remoteRunDir ?? t("drawer.noRemoteDir")}
							</span>
							<Button
								variant="ghost"
								size="sm"
								disabled={logsLoading || !run.remoteRunDir}
								onClick={() => void fetchLogs()}
							>
								<RefreshCw
									className={cn("mr-1 size-3", logsLoading && "animate-spin")}
								/>
								{t("refresh")}
							</Button>
						</div>
						<pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap rounded-md border bg-muted/30 p-2.5 font-mono text-[11px] leading-relaxed">
							{logs || t("drawer.noLogs")}
						</pre>
					</div>
				)}
			</div>
		</aside>
	);
}
