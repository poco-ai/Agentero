/**
 * Explicit git sync for one writing project. Each project under `thesis/` has
 * its own repository. Autosave does not call this.
 */

import { commands } from "@/lib/core/bindings";
import { callApi } from "@/lib/core/ipc";

export type {
	WritingGitCommit,
	WritingGitDiff,
	WritingGitFile,
	WritingGitLog,
	WritingSyncReport,
} from "@/lib/core/bindings";

export const syncWritingProject = (
	projectDir: string,
	remote: string,
	branch: string,
) => callApi(() => commands.writingSyncProject(projectDir, remote, branch));
export const loadWritingGitLog = (projectDir: string) =>
	callApi(() => commands.writingGitLog(projectDir));
export const loadWritingGitDiff = (projectDir: string, commit: string) =>
	callApi(() => commands.writingGitDiff(projectDir, commit));
export const restoreWritingRevision = (projectDir: string, commit: string) =>
	callApi(() => commands.writingGitRestore(projectDir, commit));
