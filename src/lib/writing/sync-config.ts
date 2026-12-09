/**
 * Portable GitHub sync settings stored in `agentero.project.json`.
 * Validation is shared by the manifest parser and the settings UI.
 */

export const WRITING_SYNC_INTERVALS = [5, 15, 30, 60] as const;

export type WritingSyncMode = "manual" | "onCompile" | "interval";

export type WritingGitHubSyncConfig = {
	remote: string;
	branch: string;
	mode: WritingSyncMode;
	intervalMinutes: number;
};

export const DEFAULT_WRITING_SYNC_PREFS = {
	mode: "onCompile",
	intervalMinutes: 15,
} as const;

export function parseGitHubRemote(
	input: string,
): { remote: string; label: string } | null {
	const text = input.trim().replace(/\/+$/, "");
	if (!text || /[?#\s]/.test(text)) return null;
	let rest = "";
	if (text.startsWith("https://github.com/")) {
		rest = text.slice("https://github.com/".length);
	} else if (text.startsWith("git@github.com:")) {
		rest = text.slice("git@github.com:".length);
	} else if (text.startsWith("github.com/")) {
		rest = text.slice("github.com/".length);
	} else {
		return null;
	}
	if (rest.endsWith(".git")) rest = rest.slice(0, -4);
	const parts = rest.split("/");
	if (parts.length !== 2) return null;
	const [owner, repo] = parts;
	if (!owner || !repo || !isGitHubName(owner) || !isGitHubName(repo))
		return null;
	return {
		remote: `https://github.com/${owner}/${repo}.git`,
		label: `${owner}/${repo}`,
	};
}

export function normalizeBranch(input: string): string | null {
	const text = input.trim();
	if (
		!text ||
		text.length > 100 ||
		text.startsWith("-") ||
		text.startsWith("/") ||
		text.endsWith("/") ||
		text.includes("..") ||
		text.includes("@")
	) {
		return null;
	}
	if (!/^[A-Za-z0-9._/-]+$/.test(text)) return null;
	return text;
}

/** Missing schedule fields use the same defaults as the legacy preferences. */
export function parseWritingGitHubSyncConfig(
	value: unknown,
): WritingGitHubSyncConfig | null {
	if (!value || typeof value !== "object") return null;
	const record = value as Record<string, unknown>;
	if (typeof record.remote !== "string" || typeof record.branch !== "string")
		return null;
	const parsed = parseGitHubRemote(record.remote);
	const branch = normalizeBranch(record.branch);
	if (!parsed || !branch) return null;
	const mode =
		record.mode === "manual" ||
		record.mode === "onCompile" ||
		record.mode === "interval"
			? record.mode
			: DEFAULT_WRITING_SYNC_PREFS.mode;
	const intervalMinutes = WRITING_SYNC_INTERVALS.find(
		(item) => item === record.intervalMinutes,
	);
	return {
		remote: parsed.remote,
		branch,
		mode,
		intervalMinutes:
			intervalMinutes ?? DEFAULT_WRITING_SYNC_PREFS.intervalMinutes,
	};
}

function isGitHubName(name: string): boolean {
	if (!name || name.length > 100 || name === "." || name === "..") return false;
	return /^[A-Za-z0-9._-]+$/.test(name);
}
