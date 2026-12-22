/**
 * Typed Tauri command helper over the generated specta bindings
 * (`src/generated/bindings.ts`).
 *
 * Every fallible Host `#[tauri::command]` returns `Result<T, CommandError>`,
 * which specta wraps into `{ status: "ok", data: T } | { status: "error", error: ErrorBody }`.
 * {@link callCommand} unwraps that single uniform envelope and surfaces host
 * failures as an {@link ApiError} carrying `code` and `details`, so existing
 * try/catch + `notifyError` call sites behave unchanged.
 */

import type { ErrorBody, Json } from "@/generated/bindings";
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

/**
 * Invoke a typed Tauri command without throwing on `status === "error"`.
 * Still enforces the Tauri desktop guard so callers do not need manual `isTauri()`.
 */
export async function callCommandResult<T>(
	fn: () => Promise<TypedResult<T, ErrorBody>>,
	opts: CallApiOptions = {},
): Promise<TypedResult<T, ErrorBody>> {
	if (!isTauri()) {
		return {
			status: "error",
			error: {
				code: "desktop_only",
				message:
					opts.desktopOnly ??
					opts.fallback ??
					"This action requires the Tauri desktop app.",
				details: null,
			},
		};
	}
	try {
		return await fn();
	} catch (error) {
		const err = toCommandError(error, opts.fallback);
		return {
			status: "error",
			error: {
				code: err.code ?? "ipc_error",
				message: err.message,
				details: (err.details as Json | null | undefined) ?? null,
			},
		};
	}
}

/**
 * Fire-and-forget typed Tauri command that surfaces `CommandError` via warning
 * logs instead of silently discarding resolved `{ status: "error" }` envelopes.
 */
export function fireCommand<T>(
	fn: () => Promise<TypedResult<T, ErrorBody>>,
	label: string,
): Promise<boolean> {
	if (!isTauri()) return Promise.resolve(false);
	return fn().then(
		(res) => {
			if (res.status === "error") {
				console.warn(
					`[ipc] ${label} failed: ${res.error.message || res.error.code}`,
				);
				return false;
			}
			return true;
		},
		(error) => {
			console.warn(`[ipc] ${label} rejected:`, error);
			return false;
		},
	);
}
