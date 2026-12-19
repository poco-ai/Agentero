/**
 * OS notification copy and single-owner routing for terminal background jobs.
 *
 * Jobs broadcast their terminal fact to every webview. Ownership is decided
 * synchronously from the window label, the active vault, and Host's
 * deterministic `notifyWindow` field (preferring `"main"` among workspaces
 * holding the job's vault, falling back to a secondary workspace when `"main"`
 * holds another vault or is closed). {@link notifySystem} still suppresses the
 * OS alert while that owning window is focused. Only non-notifiable kinds
 * (such as `latexCompile`, reported inline in the writing toolbar) stay out.
 */

import type {
	JobKind,
	JobTerminalPayload_Deserialize,
} from "@/generated/bindings";
import i18n from "@/i18n";
import { matchesVault } from "@/lib/core/path";
import { JOB_UI_META } from "@/lib/jobs/job-meta";
import { paperTaskLabel } from "@/lib/paper/task-label";
import {
	currentWindowLabel,
	isWorkspaceWindowLabel,
} from "@/lib/platform/window-label";
import { notifySystem } from "@/lib/system/notifications";
import { getVaultPath } from "@/lib/vault/store";

/**
 * Whether this window owns audio cues and OS notifications for a terminal job.
 * Guarantees each vault-scoped or global job notifies at most one workspace
 * window even across multi-vault / multi-window sessions.
 */
export function ownsJobTerminalNotification(
	payload: Pick<JobTerminalPayload_Deserialize, "vaultId" | "notifyWindow">,
): boolean {
	const label = currentWindowLabel();
	if (!isWorkspaceWindowLabel(label)) return false;
	const vaultId = payload.vaultId?.trim() ?? "";
	if (vaultId && !matchesVault(getVaultPath(), vaultId)) {
		return false;
	}
	const owner = payload.notifyWindow?.trim();
	if (owner) return owner === label;
	// Fallback when a synthetic/legacy payload omits `notifyWindow`: global jobs
	// belong to `"main"`, vault-scoped jobs belong to the matching workspace.
	return vaultId ? true : label === "main";
}

/** Localized action name; `undefined` for kinds that never notify. */
export function jobNotificationTitle(kind: JobKind): string | undefined {
	const meta = JOB_UI_META[kind];
	return "notifyTitleKey" in meta ? i18n.t(meta.notifyTitleKey) : undefined;
}

export function notifyJobTerminal(
	outcome: "completed" | "failed",
	payload: JobTerminalPayload_Deserialize,
): void {
	const title = jobNotificationTitle(payload.kind);
	if (!title || !ownsJobTerminalNotification(payload)) return;
	const paperRel =
		payload.paperPath?.trim() ||
		(payload.paperId ? `papers/${payload.paperId}` : undefined);
	const subject = paperRel ? paperTaskLabel(paperRel) : undefined;
	const status =
		outcome === "completed"
			? i18n.t("app:notifications.done")
			: payload.error?.trim()
				? i18n.t("app:notifications.failedWith", {
						error: payload.error.trim(),
					})
				: i18n.t("app:notifications.failed");
	void notifySystem({
		title,
		body: [subject, status].filter(Boolean).join(" · "),
		key: `job:${payload.jobId}:${outcome}`,
	});
}
