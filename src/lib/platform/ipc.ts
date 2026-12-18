/**
 * Typed Tauri command helper over the generated specta bindings
 * (`src/lib/core/bindings.ts`).
 *
 * Every fallible Host `#[tauri::command]` returns `Result<T, CommandError>`,
 * which specta wraps into `{ status: "ok", data: T } | { status: "error", error: ErrorBody }`.
 * {@link callCommand} unwraps that single uniform envelope and surfaces host
 * failures as an {@link ApiError} carrying `code` and `details`, so existing
 * try/catch + `notifyError` call sites behave unchanged.
 */

import type { ErrorBody } from "@/generated/bindings";
import { isTauri } from "@/lib/platform/tauri";

export type ApiError = Error & { code?: string; details?: unknown };

/** Unified IPC envelope produced by specta's `typedError` wrapper. */
export type TypedResult<T, E = ErrorBody> =
	| { status: "ok"; data: T }
	| { status: "error"; error: E };

export type CallApiOptions = {
	/** Error message when the Host error carries no message. */
	fallback?: string;
	/** When set, non-Tauri environments throw this message. */
	desktopOnly?: string;
};

function ensureDesktop(opts: CallApiOptions): void {
	if (isTauri()) return;
	throw new Error(
		opts.desktopOnly ??
			opts.fallback ??
			"This action requires the Tauri desktop app.",
	);
}

/** Normalize a Host `ErrorBody` (or raw IPC error) into an {@link ApiError}. */
export function toCommandError(error: unknown, fallback?: string): ApiError {
	if (error && typeof error === "object" && "message" in error) {
		const body = error as Partial<ErrorBody>;
		const thrown = new Error(
			body.message || fallback || "Host command failed",
		) as ApiError;
		if (typeof body.code === "string" && body.code) thrown.code = body.code;
		thrown.details = body.details;
		return thrown;
	}
	if (typeof error === "string" && error) {
		return new Error(error) as ApiError;
	}
	return new Error(fallback || "Host command failed") as ApiError;
}

/**
 * Unwrap a typed Tauri command returning `Result<T, CommandError>`;
 * throws an {@link ApiError} when `status === "error"`.
 */
export async function callCommand<T>(
	fn: () => Promise<TypedResult<T, ErrorBody>>,
	opts: CallApiOptions = {},
): Promise<T> {
	ensureDesktop(opts);
	const res = await fn();
	if (res.status === "error") throw toCommandError(res.error, opts.fallback);
	return res.data;
}
