/**
 * Experiment nodes: SSH hosts attached as remote workers.
 *
 * A node is a remote session (host + vault path) whose vault runs
 * `agentero node serve`. Saved nodes live in localStorage so they survive an
 * app restart, and startup re-attaches them **without** switching the
 * workspace — the vault switcher stays the only thing that opens a remote
 * vault as the workspace.
 */

import {
	commands,
	type NodeInfo,
	type NodeSnapshot,
	type NodeTarget,
	type RemoteBrowseResult,
	type RemoteProbeResult,
} from "@/lib/core/bindings";
import { callApiResult } from "@/lib/core/ipc";
import { logger } from "@/lib/core/logger";
import { readJsonStorage, writeJsonStorage } from "@/lib/core/storage";
import { isTauri } from "@/lib/core/tauri";
import { remoteDisconnect } from "@/lib/vault/remote/remote-vault";

export type SshTarget = {
	/** SSH destination as typed: `host`, `user@host` or a `~/.ssh/config` alias. */
	host: string;
	/** Optional user, only when the user fills it separately. */
	user?: string;
	/** Optional port; empty falls back to `~/.ssh/config`. */
	port?: number;
	/** Optional local private key path (`~` allowed). */
	identityFile?: string;
	/** Optional `ProxyJump` host. */
	proxyJump?: string;
};

export type SavedNode = SshTarget & {
	remotePath: string;
	label?: string;
};

export type NodeState = "online" | "no-daemon" | "offline";

const SAVED_NODES_KEY = "agentero-experiment-nodes";
const MAX_SAVED_NODES = 12;

function isSavedNode(value: unknown): value is SavedNode {
	if (!value || typeof value !== "object") return false;
	const entry = value as Record<string, unknown>;
	return (
		typeof entry.host === "string" &&
		entry.host.trim().length > 0 &&
		typeof entry.remotePath === "string" &&
		entry.remotePath.trim().length > 0 &&
		(entry.user === undefined || typeof entry.user === "string") &&
		(entry.port === undefined || typeof entry.port === "number") &&
		(entry.identityFile === undefined ||
			typeof entry.identityFile === "string") &&
		(entry.proxyJump === undefined || typeof entry.proxyJump === "string") &&
		(entry.label === undefined || typeof entry.label === "string")
	);
}

export function nodeKey(
	entry: Pick<SavedNode, "host" | "user" | "port" | "remotePath">,
): string {
	const user = entry.user?.trim() ?? "";
	const host = entry.host.trim();
	const path = entry.remotePath.trim();
	const port = entry.port ?? "";
	return `${host}\0${user}\0${port}\0${path}`;
}

/** `user@host` when a user was given; `host` may already carry one. */
export function nodeDestination(
	entry: Pick<SavedNode, "host" | "user">,
): string {
	const host = entry.host.trim();
	const user = entry.user?.trim();
	if (!user || host.includes("@")) return host;
	return `${user}@${host}`;
}

export function getSavedNodes(): SavedNode[] {
	const raw = readJsonStorage<unknown>(SAVED_NODES_KEY, []);
	if (!Array.isArray(raw)) return [];
	return raw.filter(isSavedNode).map((entry) => ({
		host: entry.host.trim(),
		user: entry.user?.trim() || undefined,
		port: entry.port,
		identityFile: entry.identityFile?.trim() || undefined,
		proxyJump: entry.proxyJump?.trim() || undefined,
		remotePath: entry.remotePath.trim(),
		label: entry.label?.trim() || undefined,
	}));
}

export function rememberNode(entry: SavedNode): SavedNode[] {
	const key = nodeKey(entry);
	const next = [
		entry,
		...getSavedNodes().filter((saved) => nodeKey(saved) !== key),
	].slice(0, MAX_SAVED_NODES);
	writeJsonStorage(SAVED_NODES_KEY, next);
	return next;
}

export function forgetNode(
	entry: Pick<SavedNode, "host" | "user" | "port" | "remotePath">,
): SavedNode[] {
	const key = nodeKey(entry);
	const next = getSavedNodes().filter((saved) => nodeKey(saved) !== key);
	writeJsonStorage(SAVED_NODES_KEY, next);
	return next;
}

export async function listNodes(): Promise<NodeTarget[]> {
	if (!isTauri()) return [];
	return (await callApiResult(() => commands.experimentsNodes())) ?? [];
}

export async function nodeSnapshot(sessionId: string): Promise<NodeSnapshot> {
	return callApiResult(() => commands.experimentsNodeSnapshot(sessionId));
}

export async function nodeInfo(sessionId: string): Promise<NodeInfo | null> {
	if (!isTauri()) return null;
	try {
		return await callApiResult(() => commands.experimentsNodeStatus(sessionId));
	} catch {
		return null;
	}
}

/**
 * Attach the session (no workspace switch). Callers dedupe with
 * [`findAttachedNode`] first — every `remote_node_attach` creates a new
 * session with its own SSH tunnel and work mirror.
 */
export async function attachNode(entry: SavedNode): Promise<NodeTarget> {
	const info = await callApiResult(() =>
		commands.remoteNodeAttach({
			host: entry.host.trim(),
			user: entry.user?.trim() || undefined,
			remotePath: entry.remotePath.trim(),
			port: entry.port,
			identityFile: entry.identityFile?.trim() || undefined,
			proxyJump: entry.proxyJump?.trim() || undefined,
		}),
	);
	return {
		sessionId: info.sessionId,
		destination: nodeDestination(entry),
		remotePath: info.remotePath,
		localSim: info.kind === "local-sim",
	};
}

export async function detachNode(sessionId: string): Promise<void> {
	await remoteDisconnect(sessionId);
}

/** Detect OS, CLI/agent runtimes and the home directory on one SSH host. */
export async function probeHost(target: SshTarget): Promise<RemoteProbeResult> {
	return callApiResult(() =>
		commands.remoteProbe({
			host: target.host.trim(),
			user: target.user?.trim() || undefined,
			port: target.port,
			identityFile: target.identityFile?.trim() || undefined,
			proxyJump: target.proxyJump?.trim() || undefined,
		}),
	);
}

/** Install the same-version agentero CLI on the remote host. */
export async function installRemoteCli(target: SshTarget): Promise<string> {
	return callApiResult(() =>
		commands.remoteInstallCli({
			host: target.host.trim(),
			user: target.user?.trim() || undefined,
			port: target.port,
			identityFile: target.identityFile?.trim() || undefined,
			proxyJump: target.proxyJump?.trim() || undefined,
		}),
	);
}

/** List sub-directories of one remote folder for the work-directory picker. */
export async function browseRemote(
	target: SshTarget,
	path: string,
): Promise<RemoteBrowseResult> {
	return callApiResult(() =>
		commands.remoteBrowse({
			host: target.host.trim(),
			user: target.user?.trim() || undefined,
			path: path || undefined,
			port: target.port,
			identityFile: target.identityFile?.trim() || undefined,
			proxyJump: target.proxyJump?.trim() || undefined,
		}),
	);
}

/** Match an attached session to a saved entry (host alias or `user@host`). */
export function findAttachedNode(
	nodes: NodeTarget[],
	entry: Pick<SavedNode, "host" | "user" | "port" | "remotePath">,
): NodeTarget | undefined {
	const destination = nodeDestination(entry);
	const host = entry.host.trim();
	const remotePath = entry.remotePath.trim();
	return nodes.find(
		(node) =>
			node.remotePath === remotePath &&
			(node.destination === destination || node.destination === host),
	);
}

let reconnectRun: Promise<void> | null = null;

/** Re-attach saved nodes once per launch; failures stay informational. */
export function ensureSavedNodesAttached(): Promise<void> {
	if (!isTauri()) return Promise.resolve();
	reconnectRun ??= attachSavedNodes().finally(() => {
		reconnectRun = null;
	});
	return reconnectRun;
}

async function attachSavedNodes(): Promise<void> {
	const saved = getSavedNodes();
	if (saved.length === 0) return;
	const attached = await listNodes().catch(() => [] as NodeTarget[]);
	for (const entry of saved) {
		if (findAttachedNode(attached, entry)) continue;
		try {
			await attachNode(entry);
		} catch (error) {
			logger.warn("experiment node re-attach failed", {
				host: entry.host,
				remotePath: entry.remotePath,
				error: String(error),
			});
		}
	}
}
