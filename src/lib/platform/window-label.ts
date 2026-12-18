import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauri } from "@/lib/platform/tauri";

/** Tauri window label. Tests and non-Tauri callers share the primary label. */
export function currentWindowLabel(): string {
	if (!isTauri()) return "main";
	try {
		return getCurrentWindow().label || "main";
	} catch {
		return "main";
	}
}

/** Whether a window label belongs to a full workspace window (not a popout). */
export function isWorkspaceWindowLabel(label = currentWindowLabel()): boolean {
	return label === "main" || label.startsWith("agentero-");
}
