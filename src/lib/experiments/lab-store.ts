import { create } from "zustand";
import i18n from "@/i18n";
import { agentSessionStore } from "@/lib/agent/agent-session-store";
import {
	type CampaignRecord,
	type CampaignRecord_Deserialize,
	type CampaignRecord_Serialize,
	commands,
	events,
	type LabCreateCampaignArgs,
	type LabMetricLogArgs,
	type LabProposeRunArgs,
	type LabRunDecideArgs,
	type LabRunKeyArgs,
	type LabUpdateCampaignArgs,
	type LabWakeupPayload,
	type MachineConfig,
	type MachineConfig_Deserialize,
	type MachineConfig_Serialize,
	type MachineProbe,
	type MachineProbe_Deserialize,
	type MachineProbe_Serialize,
	type MetricPoint,
	type RunRecord,
	type RunRecord_Deserialize,
	type RunRecord_Serialize,
} from "@/lib/core/bindings";
import { callApiResult } from "@/lib/core/ipc";
import { notifyError, notifySuccess } from "@/lib/core/notify";
import { toSafeDisposer } from "@/lib/core/tauri-events";
import { campaignIdFromVirtualPath } from "@/lib/experiments/path";
import {
	campaignTitleFor,
	removeCampaignTitle,
	setCampaignTitle,
	setCampaignTitles,
} from "@/lib/experiments/titles";
import { createDisposableScope } from "@/lib/lifecycle/scope";
import { openRightTab } from "@/lib/shell/ui-window-actions";
import { getTabs, updateTab } from "@/lib/workspace/store";

export type LabMachine = MachineConfig_Serialize;
export type LabProbe = MachineProbe_Serialize;
export type LabCampaign = CampaignRecord_Serialize;
export type LabRun = RunRecord_Serialize;

function normMachine(
	m: MachineConfig | MachineConfig_Deserialize | MachineConfig_Serialize,
): LabMachine {
	return {
		...m,
		tags: m.tags ?? [],
		datasets: m.datasets ?? [],
	};
}

function normProbe(
	p: MachineProbe | MachineProbe_Deserialize | MachineProbe_Serialize,
): LabProbe {
	return {
		...p,
		gpus: p.gpus ?? [],
	};
}

function normCampaign(
	c: CampaignRecord | CampaignRecord_Deserialize | CampaignRecord_Serialize,
): LabCampaign {
	return {
		...c,
		allowedMachines: c.allowedMachines ?? [],
		linkedPapers: c.linkedPapers ?? [],
		linkedNotes: c.linkedNotes ?? [],
		budget: c.budget ?? {},
	};
}

function normRun(
	r: RunRecord | RunRecord_Deserialize | RunRecord_Serialize,
): LabRun {
	return {
		...r,
		gpus: r.gpus ?? 0,
		useWorktree: r.useWorktree ?? true,
		params: r.params ?? {},
		latestMetrics: r.latestMetrics ?? {},
		metricsOffset: r.metricsOffset ?? 0,
	};
}

export type LabState = {
	machines: LabMachine[];
	probesById: Record<string, LabProbe>;
	probingIds: Record<string, boolean>;
	campaigns: LabCampaign[];
	runsByCampaign: Record<string, LabRun[]>;
	metricsByRun: Record<string, MetricPoint[]>;
	wakeupHistory: LabWakeupPayload[];
	loading: boolean;

	loadMachines: (vault?: string | null) => Promise<LabMachine[]>;
	saveMachine: (machine: MachineConfig) => Promise<LabMachine>;
	removeMachine: (id: string) => Promise<boolean>;
	probeMachine: (machineId: string, vault?: string | null) => Promise<LabProbe>;
	probeAllMachines: (vault?: string | null) => Promise<void>;

	loadCampaigns: (vault: string) => Promise<LabCampaign[]>;
	loadCampaignDetail: (
		vault: string,
		campaignId: string,
	) => Promise<{
		campaign: LabCampaign;
		runs: LabRun[];
		resultsTableRel: string;
		studyNoteRel: string;
	}>;
	createCampaign: (args: LabCreateCampaignArgs) => Promise<LabCampaign>;
	updateCampaign: (args: LabUpdateCampaignArgs) => Promise<LabCampaign>;
	deleteCampaign: (vault: string, campaignId: string) => Promise<boolean>;

	proposeRun: (args: LabProposeRunArgs) => Promise<LabRun>;
	startRun: (args: LabRunKeyArgs) => Promise<LabRun>;
	loadRunMetrics: (args: LabRunKeyArgs) => Promise<MetricPoint[]>;
	cancelRun: (args: LabRunKeyArgs) => Promise<LabRun>;
	decideRun: (args: LabRunDecideArgs) => Promise<LabRun>;
	logMetric: (args: LabMetricLogArgs) => Promise<LabRun>;
};

function mergeRunIntoMap(
	prev: Record<string, LabRun[]>,
	run: LabRun,
): Record<string, LabRun[]> {
	const existing = prev[run.campaignId] ?? [];
	const idx = existing.findIndex((r) => r.id === run.id);
	const nextList =
		idx >= 0
			? existing.map((r, i) => (i === idx ? run : r))
			: [...existing, run];
	return { ...prev, [run.campaignId]: nextList };
}

/** Keep campaign tabs named after the experiment instead of its slug id. */
function syncCampaignTabs(
	campaigns: ReadonlyArray<{ id: string; title: string }>,
) {
	setCampaignTitles(campaigns);
	for (const tab of getTabs()) {
		const campaignId = campaignIdFromVirtualPath(tab.path);
		const title = campaignTitleFor(campaignId);
		if (title && tab.title !== title) updateTab(tab.id, { title });
	}
}

export const useLabStore = create<LabState>((set, get) => ({
	machines: [],
	probesById: {},
	probingIds: {},
	campaigns: [],
	runsByCampaign: {},
	metricsByRun: {},
	wakeupHistory: [],
	loading: false,

	async loadMachines(vault = null) {
		const list = await callApiResult(() =>
			commands.labMachinesList(vault ?? null),
		);
		const machines = list.map(normMachine);
		set({ machines });
		return machines;
	},

	async saveMachine(machine) {
		const saved = normMachine(
			await callApiResult(() => commands.labMachineSave(machine)),
		);
		set((s) => {
			const idx = s.machines.findIndex((m) => m.id === saved.id);
			const machines =
				idx >= 0
					? s.machines.map((m, i) => (i === idx ? saved : m))
					: [...s.machines, saved];
			return { machines };
		});
		return saved;
	},

	async removeMachine(id) {
		const removed = await callApiResult(() => commands.labMachineRemove(id));
		if (removed) {
			set((s) => ({
				machines: s.machines.filter((m) => m.id !== id),
			}));
		}
		return removed;
	},

	async probeMachine(machineId, vault = null) {
		set((s) => ({ probingIds: { ...s.probingIds, [machineId]: true } }));
		try {
			const probe = normProbe(
				await callApiResult(() =>
					commands.labMachineProbe(vault ?? null, machineId),
				),
			);
			set((s) => ({
				probesById: { ...s.probesById, [machineId]: probe },
			}));
			return probe;
		} finally {
			set((s) => {
				const next = { ...s.probingIds };
				delete next[machineId];
				return { probingIds: next };
			});
		}
	},

	async probeAllMachines(vault = null) {
		const machines =
			get().machines.length > 0
				? get().machines
				: await get().loadMachines(vault);
		await Promise.allSettled(
			machines.map((m) => get().probeMachine(m.id, vault)),
		);
	},

	async loadCampaigns(vault) {
		set({ loading: true });
		try {
			const list = (
				await callApiResult(() => commands.labCampaignsList(vault))
			).map(normCampaign);
			const allRuns = (
				await callApiResult(() => commands.labRunList(vault, null))
			).map(normRun);
			const runsByCampaign: Record<string, LabRun[]> = {};
			for (const c of list) runsByCampaign[c.id] = [];
			for (const r of allRuns) {
				if (!runsByCampaign[r.campaignId]) runsByCampaign[r.campaignId] = [];
				runsByCampaign[r.campaignId].push(r);
			}
			set({ campaigns: list, runsByCampaign });
			syncCampaignTabs(list);
			return list;
		} finally {
			set({ loading: false });
		}
	},

	async loadCampaignDetail(vault, campaignId) {
		const raw = await callApiResult(() =>
			commands.labCampaignGet(vault, campaignId),
		);
		const campaign = normCampaign(raw.campaign);
		const runs = raw.runs.map(normRun);
		set((s) => {
			const idx = s.campaigns.findIndex((c) => c.id === campaign.id);
			const campaigns =
				idx >= 0
					? s.campaigns.map((c, i) => (i === idx ? campaign : c))
					: [campaign, ...s.campaigns];
			return {
				campaigns,
				runsByCampaign: { ...s.runsByCampaign, [campaign.id]: runs },
			};
		});
		syncCampaignTabs([campaign, ...get().campaigns]);
		return {
			campaign,
			runs,
			resultsTableRel: raw.resultsTableRel,
			studyNoteRel: raw.studyNoteRel,
		};
	},

	async createCampaign(args) {
		const created = normCampaign(
			await callApiResult(() =>
				commands.labCampaignCreate({
					...args,
					locale: args.locale ?? i18n.language,
				}),
			),
		);
		set((s) => ({
			campaigns: [created, ...s.campaigns],
			runsByCampaign: { ...s.runsByCampaign, [created.id]: [] },
		}));
		setCampaignTitle(created.id, created.title);
		return created;
	},

	async updateCampaign(args) {
		const updated = normCampaign(
			await callApiResult(() => commands.labCampaignUpdate(args)),
		);
		set((s) => ({
			campaigns: s.campaigns.map((c) => (c.id === updated.id ? updated : c)),
		}));
		syncCampaignTabs(get().campaigns);
		return updated;
	},

	async deleteCampaign(vault, campaignId) {
		const ok = await callApiResult(() =>
			commands.labCampaignDelete(vault, campaignId),
		);
		if (ok) {
			set((s) => {
				const runsByCampaign = { ...s.runsByCampaign };
				delete runsByCampaign[campaignId];
				return {
					campaigns: s.campaigns.filter((c) => c.id !== campaignId),
					runsByCampaign,
				};
			});
			removeCampaignTitle(campaignId);
		}
		return ok;
	},

	async proposeRun(args) {
		const run = normRun(
			await callApiResult(() => commands.labRunPropose(args)),
		);
		set((s) => ({
			runsByCampaign: mergeRunIntoMap(s.runsByCampaign, run),
		}));
		return run;
	},

	async startRun(args) {
		const run = normRun(await callApiResult(() => commands.labRunStart(args)));
		set((s) => ({
			runsByCampaign: mergeRunIntoMap(s.runsByCampaign, run),
		}));
		return run;
	},

	async loadRunMetrics(args) {
		const points = await callApiResult(() => commands.labRunMetrics(args));
		set((s) => ({
			metricsByRun: {
				...s.metricsByRun,
				[`${args.campaignId}/${args.runId}`]: points,
			},
		}));
		return points;
	},

	async cancelRun(args) {
		const run = normRun(await callApiResult(() => commands.labRunCancel(args)));
		set((s) => ({
			runsByCampaign: mergeRunIntoMap(s.runsByCampaign, run),
		}));
		return run;
	},

	async decideRun(args) {
		const run = normRun(await callApiResult(() => commands.labRunDecide(args)));
		set((s) => ({
			runsByCampaign: mergeRunIntoMap(s.runsByCampaign, run),
		}));
		return run;
	},

	async logMetric(args) {
		const run = normRun(await callApiResult(() => commands.labMetricLog(args)));
		set((s) => ({
			runsByCampaign: mergeRunIntoMap(s.runsByCampaign, run),
		}));
		await get().loadRunMetrics({
			vault: args.vault,
			campaignId: args.campaignId,
			runId: args.runId,
		});
		return run;
	},
}));

/** Subscribe to live run updates and wakeup briefings for one local vault. */
export function startLabListeners(vaultPath: string): () => void {
	const scope = createDisposableScope();

	const updates = events.labRunUpdated.listen((ev) => {
		if (!scope.isActive() || ev.payload.vault !== vaultPath) return;
		const run = normRun(ev.payload.run);
		useLabStore.setState((s) => ({
			runsByCampaign: mergeRunIntoMap(s.runsByCampaign, run),
		}));
		if (ev.payload.newMetricsCount > 0) {
			void useLabStore.getState().loadRunMetrics({
				vault: vaultPath,
				campaignId: run.campaignId,
				runId: run.id,
			});
		}
	});

	const wakeups = events.labWakeup.listen((ev) => {
		if (!scope.isActive() || ev.payload.vault !== vaultPath) return;
		const payload = ev.payload;
		useLabStore.setState((s) => ({
			wakeupHistory: [payload, ...s.wakeupHistory].slice(0, 50),
		}));
		if (payload.autonomy === "eln") {
			if (payload.status === "failed") {
				notifyError(
					i18n.t("experiments:notify.failed", {
						campaign: payload.campaignTitle,
						run: payload.runId,
					}),
				);
			} else {
				notifySuccess(
					i18n.t("experiments:notify.finished", {
						campaign: payload.campaignTitle,
						run: payload.runId,
					}),
				);
			}
			return;
		}
		// Copilot / AutoResearch: bring up the Agent rail and enqueue the Delta Briefing.
		void openRightTab("agent").then(() => {
			if (!scope.isActive()) return;
			agentSessionStore.getState().requestTurn({
				text: payload.briefing,
				providerSessionId: payload.agentSessionId ?? undefined,
				title: payload.campaignTitle,
				queueIfBusy: true,
			});
		});
	});

	scope.onDispose(toSafeDisposer(updates));
	scope.onDispose(toSafeDisposer(wakeups));
	void Promise.all([updates, wakeups])
		.then(async () => {
			if (scope.isActive())
				await callApiResult(() => commands.labStartPolling(vaultPath));
		})
		.catch((error) => {
			scope.dispose();
			console.warn("[lab] couldn't start polling", error);
		});
	return scope.dispose;
}
