/** Stable cancel message suppressed by user-facing error toasts. */
export const BACKGROUND_TASK_CANCELLED_MESSAGE = "background task cancelled";

/** Coerce unknown thrown values into a display string. */
export function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Coerce unknown catch values into a non-empty display string with fallback. */
export function errorMessage(err: unknown, fallback = "Error"): string {
	if (err instanceof Error && err.message.trim()) return err.message;
	if (typeof err === "string" && err.trim()) return err;
	if (err != null && String(err).trim()) return String(err);
	return fallback;
}
