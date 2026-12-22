/**
 * Unified Lab Overview (`agentero:experiments`):
 *  - Cluster Strip (all configured Local + SSH machines with live probe expand)
 *  - Campaigns tab (cards with mini frontier sparklines, autonomy badges, + New Campaign)
 *  - Tables & Datasets tab (unified view of all vault `*.table.json`)
 */

import {
	ChevronDown,
	ChevronRight,
	Database,
	FlaskConical,
	Plus,
	RefreshCw,
	Server,
	Table2,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { EmptyState } from "@/components/shared/empty-state";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useLabStore } from "@/hooks/use-lab-store";
import i18n from "@/i18n";
import { errorText } from "@/lib/core/error";
import { cn } from "@/lib/core/utils";
import { notifyError } from "@/lib/platform/notify";
import {
	listResearchTables,
	type ResearchTableSummary,
} from "@/lib/research-table/catalog";
import { createResearchTable, TABLE_SUFFIX } from "@/lib/research-table/model";
import { joinVaultPath, vaultPathExists } from "@/lib/vault";
import { writeVaultFile } from "@/lib/vault/fs";
import { refreshTree } from "@/lib/vault/store";
import { openPath, selectCampaign } from "@/lib/workspace/navigation";
import { FrontierMiniChart } from "./mini-charts";
import { NewCampaignDialog } from "./new-campaign-dialog";
import { NodeSnapshotCard } from "./node-snapshot";
import { ServersDialog } from "./servers-dialog";

type OverviewTab = "campaigns" | "tables";

export function ExperimentsPanel({ vaultPath }: { vaultPath: string | null }) {
	const { t } = useTranslation("experiments");
	const machines = useLabStore((s) => s.machines);
	const probesById = useLabStore((s) => s.probesById);
	const probingIds = useLabStore((s) => s.probingIds);
	const campaigns = useLabStore((s) => s.campaigns);
	const runsByCampaign = useLabStore((s) => s.runsByCampaign);
	const loadMachines = useLabStore((s) => s.loadMachines);
	const probeMachine = useLabStore((s) => s.probeMachine);
	const probeAllMachines = useLabStore((s) => s.probeAllMachines);
	const loadCampaigns = useLabStore((s) => s.loadCampaigns);

	const [tab, setTab] = useState<OverviewTab>("campaigns");
	const [expandedMachine, setExpandedMachine] = useState<string | null>(null);
	const [tables, setTables] = useState<ResearchTableSummary[]>([]);
	const [dialogOpen, setDialogOpen] = useState(false);
	const [serversDialogOpen, setServersDialogOpen] = useState(false);
	const [tableDialogOpen, setTableDialogOpen] = useState(false);
	const [tableName, setTableName] = useState("");
	const [creatingTable, setCreatingTable] = useState(false);

	const loadTables = useCallback(() => {
		if (!vaultPath) return;
		void listResearchTables(vaultPath)
			.then((res) => setTables(res.tables))
			.catch(() => setTables([]));
	}, [vaultPath]);

	useEffect(() => {
		if (!vaultPath) return;
		void loadMachines(vaultPath);
		void loadCampaigns(vaultPath);
		loadTables();
	}, [vaultPath, loadMachines, loadCampaigns, loadTables]);

	const createTable = async () => {
		const trimmed = tableName.trim();
		if (!vaultPath || !trimmed) return;
		const fileName = trimmed.toLowerCase().endsWith(TABLE_SUFFIX)
			? trimmed
			: `${trimmed.replace(/\.json$/i, "")}${TABLE_SUFFIX}`;
		const abs = joinVaultPath(
			joinVaultPath(vaultPath, "experiments"),
			fileName,
		);
		setCreatingTable(true);
		try {
			if (await vaultPathExists(abs)) {
				notifyError(
					i18n.t("sidebar:fileTree.alreadyExists", { name: fileName }),
				);
				return;
			}
			const table = createResearchTable(
				fileName.slice(0, -TABLE_SUFFIX.length),
			);
			table.fields[0].name = i18n.t("editor:researchTable.name");
			await writeVaultFile(abs, `${JSON.stringify(table, null, 2)}\n`);
			await refreshTree(vaultPath);
			setTableDialogOpen(false);
			setTableName("");
			loadTables();
			openPath(abs);
		} catch (err) {
			notifyError(errorText(err));
		} finally {
			setCreatingTable(false);
		}
	};

	if (!vaultPath) {
		return (
			<EmptyState>
				<div className="flex flex-col items-center gap-1">
					<p className="font-medium text-foreground">{t("empty")}</p>
					<p className="text-xs">{t("emptyHint")}</p>
				</div>
			</EmptyState>
		);
	}

	const anyProbing = Object.keys(probingIds).length > 0;

	return (
		<div className="flex h-full min-h-0 flex-col bg-background">
			{/* Header */}
			<div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2.5">
				<div className="flex items-center gap-3">
					<h2 className="text-sm font-semibold">{t("title")}</h2>
					<div className="flex items-center gap-1 rounded-md border bg-muted/40 p-0.5 text-xs">
						{(["campaigns", "tables"] as const).map((k) => (
							<button
								key={k}
								type="button"
								onClick={() => setTab(k)}
								className={cn(
									"rounded px-2.5 py-0.5 font-medium transition-colors",
									tab === k
										? "bg-background text-foreground shadow-xs"
										: "text-muted-foreground hover:text-foreground",
								)}
							>
								{t(`overview.${k}`)}
							</button>
						))}
					</div>
				</div>

				<div className="flex items-center gap-1.5">
					<Button
						variant="ghost"
						size="sm"
						onClick={() => setServersDialogOpen(true)}
					>
						<Server className="mr-1 size-3.5" />
						{t("cluster.manage")}
					</Button>
					<Button
						variant="outline"
						size="sm"
						disabled={anyProbing}
						onClick={() => void probeAllMachines(vaultPath)}
					>
						<RefreshCw
							className={cn("mr-1 size-3.5", anyProbing && "animate-spin")}
						/>
						{t("cluster.probeAll")}
					</Button>
					<Button
						size="sm"
						onClick={() =>
							tab === "campaigns"
								? setDialogOpen(true)
								: setTableDialogOpen(true)
						}
					>
						<Plus className="mr-1 size-3.5" />
						{tab === "campaigns" ? t("campaign.new") : t("overview.newTable")}
					</Button>
				</div>
			</div>

			{/* Cluster Strip */}
			<div className="border-b px-4 py-2">
				<div className="flex flex-wrap items-center gap-2">
					{machines.map((m) => {
						const probe = probesById[m.id];
						const isExpanded = expandedMachine === m.id;
						const gpuLabel = probe?.online
							? probe.gpus.length > 0
								? `${probe.gpus.length} GPU`
								: `${probe.cpus ?? "?"}C`
							: m.hardware ||
								(m.kind === "local" ? t("overview.localMachine") : "SSH");
						return (
							<button
								key={m.id}
								type="button"
								onClick={() => {
									setExpandedMachine(isExpanded ? null : m.id);
									if (!probe) {
										void probeMachine(m.id, vaultPath).catch((e) =>
											notifyError(errorText(e)),
										);
									}
								}}
								className={cn(
									"inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition-colors hover:bg-muted/50",
									isExpanded && "border-primary bg-muted/50",
								)}
							>
								<span
									className="inline-block size-2 rounded-full"
									style={{ background: m.color ?? "#64748b" }}
								/>
								<span className="font-medium">{m.id}</span>
								<span className="text-[11px] text-muted-foreground">
									{gpuLabel}
								</span>
								{probe ? (
									<span
										className={cn(
											"inline-block size-1.5 rounded-full",
											probe.online ? "bg-emerald-500" : "bg-destructive",
										)}
									/>
								) : null}
								{isExpanded ? (
									<ChevronDown className="size-3 text-muted-foreground" />
								) : (
									<ChevronRight className="size-3 text-muted-foreground" />
								)}
							</button>
						);
					})}
				</div>

				{expandedMachine && probesById[expandedMachine] ? (
					<div className="mt-2 rounded-md border bg-muted/20 p-2.5">
						<NodeSnapshotCard snapshot={probesById[expandedMachine]} />
					</div>
				) : null}
			</div>

			{/* Body */}
			<div className="flex-1 overflow-auto p-4">
				{tab === "campaigns" ? (
					campaigns.length === 0 ? (
						<EmptyState>
							<div className="flex flex-col items-center gap-2">
								<FlaskConical className="size-6 opacity-60" />
								<p className="font-medium text-foreground">{t("empty")}</p>
								<p className="text-xs">{t("emptyHint")}</p>
								<Button size="sm" onClick={() => setDialogOpen(true)}>
									<Plus className="mr-1 size-3.5" />
									{t("campaign.new")}
								</Button>
							</div>
						</EmptyState>
					) : (
						<div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
							{campaigns.map((camp) => {
								const runs = runsByCampaign[camp.id] ?? [];
								const runningCount = runs.filter(
									(r) => r.status === "running",
								).length;
								const keptCount = runs.filter(
									(r) => r.decision === "keep",
								).length;
								return (
									<button
										key={camp.id}
										type="button"
										onClick={() => selectCampaign(camp.id)}
										className="flex flex-col gap-2.5 rounded-xl border bg-card p-3.5 text-left transition-colors hover:border-primary/60 hover:bg-muted/20"
									>
										<div className="flex items-start justify-between gap-2">
											<div className="min-w-0">
												<h3 className="truncate text-sm font-semibold">
													{camp.title}
												</h3>
												{camp.goal ? (
													<p className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">
														{camp.goal}
													</p>
												) : null}
											</div>
											<span className="shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
												{t(`autonomy.${camp.autonomy}`)}
											</span>
										</div>

										<FrontierMiniChart
											runs={runs}
											primaryMetric={camp.primaryMetric}
											compact
										/>

										<div className="flex items-center justify-between text-[11px] text-muted-foreground">
											<span>
												{runningCount > 0
													? t("overview.runStatsRunning", {
															runs: runs.length,
															kept: keptCount,
															running: runningCount,
														})
													: t("overview.runStats", {
															runs: runs.length,
															kept: keptCount,
														})}
											</span>
											{camp.defaultMachine ? (
												<span className="font-mono">{camp.defaultMachine}</span>
											) : null}
										</div>
									</button>
								);
							})}
						</div>
					)
				) : tables.length === 0 ? (
					<EmptyState>
						<div className="flex flex-col items-center gap-2">
							<Database className="size-6 opacity-60" />
							<p className="font-medium text-foreground">
								{t("overview.noTables")}
							</p>
							<p className="text-xs">{t("overview.noTablesHint")}</p>
							<Button size="sm" onClick={() => setTableDialogOpen(true)}>
								<Plus className="mr-1 size-3.5" />
								{t("overview.newTable")}
							</Button>
						</div>
					</EmptyState>
				) : (
					<div className="divide-y rounded-lg border">
						{tables.map((tbl) => (
							<button
								key={tbl.path}
								type="button"
								onClick={() => openPath(joinVaultPath(vaultPath, tbl.path))}
								className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left text-xs hover:bg-muted/40"
							>
								<div className="flex min-w-0 items-center gap-2.5">
									<Table2 className="size-4 shrink-0 text-muted-foreground" />
									<div className="min-w-0">
										<div className="truncate font-medium">{tbl.name}</div>
										<div className="truncate font-mono text-[11px] text-muted-foreground">
											{tbl.path}
										</div>
									</div>
								</div>
								<span className="shrink-0 font-mono text-[11px] text-muted-foreground">
									{tbl.idPrefix ?? "ID"}
								</span>
							</button>
						))}
					</div>
				)}
			</div>

			<NewCampaignDialog
				open={dialogOpen}
				onOpenChange={setDialogOpen}
				vaultPath={vaultPath}
				onCreated={(c) => selectCampaign(c.id)}
			/>

			<ServersDialog
				open={serversDialogOpen}
				onOpenChange={setServersDialogOpen}
				vaultPath={vaultPath}
			/>

			<Dialog open={tableDialogOpen} onOpenChange={setTableDialogOpen}>
				<DialogContent className="max-w-md">
					<DialogHeader>
						<DialogTitle>{t("overview.newTable")}</DialogTitle>
					</DialogHeader>
					<div className="flex flex-col gap-1 text-xs">
						<Label>{t("overview.tableTitleLabel")}</Label>
						<Input
							value={tableName}
							onChange={(e) => setTableName(e.target.value)}
							placeholder={t("overview.tableTitlePlaceholder")}
							onKeyDown={(e) => {
								if (e.key === "Enter") void createTable();
							}}
						/>
					</div>
					<DialogFooter>
						<Button
							variant="outline"
							onClick={() => setTableDialogOpen(false)}
							disabled={creatingTable}
						>
							{t("cancel")}
						</Button>
						<Button
							onClick={() => void createTable()}
							disabled={creatingTable || !tableName.trim()}
						>
							{t("overview.createTable")}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	);
}
