import { loadCustomProperties } from "@/lib/paper/custom-properties-store";
/**
 * Central lifecycle handler registration. The bus runs handlers serially in
 * registration order, so cross-handler ordering lives in this file.
 */

import i18n from "@/i18n";
import { clearAgentVaultState } from "@/lib/agent/agent-session-store";
import { rebaseAgentWindowForVaultSwitch } from "@/lib/agent/agent-window";
import { sessionMetaStore } from "@/lib/agent/session-meta-store";
import { closeZenWorkspace } from "@/lib/agent/zen-store";
import { commands } from "@/lib/core/bindings";
import { errorText } from "@/lib/core/error";
import { callApi, callApiResult } from "@/lib/core/ipc";
import { logger } from "@/lib/core/logger";
import { notifySuccess } from "@/lib/core/notify";
import { perfActive, perfFollow } from "@/lib/core/perf";
import { isTauri } from "@/lib/core/tauri";
import { lifecycle } from "@/lib/lifecycle";
import { jobTerminalCue } from "@/lib/lifecycle/job-cues";
import { notifyJobTerminal } from "@/lib/lifecycle/job-notifications";
import {
	noteCommittedLibraryList,
	noteCommittedPaths,
	noteCommittedRename,
	registerExternalLibraryReconciler,
} from "@/lib/lifecycle/refresh-wave";
import { registerSuggestionLifecycle } from "@/lib/navigator/suggestion-lifecycle";
import {
	dismissPaperBackfill,
	maybeShowPaperBackfill,
} from "@/lib/paper/backfill";
import {
	cancelSilentCitationBackfill,
	scheduleSilentCitationBackfill,
} from "@/lib/paper/citation-backfill";
import {
	clearLibraryVaultState,
	refreshLibrary,
} from "@/lib/paper/library-store";
import { reconcileExternalLibraryChange } from "@/lib/paper/library-sync";
import { clearAnnotationsVaultState } from "@/lib/pdf/annotations-store";
import { clearLayoutVaultState } from "@/lib/pdf/layout/store";
import { recommendArxiv } from "@/lib/recommend";
import { clearReviewVaultState, initVaultReview } from "@/lib/review/store";
import { isFeatureViewType } from "@/lib/shell/feature-window";
import {
	clearUiVaultState,
	setFeaturePoppedOut,
	setSettingsOpenState,
} from "@/lib/shell/ui-store";
import { playCue } from "@/lib/ui/sound";
import { seedVaultSkills } from "@/lib/vault/actions";
import { joinVaultPath } from "@/lib/vault/path";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import {
	currentVaultSession,
	getVaultPath,
	refreshTree,
	scheduleTreeRefresh,
} from "@/lib/vault/store";
import {
	clearWikiVaultState,
	trackInternalRenamePaths,
} from "@/lib/wiki/store";
import {
	refreshOpenPaperPdf,
	remapMovedWorkspacePaths,
	syncRenamedPaperTabs,
} from "@/lib/workspace/actions";

/**
 * Every webview receives the same broadcast job events. Audio belongs to the
 * main window only, otherwise two Web Audio contexts play the cue twice.
 * Resolved once at startup; jobs finish long after this settles.
 */
let jobAudioOwner = !isTauri();
if (isTauri()) {
	void import("@tauri-apps/api/window")
		.then(({ getCurrentWindow }) => {
			jobAudioOwner = getCurrentWindow().label === "main";
		})
		.catch(() => undefined);
}
function ownsJobAudioCues(): boolean {
	return jobAudioOwner;
}

export function registerLifecycleHandlers(): () => void {
	registerExternalLibraryReconciler(reconcileExternalLibraryChange);
	const unregisterSuggestions = registerSuggestionLifecycle();
	const offs = [
		// Full-document layout translation runs for minutes with the user
		// elsewhere, so its terminal state gets an audio cue. Other job kinds
		// stay visual: they are frequent and usually already on screen. The OS
		// notification is separately limited to unfocused windows.
		lifecycle.on("job:completed", (payload) => {
			const cue = jobTerminalCue("completed", payload.kind);
			if (cue && ownsJobAudioCues()) playCue(cue);
			notifyJobTerminal("completed", payload);
		}),
		lifecycle.on("job:failed", (payload) => {
			const cue = jobTerminalCue("failed", payload.kind);
			if (cue && ownsJobAudioCues()) playCue(cue);
			notifyJobTerminal("failed", payload);
		}),
		lifecycle.on("window:closed", ({ kind, view }) => {
			if (kind === "settings") {
				setSettingsOpenState(false);
				return;
			}
			if (kind === "feature" && isFeatureViewType(view)) {
				setFeaturePoppedOut(view, false);
			}
		}),
		lifecycle.on("vault:opened", async ({ vaultId }) => {
			const session = currentVaultSession();
			if (session.vaultPath !== vaultId) return;
			const clearState = () => {
				dismissPaperBackfill(vaultId);
				cancelSilentCitationBackfill(vaultId);
				clearLibraryVaultState();
				clearWikiVaultState();
				clearAgentVaultState();
				// A switch from inside the Agent window (the greeting's vault menu)
				// keeps the window up with a fresh greeting; every other switch drops
				// the old conversations and falls back to the reading workspace.
				const keepAgentWindow = rebaseAgentWindowForVaultSwitch();
				if (!keepAgentWindow) closeZenWorkspace();
				clearAnnotationsVaultState();
				clearReviewVaultState();
				clearLayoutVaultState();
				clearUiVaultState({ keepAgentWindow });
			};
			// The old window state must be gone before the next vault is published.
			const detach = session.onDispose(clearState);
			const opened = Promise.all([
				refreshTree(vaultId),
				refreshLibrary(),
				loadCustomProperties(vaultId),
			]);
			perfFollow(opened);
			if (!perfActive()) seedVaultSkills(vaultId);
			if (isTauri() && !isRemoteVaultHandle(vaultId)) {
				// Establish the Host scope before later handlers activate plugins.
				await callApi(() => commands.vaultHold(vaultId), {
					fallback: "vault hold failed",
				}).catch((e: unknown) => {
					logger.warn("vault hold failed", { error: errorText(e) });
				});
			}
			if (
				session.isActive() &&
				isTauri() &&
				!perfActive() &&
				!isRemoteVaultHandle(vaultId)
			) {
				void maybeShowPaperBackfill(vaultId);
				// Auto-ingest: adopt bare papers/ folders created while the app
				// was closed; the FS watcher only covers the live session.
				void callApiResult(
					() => commands.paperIngestReconcile({ vaultPath: vaultId }),
					{ fallback: "paper ingest reconcile failed" },
				).catch(() => undefined);
				// Warm today's arXiv ranking so the Plaza panel opens instantly. The
				// Host returns its stored same-day run untouched and exits early when
				// no embedding endpoint is configured, so this is usually free.
				void recommendArxiv({ vaultPath: vaultId }).catch(() => undefined);
				// Seed or sync vault-external review baselines for diff tracking.
				void initVaultReview(vaultId);
			}
			// The bus serializes Host release after hold, including a switch
			// that occurred while the hold IPC was pending.
			return () => {
				detach();
				if (session.isActive()) clearState();
				if (isTauri() && !isRemoteVaultHandle(vaultId)) {
					void callApi(() => commands.vaultRelease(vaultId), {
						fallback: "vault release failed",
					}).catch(() => undefined);
				}
			};
		}),
		lifecycle.on("paper:imported", ({ vaultId, paperId, path }) => {
			// `app.emit` broadcasts to every window; only react to the active vault.
			if (vaultId !== getVaultPath()) return;
			// The catalog row is already committed. Hold the list refresh and a
			// path-scoped wiki update until this import wave, including
			// recognition renames, goes idle. `path` is the real folder
			// (`papers/nlp/<id>`), not `papers/` plus the basename.
			const rel = path?.trim();
			const folder = rel ? rel : paperId ? `papers/${paperId}` : "";
			if (folder) {
				const abs = joinVaultPath(vaultId, folder);
				noteCommittedPaths([abs]);
				void syncRenamedPaperTabs(vaultId, abs);
				scheduleSilentCitationBackfill(vaultId, folder);
			} else {
				noteCommittedLibraryList();
				scheduleTreeRefresh();
			}
		}),
		lifecycle.on("paper:assets-ready", ({ vaultId, paperId, path }) => {
			if (vaultId !== getVaultPath()) return;
			const folder = path?.trim() || (paperId ? `papers/${paperId}` : "");
			// Re-list the parent so the paper row's hasTex/needsSource flags
			// are replaced too; refreshing only source/ leaves them stale.
			const abs = folder ? joinVaultPath(vaultId, folder) : null;
			scheduleTreeRefresh(abs ? [abs] : undefined);
			if (abs) void refreshOpenPaperPdf(abs);
			noteCommittedLibraryList();
		}),
		lifecycle.on("paper:renamed", (event) => {
			const { vaultId, oldPath, newPath, outcome } = event;
			if (vaultId !== getVaultPath()) return;
			// Session-to-paper edges follow the paper so a rename or merge never
			// strands a conversation.
			sessionMetaStore.getState().remapSessionPapers({
				vaultPath: vaultId,
				oldPaperId: event.oldPaperId,
				newPaperId: event.newPaperId,
				oldPath,
				newPath,
				merged: outcome === "merged",
			});
			const fromAbs = joinVaultPath(vaultId, oldPath);
			const toAbs = joinVaultPath(vaultId, newPath);
			// The Host performed this rename itself: suppress the watcher's
			// external-rename repair for its echoes (same window the UI move
			// flow uses, see `syncMovedPaths`).
			trackInternalRenamePaths([fromAbs, toAbs], Date.now() + 2000);
			if (outcome === "renamed") {
				remapMovedWorkspacePaths(fromAbs, toAbs, oldPath, newPath);
				void syncRenamedPaperTabs(vaultId, toAbs);
			}
			noteCommittedRename(fromAbs, toAbs);
			if (newPath) {
				scheduleSilentCitationBackfill(vaultId, newPath);
			}
			if (outcome === "merged") {
				notifySuccess(
					i18n.t("sidebar:papersLibrary.recognizeMerged", {
						id: event.newPaperId,
					}),
				);
			}
		}),
	];
	return () => {
		unregisterSuggestions();
		for (const off of offs) off();
		registerExternalLibraryReconciler(null);
	};
}
