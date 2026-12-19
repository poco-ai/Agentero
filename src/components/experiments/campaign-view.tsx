/**
 * Unified Campaign Workbench:
 *  - Header with 3-gear Autonomy switch (ELN | Copilot | AutoResearch) & machine badges
 *  - Collapsible W&B / TensorBoard Mini Charts strip
 *  - 3 views over the same Campaign data: Plan & Runs | Results Table (+ LaTeX copy) | ELN Notebook
 */

import {
	ArrowLeft,
	Check,
	ChevronDown,
	ChevronRight,
	ClipboardCopy,
	ExternalLink,
	GitBranch,
	Pencil,
	Play,
	Plus,
	RefreshCw,
	Table2,
	Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { TableViewer } from "@/components/research-table/table-viewer";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
	Dialog,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { AutonomyMode } from "@/generated/bindings";
import { useLabStore } from "@/hooks/use-lab-store";
import { errorText } from "@/lib/core/error";
import { cn } from "@/lib/core/utils";
import type { LabCampaign, LabRun } from "@/lib/experiments/lab-store";
import { campaignVirtualPath } from "@/lib/experiments/path";
import { notifyError, notifySuccess } from "@/lib/platform/notify";
import { parseResearchTable } from "@/lib/research-table/model";
import { readVaultFile } from "@/lib/vault/fs";
import { joinVaultPath } from "@/lib/vault/path";
import {
	closeTab,
	openPath,
	selectExperiments,
} from "@/lib/workspace/navigation";
import { persistTextFile } from "@/lib/workspace/persistence";
import { getTabs } from "@/lib/workspace/store";
import { textEditorFor } from "@/lib/workspace/text-editor-flush";
import { FrontierMiniChart, LiveMetricsChart } from "./mini-charts";
import { NewRunDialog } from "./new-run-dialog";
import { RunDetailDrawer } from "./run-detail-drawer";

type BodyTab = "queue" | "table" | "notebook";

const EMPTY_RUNS: LabRun[] = [];

function escapeLatex(s: string): string {
	return s.replace(/([&%$#_{}])/g, "\\$1");
}

function tableToLatex(rawJson: string): string {
	const table = parseResearchTable(rawJson);
	const cols = table.fields;
	const activeRows = table.rows.filter((r) => !r.archivedAt);
	const spec = cols.map((c) => (c.type === "number" ? "r" : "l")).join(" ");
	const header = cols
		.map((c) => `\\textbf{${escapeLatex(c.name)}}`)
		.join(" & ");
	const lines = activeRows.map((row) =>
		cols
			.map((c) => {
				const v = row.values[c.id];
				if (v === null || v === undefined) return "--";
				return escapeLatex(String(v));
			})
			.join(" & "),
	);
	return [
		`\\begin{tabular}{${spec}}`,
		"\\toprule",
		`${header} \\\\`,
		"\\midrule",
		...lines.map((l) => `${l} \\\\`),
		"\\bottomrule",
		"\\end{tabular}",
	].join("\n");
}

export function CampaignView({
	panelId,
	vaultPath,
	campaignId,
}: {
	panelId: string;
	vaultPath: string | null;
	campaignId: string;
}) {
	const { t } = useTranslation("experiments");
	const machines = useLabStore((s) => s.machines);
	const campaigns = useLabStore((s) => s.campaigns);
	const runsByCampaign = useLabStore((s) => s.runsByCampaign);
	const metricsByRun = useLabStore((s) => s.metricsByRun);
	const loadMachines = useLabStore((s) => s.loadMachines);
	const loadCampaignDetail = useLabStore((s) => s.loadCampaignDetail);
	const updateCampaign = useLabStore((s) => s.updateCampaign);
	const deleteCampaign = useLabStore((s) => s.deleteCampaign);
	const startRun = useLabStore((s) => s.startRun);
	const loadRunMetrics = useLabStore((s) => s.loadRunMetrics);

	const campaign: LabCampaign | undefined = campaigns.find(
		(c) => c.id === campaignId,
	);
	const runs = runsByCampaign[campaignId] ?? EMPTY_RUNS;

	const [bodyTab, setBodyTab] = useState<BodyTab>("queue");
	const [showCharts, setShowCharts] = useState(true);
	const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
	const [checkedRunIds, setCheckedRunIds] = useState<Set<string>>(new Set());
	const [runDialogOpen, setRunDialogOpen] = useState(false);
	const [editOpen, setEditOpen] = useState(false);
	const [editTitle, setEditTitle] = useState("");
	const [editGoal, setEditGoal] = useState("");
	const [savingEdit, setSavingEdit] = useState(false);

	// File-backed TableViewer state for results.table.json
	const [diskReload, setDiskReload] = useState(0);
	const [tableSeed, setTableSeed] = useState<string | null>(null);

	const [tableDirty, setTableDirty] = useState(false);
	const [studyPreview, setStudyPreview] = useState<string>("");

	const resultsRel = `experiments/${campaignId}/results.table.json`;
	const studyRel = `experiments/${campaignId}/STUDY.md`;

	const refreshDetail = useCallback(async () => {
		if (!vaultPath) return;
		try {
			await loadMachines(vaultPath);
			const detail = await loadCampaignDetail(vaultPath, campaignId);
			for (const r of detail.runs) {
				if (r.status === "running" || Object.keys(r.latestMetrics).length > 0) {
					void loadRunMetrics({
						vault: vaultPath,
						campaignId,
						runId: r.id,
					});
				}
			}
		} catch (err) {
			notifyError(errorText(err));
		}
	}, [vaultPath, campaignId, loadMachines, loadCampaignDetail, loadRunMetrics]);

	useEffect(() => {
		void refreshDetail();
	}, [refreshDetail]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: new run snapshots can change the on-disk results table
	useEffect(() => {
		if (!vaultPath || tableDirty) return;
		let cancelled = false;
		void readVaultFile(joinVaultPath(vaultPath, resultsRel))
			.then((content) => {
				if (cancelled || textEditorFor(panelId)?.isDirty?.()) return;
				setTableSeed(content);
			})
			.catch(() => {
				// A new campaign may not have a results file yet.
			});
		return () => {
			cancelled = true;
		};
	}, [vaultPath, resultsRel, tableDirty, runs, panelId]);

	useEffect(() => {
		if (!vaultPath || bodyTab !== "notebook") return;
		void readVaultFile(joinVaultPath(vaultPath, studyRel))
			.then(setStudyPreview)
			.catch(() => setStudyPreview(""));
	}, [vaultPath, bodyTab, studyRel]);

	// Default checked runs for LiveMetricsChart: running + latest 3 runs with metrics
	const effectiveCheckedRuns = useMemo(() => {
		if (checkedRunIds.size > 0) {
			return runs.filter((r) => checkedRunIds.has(r.id));
		}
		const withCurves = runs.filter(
			(r) =>
				r.status === "running" ||
				(metricsByRun[`${campaignId}/${r.id}`]?.length ?? 0) > 0,
		);
		return withCurves.slice(-4);
	}, [runs, checkedRunIds, metricsByRun, campaignId]);

	const toggleChecked = (id: string) => {
		setCheckedRunIds((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	};

	const grouped = useMemo(() => {
		return {
			proposed: runs.filter((r) => r.status === "proposed"),
			running: runs.filter(
				(r) => r.status === "running" || r.status === "queued",
			),
			completed: runs
				.filter(
					(r) =>
						r.status === "succeeded" ||
						r.status === "failed" ||
						r.status === "cancelled",
				)
				.reverse(),
		};
	}, [runs]);

	const machineMap = useMemo(
		() => new Map(machines.map((m) => [m.id, m])),
		[machines],
	);

	const selectedRun = runs.find((r) => r.id === selectedRunId) ?? null;

	const handleAutonomy = async (mode: AutonomyMode) => {
		if (!vaultPath || !campaign || campaign.autonomy === mode) return;
		try {
			await updateCampaign({
				vault: vaultPath,
				campaignId: campaign.id,
				title: null,
				goal: null,
				autonomy: mode,
				defaultMachine: null,
				allowedMachines: null,
				repoPath: null,
				baseBranch: null,
				envCmd: null,
				linkedPapers: null,
				linkedNotes: null,
				maxRuns: null,
				agentSessionId: null,
			});
		} catch (err) {
			notifyError(errorText(err));
		}
	};

	const openEdit = () => {
		if (!campaign) return;
		setEditTitle(campaign.title);
		setEditGoal(campaign.goal ?? "");
		setEditOpen(true);
	};

	const saveEdit = async () => {
		if (!vaultPath || !campaign || !editTitle.trim()) return;
		setSavingEdit(true);
		try {
			await updateCampaign({
				vault: vaultPath,
				campaignId: campaign.id,
				title: editTitle.trim(),
				goal: editGoal.trim() || null,
				autonomy: null,
				defaultMachine: null,
				allowedMachines: null,
				repoPath: null,
				baseBranch: null,
				envCmd: null,
				linkedPapers: null,
				linkedNotes: null,
				maxRuns: null,
				agentSessionId: null,
			});
			setEditOpen(false);
		} catch (err) {
			notifyError(errorText(err));
		} finally {
			setSavingEdit(false);
		}
	};

	const removeCampaign = async () => {
		if (!vaultPath || !campaign) return;
		const confirmed = window.confirm(
			t("campaign.deleteConfirm", { title: campaign.title }),
		);
		if (!confirmed) return;
		try {
			const removed = await deleteCampaign(vaultPath, campaign.id);
			if (!removed) return;
			const virtualPath = campaignVirtualPath(campaign.id);
			const tab = getTabs().find((item) => item.path === virtualPath);
			if (tab) closeTab(tab.id);
			selectExperiments();
		} catch (err) {
			notifyError(errorText(err));
		}
	};

	const copyLatex = async () => {
		if (!tableSeed) return;
		try {
			await navigator.clipboard.writeText(tableToLatex(tableSeed));
			notifySuccess(t("table.latexCopied"));
		} catch (err) {
			notifyError(errorText(err));
		}
	};

	if (!vaultPath) return null;

	return (
		<div className="flex h-full min-h-0 flex-col bg-background">
			{/* Top header */}
			<div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2.5">
				<div className="flex min-w-0 items-center gap-2">
					<Button
						variant="ghost"
						size="icon"
						className="size-7 shrink-0"
						onClick={() => selectExperiments()}
						aria-label={t("title")}
					>
						<ArrowLeft className="size-4" />
					</Button>
					<div className="min-w-0">
						<div className="flex items-center gap-2">
							<h2 className="truncate text-sm font-semibold">
								{campaign?.title ?? campaignId}
							</h2>
							{campaign?.frontierBranch ? (
								<span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
									<GitBranch className="size-3" />
									{campaign.frontierBranch}
								</span>
							) : null}
						</div>
						{campaign?.goal ? (
							<p className="truncate text-xs text-muted-foreground">
								{campaign.goal}
							</p>
						) : null}
					</div>
				</div>

				<div className="flex flex-wrap items-center gap-2">
					{campaign ? (
						<fieldset className="m-0 inline-flex rounded-md border bg-muted/40 p-0.5 text-[11px]">
							{(["eln", "copilot", "autoResearch"] as const).map((mode) => (
								<button
									key={mode}
									type="button"
									onClick={() => void handleAutonomy(mode)}
									className={cn(
										"rounded px-2 py-0.5 font-medium transition-colors",
										campaign.autonomy === mode
											? "bg-background text-foreground shadow-xs"
											: "text-muted-foreground hover:text-foreground",
									)}
								>
									{t(`autonomy.${mode}`)}
								</button>
							))}
						</fieldset>
					) : null}
					<Button
						variant="ghost"
						size="icon"
						className="size-7"
						onClick={() => void refreshDetail()}
						aria-label={t("refresh")}
					>
						<RefreshCw className="size-3.5" />
					</Button>
					{campaign ? (
						<>
							<Button
								variant="ghost"
								size="icon"
								className="size-7"
								onClick={openEdit}
								aria-label={t("campaign.edit")}
							>
								<Pencil className="size-3.5" />
							</Button>
							<Button
								variant="ghost"
								size="icon"
								className="size-7 text-muted-foreground hover:text-destructive"
								onClick={() => void removeCampaign()}
								aria-label={t("campaign.delete")}
							>
								<Trash2 className="size-3.5" />
							</Button>
						</>
					) : null}
					{campaign ? (
						<Button size="sm" onClick={() => setRunDialogOpen(true)}>
							<Plus className="mr-1 size-3.5" />
							{t("run.new")}
						</Button>
					) : null}
				</div>
			</div>

			{/* Collapsible Mini Charts Strip */}
			<div className="border-b px-4 py-2">
				<button
					type="button"
					onClick={() => setShowCharts((v) => !v)}
					className="flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
				>
					{showCharts ? (
						<ChevronDown className="size-3.5" />
					) : (
						<ChevronRight className="size-3.5" />
					)}
					{t("charts.stripTitle")}
				</button>
				{showCharts && (
					<div className="mt-2 grid grid-cols-1 gap-3 lg:grid-cols-2">
						<div className="rounded-lg border bg-card/50 p-2.5">
							<div className="mb-1 flex items-center justify-between text-[11px] font-medium text-muted-foreground">
								<span>{t("charts.frontierTitle")}</span>
								{campaign?.primaryMetric ? (
									<span className="font-mono">
										{campaign.primaryMetric.name}
									</span>
								) : null}
							</div>
							<FrontierMiniChart
								runs={runs}
								primaryMetric={campaign?.primaryMetric}
								selectedRunId={selectedRunId}
								onSelectRun={setSelectedRunId}
							/>
						</div>
						<div className="rounded-lg border bg-card/50 p-2.5">
							<LiveMetricsChart
								runs={effectiveCheckedRuns}
								metricsByRun={metricsByRun}
								campaignId={campaignId}
							/>
						</div>
					</div>
				)}
			</div>

			{/* Body Tabs */}
			<div className="flex items-center justify-between border-b px-4 py-1.5">
				<div className="flex items-center gap-1 text-xs">
					{(["queue", "table", "notebook"] as const).map((k) => (
						<button
							key={k}
							type="button"
							onClick={async () => {
								if (bodyTab === "table" && k !== bodyTab) {
									const editor = textEditorFor(panelId);
									if (editor && (!(await editor.flush()) || editor.isDirty?.()))
										return;
								}
								setBodyTab(k);
							}}
							className={cn(
								"rounded-md px-2.5 py-1 font-medium transition-colors",
								bodyTab === k
									? "bg-muted text-foreground"
									: "text-muted-foreground hover:text-foreground",
							)}
						>
							{t(`tabs.${k}`)}
						</button>
					))}
				</div>

				{bodyTab === "table" && tableSeed ? (
					<div className="flex items-center gap-1.5">
						<Button
							variant="outline"
							size="sm"
							onClick={() => void copyLatex()}
						>
							<ClipboardCopy className="mr-1 size-3.5" />
							{t("table.copyLatex")}
						</Button>
						<Button
							variant="ghost"
							size="sm"
							onClick={() => openPath(joinVaultPath(vaultPath, resultsRel))}
						>
							<Table2 className="mr-1 size-3.5" />
							{t("table.openStandalone")}
						</Button>
					</div>
				) : null}
			</div>

			{/* Main Content + Optional Run Drawer */}
			<div className="flex min-h-0 flex-1">
				<div className="min-h-0 min-w-0 flex-1 overflow-auto">
					{bodyTab === "queue" ? (
						<div className="flex flex-col gap-4 p-4">
							{(
								[
									["proposed", grouped.proposed],
									["running", grouped.running],
									["completed", grouped.completed],
								] as const
							).map(([groupKey, items]) =>
								items.length === 0 ? null : (
									<section key={groupKey} className="flex flex-col gap-1.5">
										<h3 className="text-xs font-medium text-muted-foreground">
											{t(`queue.${groupKey}`)} ({items.length})
										</h3>
										<div className="divide-y rounded-lg border">
											{items.map((run) => {
												const machine = machineMap.get(run.machineId);
												const pmName = campaign?.primaryMetric?.name;
												const pmVal = pmName
													? run.latestMetrics[pmName]
													: undefined;
												const checked = effectiveCheckedRuns.some(
													(r) => r.id === run.id,
												);
												return (
													<div
														key={run.id}
														className={cn(
															"flex items-center justify-between gap-3 px-3 py-2 text-xs hover:bg-muted/40",
															selectedRunId === run.id && "bg-muted/60",
														)}
													>
														<div className="flex min-w-0 flex-1 items-center gap-2.5">
															<Checkbox
																checked={checked}
																onCheckedChange={() => toggleChecked(run.id)}
																aria-label={run.id}
															/>
															<button
																type="button"
																onClick={() => setSelectedRunId(run.id)}
																className="flex min-w-0 flex-1 flex-col items-start text-left"
															>
																<div className="flex w-full items-center gap-2">
																	<span className="font-mono text-[11px] text-muted-foreground">
																		{run.id}
																	</span>
																	<span className="truncate font-medium">
																		{run.title}
																	</span>
																</div>
																{run.hypothesis ? (
																	<span className="line-clamp-1 text-[11px] text-muted-foreground">
																		{run.hypothesis}
																	</span>
																) : null}
															</button>
														</div>

														<div className="flex shrink-0 items-center gap-2">
															<span className="inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px]">
																<span
																	className="inline-block size-2 rounded-full"
																	style={{
																		background: machine?.color ?? "#64748b",
																	}}
																/>
																{run.machineId}
															</span>
															{typeof pmVal === "number" ? (
																<span className="font-mono font-medium tabular-nums">
																	{pmName}: {Number(pmVal.toPrecision(4))}
																</span>
															) : null}
															{run.decision !== "pending" ? (
																<span
																	className={cn(
																		"inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-medium",
																		run.decision === "keep"
																			? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
																			: "bg-muted text-muted-foreground",
																	)}
																>
																	{run.decision === "keep" ? (
																		<Check className="size-2.5" />
																	) : null}
																	{t(`decision.${run.decision}`)}
																</span>
															) : null}
															{run.status === "proposed" && run.command ? (
																<Button
																	size="sm"
																	variant="outline"
																	className="h-6 px-2 text-[11px]"
																	onClick={() =>
																		void startRun({
																			vault: vaultPath,
																			campaignId,
																			runId: run.id,
																		}).catch((e) => notifyError(errorText(e)))
																	}
																>
																	<Play className="mr-1 size-3" />
																	{t("actions.run")}
																</Button>
															) : null}
														</div>
													</div>
												);
											})}
										</div>
									</section>
								),
							)}

							{runs.length === 0 ? (
								<div className="flex flex-col items-center justify-center gap-2 py-12 text-center text-xs text-muted-foreground">
									<p>{t("run.empty")}</p>
									{campaign ? (
										<Button
											size="sm"
											variant="outline"
											onClick={() => setRunDialogOpen(true)}
										>
											<Plus className="mr-1 size-3.5" />
											{t("run.new")}
										</Button>
									) : null}
								</div>
							) : null}
						</div>
					) : bodyTab === "table" ? (
						tableSeed != null ? (
							<div className="h-full min-h-[420px]">
								<TableViewer
									panelId={panelId}
									path={joinVaultPath(vaultPath, resultsRel)}
									seed={tableSeed}
									reloadKey={diskReload}
									onReload={(content) => {
										setTableSeed(content);
										setDiskReload((n) => n + 1);
									}}
									vaultPath={vaultPath}
									onDirtyChange={setTableDirty}
									onPersist={async (absPath, content, saved, writerId) => {
										const ok = await persistTextFile(
											absPath,
											content,
											saved,
											writerId,
										);
										if (ok) setTableSeed(content);
										return ok;
									}}
								/>
							</div>
						) : (
							<p className="p-6 text-xs text-muted-foreground">
								{t("table.loading")}
							</p>
						)
					) : (
						<div className="flex flex-col gap-3 p-4 text-xs">
							<div className="flex items-center justify-between">
								<span className="font-mono text-muted-foreground">
									{studyRel}
								</span>
								<Button
									size="sm"
									variant="outline"
									onClick={() => openPath(joinVaultPath(vaultPath, studyRel))}
								>
									<ExternalLink className="mr-1 size-3.5" />
									{t("notebook.openEditor")}
								</Button>
							</div>
							<pre className="whitespace-pre-wrap rounded-lg border bg-muted/20 p-4 font-mono text-xs leading-relaxed">
								{studyPreview || t("notebook.empty")}
							</pre>
						</div>
					)}
				</div>

				{selectedRun ? (
					<RunDetailDrawer
						vaultPath={vaultPath}
						campaignId={campaignId}
						run={selectedRun}
						machine={machineMap.get(selectedRun.machineId)}
						metrics={metricsByRun[`${campaignId}/${selectedRun.id}`] ?? []}
						onClose={() => setSelectedRunId(null)}
					/>
				) : null}
			</div>

			{campaign ? (
				<NewRunDialog
					open={runDialogOpen}
					onOpenChange={setRunDialogOpen}
					vaultPath={vaultPath}
					campaign={campaign}
					onCreated={(r) => setSelectedRunId(r.id)}
				/>
			) : null}

			<Dialog open={editOpen} onOpenChange={setEditOpen}>
				<DialogContent className="max-w-md">
					<DialogHeader>
						<DialogTitle>{t("campaign.editTitle")}</DialogTitle>
					</DialogHeader>
					<div className="flex flex-col gap-3 text-xs">
						<div className="flex flex-col gap-1">
							<Label>{t("campaign.titleLabel")}</Label>
							<Input
								value={editTitle}
								onChange={(e) => setEditTitle(e.target.value)}
								placeholder={t("campaign.titlePlaceholder")}
							/>
						</div>
						<div className="flex flex-col gap-1">
							<Label>{t("campaign.goalLabel")}</Label>
							<Textarea
								rows={3}
								value={editGoal}
								onChange={(e) => setEditGoal(e.target.value)}
								placeholder={t("campaign.goalPlaceholder")}
							/>
						</div>
					</div>
					<DialogFooter>
						<Button
							variant="outline"
							onClick={() => setEditOpen(false)}
							disabled={savingEdit}
						>
							{t("cancel")}
						</Button>
						<Button
							onClick={() => void saveEdit()}
							disabled={savingEdit || !editTitle.trim()}
						>
							{t("campaign.save")}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	);
}
