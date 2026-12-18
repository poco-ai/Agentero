/**
 * The GitHub repository bound to one writing project.
 * Every project under `thesis/` keeps its own repository. The address stays on
 * this computer and is not written into the manuscript.
 */

import {
	readJsonStorage,
	type StorageLike,
	writeJsonStorage,
} from "@/lib/platform/storage";
import {
	normalizeBranch,
	parseGitHubRemote,
	type WritingGitHubSyncConfig,
} from "@/lib/writing/sync-config";
import { readWritingSyncPrefs } from "@/lib/writing/sync-prefs";

export {
	normalizeBranch,
	parseGitHubRemote,
	type WritingGitHubSyncConfig,
} from "@/lib/writing/sync-config";

export const WRITING_GITHUB_KEY = "agentero.writing.github.v1";

export type WritingGitHubLink = {
	remote: string;
	branch: string;
	label: string;
};

type StoredLink = {
	remote?: unknown;
	branch?: unknown;
};

/** Older builds stored one repository for the whole `thesis/` shelf. */
type StoredVault = StoredLink & {
	projects?: unknown;
};

/** Convert portable project settings into the link used by the Git runner. */
export function writingGitHubLinkFromConfig(
	config: WritingGitHubSyncConfig | null | undefined,
): WritingGitHubLink | null {
	if (!config) return null;
	const parsed = parseGitHubRemote(config.remote);
	const branch = normalizeBranch(config.branch);
	if (!parsed || !branch) return null;
	return { remote: parsed.remote, branch, label: parsed.label };
}

/**
 * Read settings saved by builds before they lived in the project manifest.
 * New writes use `agentero.project.json`; this keeps existing vaults working.
 */
export function readLegacyWritingGitHubSyncConfig(
	vaultPath: string,
	project: string,
	storage?: StorageLike | null,
): WritingGitHubSyncConfig | null {
	const link = readWritingGitHub(vaultPath, project, storage);
	if (!link) return null;
	const prefs = readWritingSyncPrefs(vaultPath, storage);
	return {
		remote: link.remote,
		branch: link.branch,
		mode: prefs.mode,
		intervalMinutes: prefs.intervalMinutes,
	};
}

/** Read one stored entry as a usable link; unknown shapes are ignored. */
function parseLink(item: StoredLink | undefined): WritingGitHubLink | null {
	if (!item || typeof item.remote !== "string") return null;
	if (typeof item.branch !== "string") return null;
	const parsed = parseGitHubRemote(item.remote);
	const branch = normalizeBranch(item.branch);
	if (!parsed || !branch) return null;
	return { remote: parsed.remote, branch, label: parsed.label };
}

function readProjects(item: StoredVault): Record<string, StoredLink> {
	if (!item.projects || typeof item.projects !== "object") return {};
	return item.projects as Record<string, StoredLink>;
}

/**
 * Repository bound to one project, keyed by its vault-relative folder
 * (`thesis/<project>`, or `thesis` for an older flat vault). The shelf key
 * still reads the single repository older builds stored.
 */
export function readWritingGitHub(
	vaultPath: string,
	project: string,
	storage?: StorageLike | null,
): WritingGitHubLink | null {
	const raw = readJsonStorage<Record<string, StoredVault>>(
		WRITING_GITHUB_KEY,
		{},
		storage,
	);
	const item = raw[vaultPath];
	if (!item) return null;
	const stored = parseLink(readProjects(item)[project]);
	if (stored) return stored;
	return project === "thesis" ? parseLink(item) : null;
}

export function writeWritingGitHub(
	vaultPath: string,
	project: string,
	link: WritingGitHubLink,
	storage?: StorageLike | null,
): void {
	const raw = readJsonStorage<Record<string, StoredVault>>(
		WRITING_GITHUB_KEY,
		{},
		storage,
	);
	const item = raw[vaultPath] ?? {};
	raw[vaultPath] = {
		...item,
		projects: { ...readProjects(item), [project]: link },
	};
	writeJsonStorage(WRITING_GITHUB_KEY, raw, storage);
}

/** Remove a legacy link so an explicit disconnect cannot fall back to it. */
export function clearWritingGitHub(
	vaultPath: string,
	project: string,
	storage?: StorageLike | null,
): void {
	const raw = readJsonStorage<Record<string, StoredVault>>(
		WRITING_GITHUB_KEY,
		{},
		storage,
	);
	const item = raw[vaultPath];
	if (!item) return;
	const projects = { ...readProjects(item) };
	delete projects[project];
	const next: StoredVault = { ...item, projects };
	if (project === "thesis") {
		delete next.remote;
		delete next.branch;
	}
	raw[vaultPath] = next;
	writeJsonStorage(WRITING_GITHUB_KEY, raw, storage);
}
