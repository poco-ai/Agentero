import { readFile } from "@tauri-apps/plugin-fs";
import { commands } from "@/generated/bindings";
import { basenameOf } from "@/lib/core/path";
import { type ApiError, callCommand } from "@/lib/platform/ipc";
import { logOp } from "@/lib/platform/logger";
import type { FontKey } from "./types";

export type ReflowFontBytes = Record<FontKey, Uint8Array>;
export type ReflowFontsAsset = { bytes: ReflowFontBytes; fontSetId: string };

export class ReflowFontError extends Error {
	constructor(
		readonly kind: "download" | "integrity" | "cache",
		readonly file: string,
		cause: unknown,
	) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
	}
}

async function readFonts(): Promise<ReflowFontsAsset> {
	const files = await callCommand(() => commands.ensureReflowFonts()).catch(
		(error: ApiError) => {
			const file = (error.details as { file?: string } | undefined)?.file ?? "";
			throw new ReflowFontError(
				error.code === "reflow_font_cache"
					? "cache"
					: error.code === "reflow_font_integrity"
						? "integrity"
						: "download",
				file,
				error,
			);
		},
	);
	const entries = await Promise.all(
		Object.entries(files.paths).map(async ([key, path]) => {
			try {
				return [key, await readFile(path)] as const;
			} catch (error) {
				throw new ReflowFontError("cache", basenameOf(path), error);
			}
		}),
	);
	return {
		bytes: Object.fromEntries(entries) as ReflowFontBytes,
		fontSetId: files.fontSetId,
	};
}

let pending: Promise<ReflowFontsAsset> | undefined;
let idle: ReturnType<typeof setTimeout> | undefined;

export function loadReflowFonts(
	signal?: AbortSignal,
): Promise<ReflowFontsAsset> {
	signal?.throwIfAborted();
	clearTimeout(idle);
	pending ??= logOp("pdf.reflow.fonts", undefined, readFonts).catch((error) => {
		pending = undefined;
		throw error;
	});
	const current = pending;
	void current.then(
		() => {
			clearTimeout(idle);
			idle = setTimeout(() => {
				pending = undefined;
			}, 30_000);
		},
		() => {},
	);
	if (!signal) return current;
	// Only detach this reader. Other windows and the background build may be
	// waiting for the same Host download.
	return new Promise((resolve, reject) => {
		const abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
		current
			.then(resolve, reject)
			.finally(() => signal.removeEventListener("abort", abort));
	});
}
