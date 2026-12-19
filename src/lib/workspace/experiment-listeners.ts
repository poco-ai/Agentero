import { commands, events } from "@/generated/bindings";
import i18n from "@/i18n";
import { agentSessionStore } from "@/lib/agent/agent-session-store";
import { matchesVault } from "@/lib/core/path";
import { labStore, mergeRunIntoMap } from "@/lib/experiments/lab-store";
import { campaignIdFromVirtualPath } from "@/lib/experiments/path";
import { createDisposableScope } from "@/lib/lifecycle/scope";
import { callCommand } from "@/lib/platform/ipc";
import { notifyError, notifySuccess } from "@/lib/platform/notify";
import { isTauri } from "@/lib/platform/tauri";
import { listenWindowEventSafe } from "@/lib/platform/tauri-events";
import { getTabs, updateTab } from "@/lib/workspace/store";
import { openRightTab } from "@/lib/workspace/ui-window-actions";

/** Subscribe to live run updates and wakeup briefings for one local vault. */
export function startLabListeners(vaultPath: string): () => void {
	if (!isTauri()) return () => undefined;
	const scope = createDisposableScope();

	scope.onDispose(
		labStore.subscribe(({ campaigns }, previous) => {
			if (campaigns === previous.campaigns) return;
			for (const tab of getTabs()) {
				const id = campaignIdFromVirtualPath(tab.path);
				if (!id) continue;
				const title = campaigns.find((c) => c.id === id)?.title.trim();
				if (title && title !== tab.title) updateTab(tab.id, { title });
			}
		}),
	);
	const stopUpdates = listenWindowEventSafe(events.labRunUpdated, (payload) => {
		if (!scope.isActive() || !matchesVault(vaultPath, payload.vault)) return;
		const run = payload.run;
		labStore.setState((s) => ({
			runsByCampaign: mergeRunIntoMap(s.runsByCampaign, run),
		}));
		if (payload.newMetricsCount > 0) {
			void labStore.getState().loadRunMetrics({
				vault: vaultPath,
				campaignId: run.campaignId,
				runId: run.id,
			});
		}
	});

	const stopWakeups = listenWindowEventSafe(events.labWakeup, (payload) => {
		if (!scope.isActive() || !matchesVault(vaultPath, payload.vault)) return;
		labStore.setState((s) => ({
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

	let pollingStarted = false;
	scope.onDispose(stopUpdates);
	scope.onDispose(stopWakeups);
	scope.onDispose(() => {
		if (!pollingStarted) return;
		pollingStarted = false;
		void callCommand(() => commands.labStopPolling(vaultPath)).catch(
			() => undefined,
		);
	});
	void Promise.all([stopUpdates.ready, stopWakeups.ready])
		.then(async () => {
			if (!scope.isActive()) return;
			await callCommand(() => commands.labStartPolling(vaultPath));
			if (scope.isActive()) {
				pollingStarted = true;
			} else {
				void callCommand(() => commands.labStopPolling(vaultPath)).catch(
					() => undefined,
				);
			}
		})
		.catch((error) => {
			scope.dispose();
			console.warn("[lab] couldn't start polling", error);
		});
	return scope.dispose;
}
