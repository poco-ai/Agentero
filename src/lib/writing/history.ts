/**
 * Local writing history.
 *
 * Snapshots live in the app data directory, outside the vault, so a OneDrive
 * copy of the project is not the timeline. Autosave of a thesis source file
 * records one; identical text is skipped, and edits a couple of minutes apart
 * update the latest snapshot instead of adding another.
 */

import { appLocalDataDir, join } from "@tauri-apps/api/path";
import { readTextFile } from "@tauri-apps/plugin-fs";
import { createStore } from "zustand/vanilla";

import { basenameOf, normalizePath } from "@/lib/core/path";

export const HISTORY_COALESCE_MS = 120_000;
export const HISTORY_LIMIT = 80;
export const HISTORY_MAX_CHARS = 1_500_000;

export type HistoryEntry = {
	id: string;
	at: number;
	rel: string;
	bytes: number;
	hash: string;
};

export type SnapshotPlan =
	| { action: "skip" }
	| {
			action: "write";
			entry: HistoryEntry;
			entries: HistoryEntry[];
			dropIds: string[];
			replace: boolean;
	  };

export const writingFileReloadStore = createStore<{
	path: string;
	token: number;
}>(() => ({ path: "", token: 0 }));

/** Remount every open writing editor after a history restore wrote the files. */
export function reloadOpenWritingFiles(): void {
	writingFileReloadStore.setState((state) => ({
		path: "*",
		token: state.token + 1,
	}));
}

/** Clear pending reload path on vault switch while keeping monotonic token. */
export function clearWritingFileReloadVaultState(): void {
	writingFileReloadStore.setState((state) => ({
		path: "",
		token: state.token,
	}));
}

export function contentHash(text: string): string {
	let hash = 2166136261;
	for (let index = 0; index < text.length; index++) {
		hash ^= text.charCodeAt(index);
		hash = Math.imul(hash, 16777619);
	}
	return `${(hash >>> 0).toString(16)}:${text.length}`;
}

export function historyProjectKey(projectDir: string): string {
	const normalized = normalizePath(projectDir).toLowerCase();
	const name =
		basenameOf(projectDir)
			.toLowerCase()
			.replace(/[^a-z0-9._-]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 32) || "project";
	return `${name}-${contentHash(normalized).replaceAll(":", "-")}`;
}

export function safeProjectRel(rel: string): string | null {
	const parts = rel.split("/").filter((part) => part.length > 0);
	if (parts.length === 0) return null;
	if (parts.some((part) => part === "." || part === "..")) return null;
	return parts.join("/");
}

export function planSnapshot(
	entries: readonly HistoryEntry[],
	rel: string,
	content: string,
	now: number,
	id: string,
	force = false,
): SnapshotPlan {
	if (content.length > HISTORY_MAX_CHARS) return { action: "skip" };
	const safeRel = safeProjectRel(rel);
	if (!safeRel) return { action: "skip" };
	const hash = contentHash(content);
	const latest = [...entries].reverse().find((entry) => entry.rel === safeRel);
	if (latest?.hash === hash) return { action: "skip" };
	const replace =
		!force && latest != null && now - latest.at < HISTORY_COALESCE_MS;
	const entry: HistoryEntry = {
		id: replace && latest ? latest.id : id,
		at: now,
		rel: safeRel,
		bytes: content.length,
		hash,
	};
	const kept = replace
		? entries.filter((item) => item.id !== entry.id)
		: [...entries];
	const next = [...kept, entry];
	const dropIds: string[] = [];
	while (next.length > HISTORY_LIMIT) {
		const removed = next.shift();
		if (removed) dropIds.push(removed.id);
	}
	return {
		action: "write",
		entry,
		entries: next,
		dropIds,
		replace,
	};
}

async function historyDir(projectDir: string): Promise<string> {
	const root = await appLocalDataDir();
	return join(root, "writing-history", historyProjectKey(projectDir));
}

export async function readWritingSnapshot(
	projectDir: string,
	id: string,
): Promise<string> {
	if (!/^[a-z0-9-]+$/i.test(id)) throw new Error("invalid snapshot");
	const dir = await historyDir(projectDir);
	return readTextFile(await join(dir, `${id}.txt`));
}
