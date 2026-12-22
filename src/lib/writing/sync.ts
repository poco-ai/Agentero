/**
 * Explicit git sync for one writing project. Each project under `thesis/` has
 * its own repository. Autosave does not call this.
 */

import { commands } from "@/generated/bindings";
import { callCommand } from "@/lib/platform/ipc";

export type {
	WritingGitCommit,
	WritingGitDiff,
	WritingGitFile,
	WritingGitLog,
	WritingSyncReport,
} from "@/generated/bindings";

export const syncWritingProject = (
	projectDir: string,
	remote: string,
	branch: string,
) => callCommand(() => commands.writingSyncProject(projectDir, remote, branch));
export const loadWritingGitLog = (projectDir: string) =>
	callCommand(() => commands.writingGitLog(projectDir));
export const loadWritingGitDiff = (projectDir: string, commit: string) =>
	callCommand(() => commands.writingGitDiff(projectDir, commit));
export const restoreWritingRevision = (projectDir: string, commit: string) =>
	callCommand(() => commands.writingGitRestore(projectDir, commit));
