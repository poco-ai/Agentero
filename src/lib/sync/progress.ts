/**
 * Shared sync progress projection for the settings pane, the cloud-vault
 * restore card and the background-tasks HUD.
 *
 * Byte counters are the primary signal when the backend reports them; the
 * file counters remain the fallback for git, the WebDAV journal and stores
 * whose test doubles only know whole objects.
 */

import i18n from "@/i18n";
import { formatBytes } from "@/lib/core/background-tasks";
import { isSyncProgressPhase, type SyncProgressEvent } from "@/lib/sync/api";

function ratio(done: number, total: number): number | null {
	if (total <= 0) return null;
	return Math.min(Math.max(done / total, 0), 1);
}

function byteRatio(event: SyncProgressEvent): number | null {
	const { bytesDone, bytesTotal } = event;
	if (bytesDone == null || bytesTotal == null) return null;
	return ratio(bytesDone, bytesTotal);
}

/** Overall row progress for one sync pass (0–100). */
export function syncPhaseProgress(event: SyncProgressEvent): number | null {
	const { phase, current, total } = event;
	const progress = byteRatio(event) ?? ratio(current, total);
	switch (phase) {
		case "scan":
			return progress == null ? 2 : 5 * progress;
		case "pull":
			return 5;
		case "download":
			return progress == null ? 5 : 5 + 65 * progress;
		case "upload":
			return progress == null ? 70 : 70 + 25 * progress;
		case "finalize":
			return 95;
		default:
			return null;
	}
}

function bytePhaseLabel(phase: "scan" | "download" | "upload"): string {
	if (phase === "scan") return i18n.t("settings:sync.phase.scanning");
	if (phase === "download") return i18n.t("settings:sync.phase.downloading");
	return i18n.t("settings:sync.phase.uploading");
}

/**
 * Human status line. Byte phases append the file counter last so the HUD's
 * trailing-counter split keeps it visible while truncating the label.
 */
export function syncPhaseDetail(event: SyncProgressEvent): string | undefined {
	const { phase, current, total, bytesDone, bytesTotal, bytesPerSec } = event;
	if (!isSyncProgressPhase(phase)) return undefined;
	const fallback = () =>
		i18n.t(`settings:sync.phase.${phase}`, { current, total });
	if (phase !== "scan" && phase !== "download" && phase !== "upload") {
		return fallback();
	}
	if (bytesDone == null || bytesTotal == null || bytesTotal <= 0) {
		return fallback();
	}
	const parts = [
		bytePhaseLabel(phase),
		`${formatBytes(bytesDone)} / ${formatBytes(bytesTotal)}`,
	];
	if (bytesPerSec != null) {
		parts.push(`${formatBytes(bytesPerSec)}/s`);
	}
	parts.push(`${current}/${total}`);
	return parts.join(" · ");
}
