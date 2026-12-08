/**
 * OS notification copy for terminal background jobs.
 *
 * Jobs broadcast their terminal fact to every webview; only the main window
 * notifies, and {@link notifySystem} still drops the event while that window
 * is focused. Kinds that are internal housekeeping (page count, wiki reindex,
 * LaTeX compile) stay out — they are either instant or already reported in
 * the surface that started them.
 */

import i18n from "@/i18n";
import type {
	JobKind,
	JobTerminalPayload_Deserialize,
} from "@/lib/core/bindings";
import { isTauri } from "@/lib/core/tauri";
import { paperTaskLabel } from "@/lib/paper/task-label";
import { notifySystem } from "@/lib/system/notifications";

/** Resolved once: jobs broadcast to every window, so one window reports. */
let mainWindowOwner: Promise<boolean> | null = null;

function isMainWindow(): Promise<boolean> {
	if (!isTauri()) return Promise.resolve(false);
	mainWindowOwner ??= import("@tauri-apps/api/window")
		.then(({ getCurrentWindow }) => getCurrentWindow().label === "main")
		.catch(() => false);
	return mainWindowOwner;
}

/** Localized action name; `undefined` for kinds that never notify. */
function jobNotificationTitle(kind: JobKind): string | undefined {
	switch (kind) {
		case "downloadAssets":
			return i18n.t("app:tasks.downloadPaper");
		case "layoutAnalyze":
			return i18n.t("app:tasks.layoutAnalysis");
		case "layoutTranslate":
			return i18n.t("app:tasks.layoutTranslate");
		case "parseRefs":
			return i18n.t("app:tasks.parseRefs");
		case "parseBody":
			return i18n.t("app:tasks.pdfParse");
		case "recognizeMetadata":
			return i18n.t("app:tasks.recognizeMeta");
		case "import":
			return i18n.t("app:tasks.lookupImport");
		case "connectorSync":
			return i18n.t("app:notifications.connectorTitle");
		case "modelDownload":
			return i18n.t("app:tasks.layoutModelDownload");
		case "citingScan":
			return i18n.t("app:tasks.citingScan");
		case "libraryIo":
			return i18n.t("app:notifications.libraryIoTitle");
		case "metadataRefresh":
			return i18n.t("sidebar:papersLibrary.refreshMetadataTaskTitle");
		case "jevSmartHighlights":
			return i18n.t("app:tasks.jevSmartHighlights");
		default:
			return undefined;
	}
}

export function notifyJobTerminal(
	outcome: "completed" | "failed",
	payload: JobTerminalPayload_Deserialize,
): void {
	const title = jobNotificationTitle(payload.kind);
	if (!title) return;
	void isMainWindow().then((owns) => {
		if (!owns) return;
		const subject = payload.paperId
			? paperTaskLabel(`papers/${payload.paperId}`)
			: undefined;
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
	});
}
