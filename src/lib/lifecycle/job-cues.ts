import type { JobKind } from "@/generated/bindings";

export type JobSoundCue = "done" | "error";

/**
 * Audio for background jobs. Only full-document layout translation earns a
 * cue: it runs for minutes and finishes while the user is elsewhere. Every
 * other kind stays visual — those jobs are frequent and usually on screen.
 */
export function jobTerminalCue(
	event: "completed" | "failed",
	kind: JobKind,
): JobSoundCue | null {
	if (kind !== "layoutTranslate") return null;
	return event === "failed" ? "error" : "done";
}
