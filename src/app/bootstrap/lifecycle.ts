import { loadCustomProperties } from "@/lib/paper/custom-properties-store";

/**
 * Central lifecycle handler registration. The bus runs handlers serially in
 * registration order, so cross-handler ordering lives in this file.
 */

import {
	notifyJobTerminal,
	ownsJobTerminalNotification,
} from "@/app/bootstrap/job-notifications";
import {
	noteCommittedLibraryList,
	noteCommittedPaths,
	noteCommittedRename,
	registerExternalLibraryReconciler,
} from "@/app/bootstrap/refresh-wave";
import { commands } from "@/generated/bindings";
import i18n from "@/i18n";
import { clearAgentVaultState } from "@/lib/agent/agent-session-store";
import { rebaseAgentWindowForVaultSwitch } from "@/lib/agent/agent-window";
import {
	type AgentTurnFinalizationOutcome,
	registerAgentTurnFinalizer,
} from "@/lib/agent/runtime/turn-finalizers";
import { sessionMetaStore } from "@/lib/agent/session-meta-store";
import { closeZenWorkspace } from "@/lib/agent/zen-store";
import { matchesVault } from "@/lib/core/path";
import { startLabListeners } from "@/lib/experiments/lab-store";
import {
	reconcileProjectedJobsForVault,
	registerActiveVaultLookup,
} from "@/lib/jobs/job-center";
import { lifecycle } from "@/lib/lifecycle";
import { jobTerminalCue } from "@/lib/lifecycle/job-cues";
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
import {
	completeTrace,
	failTrace,
	readPdfVisualTrace,
	takePendingVisualTraces,
	writePdfVisualTrace,
} from "@/lib/pdf/agent-trace";
import { clearAnnotationsVaultState } from "@/lib/pdf/annotations-store";
import {
	appendAskAssistantMessage,
	readPdfAskThread,
	takePendingAskThreads,
	writePdfAskThread,
} from "@/lib/pdf/ask";
import { clearLayoutVaultState } from "@/lib/pdf/layout/store";
import { callCommand } from "@/lib/platform/ipc";
import { perfActive, perfFollow } from "@/lib/platform/perf";
import { isTauri } from "@/lib/platform/tauri";
import { recommendArxiv } from "@/lib/recommend";
import { clearReviewVaultState, initVaultReview } from "@/lib/review/store";
import {
	clearAgentHandoffIncomplete,
	isFeatureViewType,
} from "@/lib/shell/feature-window";
import { notifySuccess } from "@/lib/shell/notify";
import {
	clearUiVaultState,
	setFeaturePoppedOut,
	setSettingsOpenState,
} from "@/lib/shell/ui-store";
import {
	clearTexProjectIndexVaultState,
	startTexProjectIndex,
} from "@/lib/tex/project-index";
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
import { holdWindowVault } from "@/lib/vault/window-hold";
import {
	clearWikiVaultState,
	trackInternalRenamePaths,
} from "@/lib/wiki/store";
import {
	refreshOpenPaperPdf,
	remapMovedWorkspacePaths,
	syncRenamedPaperTabs,
} from "@/lib/workspace/actions";

async function finalizePdfVisualTraces(
	runtimeSessionId: string,
	outcome: AgentTurnFinalizationOutcome,
): Promise<void> {
	const pending = takePendingVisualTraces(runtimeSessionId);
	if (!pending.length) return;
	await Promise.all(
		pending.map(async ({ paperAbsPath, traceId }) => {
			try {
				const current = await readPdfVisualTrace(paperAbsPath, traceId);
				if (!current) return;
				const next =
					outcome.kind === "completed"
						? completeTrace(current, {
								providerSessionId: outcome.providerSessionId ?? undefined,
								answerSnapshot: outcome.answerSnapshot,
								sources: outcome.sources,
							})
						: failTrace(current, {
								error: outcome.error,
								providerSessionId: outcome.providerSessionId ?? undefined,
								answerSnapshot: outcome.answerSnapshot,
							});
				await writePdfVisualTrace(paperAbsPath, next);
			} catch {
				// Trace persistence is best-effort; chat already settled.
			}
		}),
	);
}

async function finalizePdfAskThreads(
	runtimeSessionId: string,
	outcome: AgentTurnFinalizationOutcome,
): Promise<void> {
	const pending = takePendingAskThreads(runtimeSessionId);
	if (!pending.length) return;
	const content =
		outcome.kind === "completed"
			? (outcome.answerSnapshot ?? "").trim()
			: (outcome.answerSnapshot ?? outcome.error).trim() || outcome.error;
	if (!content) return;
	const sources =
		outcome.kind === "completed" && outcome.sources?.length
			? outcome.sources.map((uri) => ({ uri }))
			: undefined;
	await Promise.all(
		pending.map(async ({ paperAbsPath, threadId }) => {
			try {
				const current = await readPdfAskThread(paperAbsPath, threadId);
				if (!current) return;
				const next = appendAskAssistantMessage(current, {
					content,
					agentSessionId: runtimeSessionId,
					sources,
				});
				await writePdfAskThread(paperAbsPath, next);
			} catch {
				// Ask card persistence is best-effort; chat already settled.
			}
		}),
	);
}

export function registerLifecycleHandlers(): () => void {
	registerActiveVaultLookup(getVaultPath);
	registerExternalLibraryReconciler(reconcileExternalLibraryChange);
	const offs = [
		registerAgentTurnFinalizer(finalizePdfVisualTraces),
		registerAgentTurnFinalizer(finalizePdfAskThreads),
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
				clearTexProjectIndexVaultState();
				clearUiVaultState({ keepAgentWindow });
				reconcileProjectedJobsForVault(null);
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
			const stopLab =
				held && session.isActive() ? startLabListeners(vaultId) : undefined;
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
				stopLab?.();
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
