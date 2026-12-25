import { readFile, readTextFile, stat } from "@tauri-apps/plugin-fs";
import { commands } from "@/generated/bindings";
import i18n from "@/i18n";
import { normalizeLocalPath } from "@/lib/core/path";
import { callCommand } from "@/lib/platform/ipc";
import { isTauri } from "@/lib/platform/tauri";
import {
	parseRemoteJoinedPath,
	remoteCacheFile,
	remoteList,
	remoteMkdir,
	remoteReadText,
	remoteRemove,
	remoteWriteBytes,
	remoteWriteText,
} from "@/lib/vault/remote/remote-vault";

export { isMarkdownPath, isTextOpenable } from "./path-kinds";

export class NotVaultFileError extends Error {}

async function localFilePath(path: string): Promise<string> {
	const local = normalizeLocalPath(path);
	if (!(await stat(local)).isFile) {
		throw new NotVaultFileError(`Not a regular file: ${path}`);
	}
	return local;
}

// Remote handles are not plugin-fs paths. Check the SFTP entry before
// requesting text or populating the local blob cache.
async function requireRemoteFile(
	sessionId: string,
	rel: string,
): Promise<void> {
	const parts = splitVaultRel(rel);
	if (!parts) throw new NotVaultFileError("invalid remote path");
	const entries = await remoteList(sessionId, parts.parent);
	const entry = entries.find((item) => item.name === parts.name);
	if (!entry) throw new Error(`File not found: ${rel}`);
	if (!entry.isFile) throw new NotVaultFileError(`Not a regular file: ${rel}`);
}

export async function readVaultFile(path: string): Promise<string> {
	if (!isTauri()) {
		throw new Error(i18n.t("app:vault.readDesktopOnly"));
	}

	const remoteRead = parseRemoteJoinedPath(path);
	if (remoteRead) {
		await requireRemoteFile(remoteRead.sessionId, remoteRead.rel);
		return remoteReadText(remoteRead.sessionId, remoteRead.rel);
	}

	return readTextFile(await localFilePath(path));
}

/**
 * Read a local or remote Vault file into an owned byte array.
 *
 * No defensive copy: plugin-fs `readFile` already returns a `Uint8Array`
 * owning a fresh, exactly-sized ArrayBuffer per call. Duplicating it doubled
 * peak memory on large PDFs; callers that need a bare `ArrayBuffer` normalize
 * ownership themselves (see `localFileToArrayBuffer`).
 */
export async function readVaultBytes(
	path: string,
): Promise<Uint8Array<ArrayBuffer>> {
	if (!isTauri()) {
		throw new Error(i18n.t("app:vault.readDesktopOnly"));
	}

	const remoteRead = parseRemoteJoinedPath(path);
	if (remoteRead) {
		await requireRemoteFile(remoteRead.sessionId, remoteRead.rel);
		path = await remoteCacheFile(remoteRead.sessionId, remoteRead.rel);
	}
	return readFile(await localFilePath(path));
}

/** Write text file (creates parent dirs when possible). */
export async function writeVaultFile(
	path: string,
	content: string,
): Promise<void> {
	if (!isTauri()) {
		throw new Error(i18n.t("app:vault.writeDesktopOnly"));
	}

	const remoteWrite = parseRemoteJoinedPath(path);
	if (remoteWrite) {
		if (!remoteWrite.rel) throw new Error("invalid remote path");
		await remoteWriteText(remoteWrite.sessionId, remoteWrite.rel, content);
		return;
	}

	const { mkdir, writeTextFile } = await import("@tauri-apps/plugin-fs");
	path = normalizeLocalPath(path);
	const parent = path.replace(/[\\/][^\\/]+$/, "");
	if (parent && parent !== path) {
		try {
			await mkdir(parent, { recursive: true });
		} catch {
			// Parent may already exist
		}
	}
	await writeTextFile(path, content);
}

/**
 * Create a text file only when `path` is still missing.
 *
 * Returns `false` — writing nothing — when the target already exists, so a flow
 * that derives the path from user input (a wikilink target, a new note) can
 * never truncate a file that is already there. {@link writeVaultFile}
 * overwrites by design; that is only correct for content the user already sees.
 */
export async function createVaultFile(
	path: string,
	content: string,
): Promise<boolean> {
	if (!isTauri()) {
		throw new Error(i18n.t("app:vault.writeDesktopOnly"));
	}

	const remote = parseRemoteJoinedPath(path);
	if (remote) {
		if (!remote.rel) throw new Error("invalid remote path");
		if (await vaultPathExists(path)) return false;
		await remoteWriteText(remote.sessionId, remote.rel, content);
		return true;
	}

	const { mkdir, writeTextFile } = await import("@tauri-apps/plugin-fs");
	path = normalizeLocalPath(path);
	const parent = path.replace(/[\\/][^\\/]+$/, "");
	if (parent && parent !== path) {
		try {
			await mkdir(parent, { recursive: true });
		} catch {
			// Parent may already exist
		}
	}
	try {
		await writeTextFile(path, content, { createNew: true });
	} catch (error) {
		// `createNew` refuses an existing file: report that as "already there"
		// instead of surfacing a raw filesystem error.
		if (await vaultPathExists(path)) return false;
		throw error;
	}
	return true;
}

/** Write binary file (creates parent dirs when possible). Used for Markdown `./assets/` images. */
export async function writeVaultBytes(
	path: string,
	bytes: Uint8Array,
): Promise<void> {
	if (!isTauri()) {
		throw new Error(i18n.t("app:vault.writeDesktopOnly"));
	}

	const remote = parseRemoteJoinedPath(path);
	if (remote) {
		if (!remote.rel) throw new Error("invalid remote path");
		await remoteWriteBytes(remote.sessionId, remote.rel, bytes);
		return;
	}

	const { mkdir, writeFile } = await import("@tauri-apps/plugin-fs");
	path = normalizeLocalPath(path);
	const parent = path.replace(/[\\/][^\\/]+$/, "");
	if (parent && parent !== path) {
		try {
			await mkdir(parent, { recursive: true });
		} catch {
			// Parent may already exist
		}
	}
	await writeFile(path, bytes);
}

/**
 * Split a vault-relative path into parent dir + basename.
 * Empty `rel` (vault root) returns null.
 */
export function splitVaultRel(
	rel: string,
): { parent: string; name: string } | null {
	const normalized = rel.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
	if (!normalized) return null;
	const slash = normalized.lastIndexOf("/");
	if (slash === -1) return { parent: "", name: normalized };
	return {
		parent: normalized.slice(0, slash),
		name: normalized.slice(slash + 1),
	};
}

/**
 * Whether a local or remote vault path exists.
 *
 * Remote paths (`remote:<sessionId>/…`) must not use `@tauri-apps/plugin-fs`
 * `exists` — those are pseudo-handles outside the local FS scope and would
 * fail (or throw), blocking create on remote vaults (issue #152).
 */
export async function vaultPathExists(path: string): Promise<boolean> {
	if (!isTauri()) {
		throw new Error(i18n.t("app:vault.readDesktopOnly"));
	}

	const remote = parseRemoteJoinedPath(path);
	if (remote) {
		// Open session root always "exists".
		const parts = splitVaultRel(remote.rel);
		if (!parts) return true;
		try {
			const entries = await remoteList(remote.sessionId, parts.parent);
			return entries.some((e) => e.name === parts.name);
		} catch {
			// Missing parent → path does not exist.
			return false;
		}
	}

	const { exists } = await import("@tauri-apps/plugin-fs");
	return exists(normalizeLocalPath(path));
}

/** Create a directory (and parents) under the vault. */
export async function createVaultDirectory(path: string): Promise<void> {
	if (!isTauri()) {
		throw new Error(i18n.t("app:vault.writeDesktopOnly"));
	}

	const remote = parseRemoteJoinedPath(path);
	if (remote) {
		if (!remote.rel) throw new Error("invalid remote path");
		await remoteMkdir(remote.sessionId, remote.rel);
		return;
	}

	const { mkdir } = await import("@tauri-apps/plugin-fs");
	await mkdir(normalizeLocalPath(path), { recursive: true });
}

/**
 * Remove a file or directory under the vault.
 * Directories are removed recursively by default. Rollbacks can require an empty directory.
 * Remote vaults use SFTP remove (no recycle bin in MVP).
 */
export async function removeVaultPath(
	path: string,
	{ recursive = true } = {},
): Promise<void> {
	if (!isTauri()) {
		throw new Error(i18n.t("app:vault.writeDesktopOnly"));
	}
	const trimmed = path.trim();
	if (!trimmed || trimmed.startsWith("agentero:")) {
		throw new Error(i18n.t("sidebar:fileTree.deleteInvalid"));
	}
	const remote = parseRemoteJoinedPath(trimmed);
	if (remote) {
		if (!remote.rel) throw new Error("invalid remote path");
		await remoteRemove(remote.sessionId, remote.rel, recursive);
		return;
	}
	const { remove } = await import("@tauri-apps/plugin-fs");
	await remove(normalizeLocalPath(trimmed), { recursive });
}

// A null baseline is reserved for an explicit create, never a failed update.
export async function commitVaultText(
	path: string,
	expected: string | null,
	content: string,
): Promise<boolean> {
	if (parseRemoteJoinedPath(path)) {
		if (expected === null) return createVaultFile(path, content);
		// SFTP has no atomic compare-and-swap. Recheck immediately before writing.
		const current = await readVaultFile(path);
		if (current === content) return true;
		if (current !== expected) return false;
		await writeVaultFile(path, content);
		return true;
	}
	return callCommand(() =>
		commands.vaultCommitText(normalizeLocalPath(path), expected, content),
	);
}
