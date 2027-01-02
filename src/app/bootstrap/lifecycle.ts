import { loadCustomProperties } from "@/lib/paper/custom-properties-store";

/**
 * Central lifecycle handler registration. The bus runs handlers serially in
 * registration order, so cross-handler ordering lives in this file.
 */

import {
	notifyJobTerminal,
	ownsJobTerminalNotification,
} from "@/app/bootstrap/job-notifications";
import { registerPdfTurnFinalizers } from "@/app/bootstrap/pdf-turn-finalizers";
import { registerPopoutVaultResets } from "@/app/bootstrap/popout-vault-reset";
import {
	noteCommittedLibraryList,
	noteCommittedPaths,
	noteCommittedRename,
	registerExternalLibraryReconciler,
} from "@/app/bootstrap/refresh-wave";
import { commands } from "@/generated/bindings";
import i18n from "@/i18n";
import { clearAgentVaultState } from "@/lib/agent/agent-session-store";
import { sessionMetaStore } from "@/lib/agent/session-meta-store";
import { closeZenWorkspace } from "@/lib/agent/zen-store";
import { matchesVault } from "@/lib/core/path";
import {
	reconcileProjectedJobsForVault,
	registerActiveVaultLookup,
} from "@/lib/jobs/job-center";
import { lifecycle, registerVaultReset, runVaultReset } from "@/lib/lifecycle";
import { jobTerminalCue } from "@/lib/lifecycle/job-cues";
import {
	dismissPaperBackfill,
	maybeShowPaperBackfill,
} from "@/lib/paper/backfill";
import {
	cancelSilentCitationBackfill,
	scheduleSilentCitationBackfill,
} from "@/lib/paper/citation-backfill";
import { refreshLibrary } from "@/lib/paper/library-store";
import { clearCitationDestKeyMapCache } from "@/lib/pdf/citation-dest-map";
import { callCommand } from "@/lib/platform/ipc";
import { notifySuccess } from "@/lib/platform/notify";
import { perfActive, perfFollow } from "@/lib/platform/perf";
import { isTauri } from "@/lib/platform/tauri";
import { recommendArxiv } from "@/lib/recommend";
import { initVaultReview } from "@/lib/review/store";
import {
	clearUiVaultState,
	setFeaturePoppedOut,
	setSettingsOpenState,
} from "@/lib/shell/ui-store";
import { startTexProjectIndex } from "@/lib/tex/project-index";
import { playCue } from "@/lib/ui/sound";
import { joinVaultPath } from "@/lib/vault/path";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import {
	currentVaultSession,
	getVaultPath,
	refreshTree,
	scheduleTreeRefresh,
} from "@/lib/vault/store";
import { holdWindowVault } from "@/lib/vault/window-hold";
import { trackInternalRenamePaths } from "@/lib/wiki/store";
import {
	refreshOpenPaperPdf,
	remapMovedWorkspacePaths,
	syncRenamedPaperTabs,
} from "@/lib/workspace/actions";
import { rebaseAgentWindowForVaultSwitch } from "@/lib/workspace/agent/agent-window";
import {
	clearAgentHandoffIncomplete,
	isFeatureViewType,
} from "@/lib/workspace/feature-window";
import { clearNoteRenameRequest } from "@/lib/workspace/paper-note-rename";
import { reconcileExternalLibraryChange } from "@/lib/workspace/papers/reconcile";
import { seedVaultSkills } from "@/lib/workspace/vault-actions";
import { clearWritingTreeVaultState } from "@/lib/writing/tree-target";

export function registerLifecycleHandlers(): () => void {
	registerActiveVaultLookup(getVaultPath);
	registerExternalLibraryReconciler(reconcileExternalLibraryChange);
	const offs = [
		registerPopoutVaultResets(),
		registerVaultReset({
			id: "paper:backfill",
			scope: "main",
			reset: ({ vaultId }) => {
				if (vaultId) dismissPaperBackfill(vaultId);
			},
		}),
		registerVaultReset({
			id: "paper:citation-backfill",
			scope: "main",
			reset: ({ vaultId }) => {
				if (vaultId) cancelSilentCitationBackfill(vaultId);
			},
		}),
		registerVaultReset({
			id: "agent:session",
			scope: "main",
			reset: clearAgentVaultState,
		}),
		registerVaultReset({
			id: "agent:zen",
			scope: "main",
			reset: ({ keepAgentWindow }) => {
				if (!keepAgentWindow) closeZenWorkspace();
			},
		}),
		registerVaultReset({
			id: "pdf:citation-dest-map",
			scope: "main",
			reset: clearCitationDestKeyMapCache,
		}),
		registerVaultReset({
			id: "writing:tree",
			scope: "main",
			reset: clearWritingTreeVaultState,
		}),
		registerVaultReset({
			id: "workspace:note-rename",
			scope: "main",
			reset: clearNoteRenameRequest,
		}),
		registerVaultReset({
			id: "shell:ui",
			scope: "main",
			reset: ({ keepAgentWindow }) => clearUiVaultState({ keepAgentWindow }),
		}),
		registerVaultReset({
			id: "jobs:projected",
			scope: "main",
			reset: () => reconcileProjectedJobsForVault(null),
		}),
		registerPdfTurnFinalizers(),
		startTexProjectIndex(),
		// Full-document layout translation runs for minutes with the user
		// elsewhere, so its terminal state gets an audio cue. Other job kinds
		// stay visual: they are frequent and usually already on screen. The OS
		// notification is separately limited to unfocused windows.
		lifecycle.on("job:completed", (payload) => {
			const cue = jobTerminalCue("completed", payload.kind);
			if (cue && ownsJobTerminalNotification(payload)) playCue(cue);
			notifyJobTerminal("completed", payload);
		}),
		lifecycle.on("job:failed", (payload) => {
			const cue = jobTerminalCue("failed", payload.kind);
			if (cue && ownsJobTerminalNotification(payload)) playCue(cue);
			notifyJobTerminal("failed", payload);
		}),
		lifecycle.on("window:closed", ({ kind, view }) => {
			if (kind === "settings") {
				setSettingsOpenState(false);
				return;
			}
			if (kind === "feature" && isFeatureViewType(view)) {
				if (view === "agent") clearAgentHandoffIncomplete();
				setFeaturePoppedOut(view, false);
			}
		}),
		lifecycle.on("vault:opened", async ({ vaultId }) => {
			const session = currentVaultSession();
			if (session.vaultPath !== vaultId) return;
			const clearState = () => {
				// A switch from inside the Agent window (the greeting's vault menu)
				// keeps the window up with a fresh greeting; every other switch drops
				// the old conversations and falls back to the reading workspace.
				const keepAgentWindow = rebaseAgentWindowForVaultSwitch();
				runVaultReset({ scope: "main", vaultId, keepAgentWindow });
			};
			// The old window state must be gone before the next vault is published.
			const detach = session.onDispose(clearState);
			reconcileProjectedJobsForVault(vaultId);
			const opened = Promise.all([
				refreshTree(vaultId),
				refreshLibrary(),
				loadCustomProperties(vaultId),
			]);
			perfFollow(opened);
			if (!perfActive()) seedVaultSkills(vaultId);
			// Establish the Host scope before plugins or background work.
			const held = await holdWindowVault(vaultId);
			if (
				session.isActive() &&
				isTauri() &&
				!perfActive() &&
				!isRemoteVaultHandle(vaultId)
			) {
				void maybeShowPaperBackfill(vaultId);
				// Auto-ingest: adopt bare papers/ folders created while the app
				// was closed; the FS watcher only covers the live session.
				void callCommand(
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
				void held?.release();
			};
		}),
		lifecycle.on("paper:imported", ({ vaultId, paperId, path }) => {
			// `app.emit` broadcasts to every window; only react to the active vault.
			const activeVault = getVaultPath();
			if (!activeVault || !matchesVault(activeVault, vaultId)) return;
			// The catalog row is already committed. Hold the list refresh and a
			// path-scoped wiki update until this import wave, including
			// recognition renames, goes idle. `path` is the real folder
			// (`papers/nlp/<id>`), not `papers/` plus the basename.
			const rel = path?.trim();
			const folder = rel ? rel : paperId ? `papers/${paperId}` : "";
			if (folder) {
				const abs = joinVaultPath(activeVault, folder);
				noteCommittedPaths([abs]);
				void syncRenamedPaperTabs(activeVault, abs);
				scheduleSilentCitationBackfill(activeVault, folder);
			} else {
				noteCommittedLibraryList();
				scheduleTreeRefresh();
			}
		}),
		lifecycle.on("paper:assets-ready", ({ vaultId, paperId, path }) => {
			const activeVault = getVaultPath();
			if (!activeVault || !matchesVault(activeVault, vaultId)) return;
			const folder = path?.trim() || (paperId ? `papers/${paperId}` : "");
			// Re-list the parent so the paper row's hasTex/needsSource flags
			// are replaced too; refreshing only source/ leaves them stale.
			const abs = folder ? joinVaultPath(activeVault, folder) : null;
			scheduleTreeRefresh(abs ? [abs] : undefined);
			if (abs) void refreshOpenPaperPdf(abs);
			noteCommittedLibraryList();
		}),
		lifecycle.on("paper:renamed", (event) => {
			const { vaultId, oldPath, newPath, outcome } = event;
			const activeVault = getVaultPath();
			if (!activeVault || !matchesVault(activeVault, vaultId)) return;
			// Session-to-paper edges follow the paper so a rename or merge never
			// strands a conversation.
			sessionMetaStore.getState().remapSessionPapers({
				vaultPath: activeVault,
				oldPaperId: event.oldPaperId,
				newPaperId: event.newPaperId,
				oldPath,
				newPath,
				merged: outcome === "merged",
			});
			const fromAbs = joinVaultPath(activeVault, oldPath);
			const toAbs = joinVaultPath(activeVault, newPath);
			// The Host performed this rename itself: suppress the watcher's
			// external-rename repair for its echoes (same window the UI move
			// flow uses, see `syncMovedPaths`).
			trackInternalRenamePaths([fromAbs, toAbs], Date.now() + 2000);
			if (outcome === "renamed") {
				remapMovedWorkspacePaths(fromAbs, toAbs, oldPath, newPath);
				void syncRenamedPaperTabs(activeVault, toAbs);
			}
			noteCommittedRename(fromAbs, toAbs);
			if (newPath) {
				scheduleSilentCitationBackfill(activeVault, newPath);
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
		for (const off of offs) off();
		registerExternalLibraryReconciler(null);
		registerActiveVaultLookup(null);
	};
}
