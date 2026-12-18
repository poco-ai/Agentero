/**
 * Vault NOTES.md starter template (`.agentero/templates/NOTES.md`).
 * Used by the `custom` paperNoteMode; seeded on demand from Settings → General.
 */

import { commands } from "@/generated/bindings";
import { callCommand } from "@/lib/platform/ipc";

export type NotesTemplateSeedResult = {
	/** `false` when `.agentero/templates/NOTES.md` already exists. */
	created: boolean;
};

/** Seed the starter template in `vaultPath`; existing files are left untouched. */
export async function notesTemplateSeed(
	vaultPath: string,
): Promise<NotesTemplateSeedResult> {
	return callCommand(() => commands.notesTemplateSeed(vaultPath));
}
