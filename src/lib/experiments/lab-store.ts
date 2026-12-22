import { createStore } from "zustand/vanilla";
import {
	type CampaignRecord_Serialize,
	commands,
	type LabCreateCampaignArgs,
	type LabMetricLogArgs,
	type LabProposeRunArgs,
	type LabRunDecideArgs,
	type LabRunKeyArgs,
	type LabUpdateCampaignArgs,
	type LabWakeupPayload,
	type MachineConfig,
	type MachineConfig_Serialize,
	type MachineProbe_Serialize,
	type MetricPoint,
	type RunRecord_Serialize,
} from "@/generated/bindings";
import i18n from "@/i18n";
import {
	removeCampaignTitle,
	setCampaignTitle,
	setCampaignTitles,
} from "@/lib/experiments/titles";
import { callCommand } from "@/lib/platform/ipc";

export type LabMachine = MachineConfig_Serialize;
export type LabProbe = MachineProbe_Serialize;
export type LabCampaign = CampaignRecord_Serialize;
export type LabRun = RunRecord_Serialize;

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

export function mergeRunIntoMap(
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

export const labStore = createStore<LabState>((set, get) => ({
	machines: [],
	probesById: {},
	probingIds: {},
	campaigns: [],
	runsByCampaign: {},
	metricsByRun: {},
	wakeupHistory: [],
	loading: false,

	async loadMachines(vault = null) {
		const machines = await callCommand(() =>
			commands.labMachinesList(vault ?? null),
		);

		set({ machines });
		return machines;
	},

	async saveMachine(machine) {
		const saved = await callCommand(() => commands.labMachineSave(machine));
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
		const removed = await callCommand(() => commands.labMachineRemove(id));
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
			const probe = await callCommand(() =>
				commands.labMachineProbe(vault ?? null, machineId),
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
			const list = await callCommand(() => commands.labCampaignsList(vault));
			const allRuns = await callCommand(() => commands.labRunList(vault, null));
			const runsByCampaign: Record<string, LabRun[]> = {};
			for (const c of list) runsByCampaign[c.id] = [];
			for (const r of allRuns) {
				if (!runsByCampaign[r.campaignId]) runsByCampaign[r.campaignId] = [];
				runsByCampaign[r.campaignId].push(r);
			}
			set({ campaigns: list, runsByCampaign });
			setCampaignTitles(list);
			return list;
		} finally {
			set({ loading: false });
		}
	},

	async loadCampaignDetail(vault, campaignId) {
		const raw = await callCommand(() =>
			commands.labCampaignGet(vault, campaignId),
		);
		const campaign = raw.campaign;
		const runs = raw.runs;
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
		setCampaignTitle(campaign.id, campaign.title);
		return {
			campaign,
			runs,
			resultsTableRel: raw.resultsTableRel,
			studyNoteRel: raw.studyNoteRel,
		};
	},

	async createCampaign(args) {
		const created = await callCommand(() =>
			commands.labCampaignCreate({
				...args,
				locale: args.locale ?? i18n.language,
			}),
		);
		set((s) => ({
			campaigns: [created, ...s.campaigns],
			runsByCampaign: { ...s.runsByCampaign, [created.id]: [] },
		}));
		setCampaignTitle(created.id, created.title);
		return created;
	},

	async updateCampaign(args) {
		const updated = await callCommand(() => commands.labCampaignUpdate(args));
		set((s) => ({
			campaigns: s.campaigns.map((c) => (c.id === updated.id ? updated : c)),
		}));
		setCampaignTitle(updated.id, updated.title);
		return updated;
	},

	async deleteCampaign(vault, campaignId) {
		const ok = await callCommand(() =>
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
		const run = await callCommand(() => commands.labRunPropose(args));
		set((s) => ({
			runsByCampaign: mergeRunIntoMap(s.runsByCampaign, run),
		}));
		return run;
	},

	async startRun(args) {
		const run = await callCommand(() => commands.labRunStart(args));
		set((s) => ({
			runsByCampaign: mergeRunIntoMap(s.runsByCampaign, run),
		}));
		return run;
	},

	async loadRunMetrics(args) {
		const points = await callCommand(() => commands.labRunMetrics(args));
		set((s) => ({
			metricsByRun: {
				...s.metricsByRun,
				[`${args.campaignId}/${args.runId}`]: points,
			},
		}));
		return points;
	},

	async cancelRun(args) {
		const run = await callCommand(() => commands.labRunCancel(args));
		set((s) => ({
			runsByCampaign: mergeRunIntoMap(s.runsByCampaign, run),
		}));
		return run;
	},

	async decideRun(args) {
		const run = await callCommand(() => commands.labRunDecide(args));
		set((s) => ({
			runsByCampaign: mergeRunIntoMap(s.runsByCampaign, run),
		}));
		return run;
	},

	async logMetric(args) {
		const run = await callCommand(() => commands.labMetricLog(args));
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
