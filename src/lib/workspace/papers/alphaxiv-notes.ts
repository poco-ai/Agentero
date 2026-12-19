import { commands } from "@/generated/bindings";
import i18n from "@/i18n";
import { matchesVault } from "@/lib/core/path";
import { notesPathForPaper } from "@/lib/paper/paths";
import {
	mergeAnnotationItems,
	readAnnotationSnapshot,
} from "@/lib/pdf/highlight/annotation-store";
import { enqueueAnnotationSave } from "@/lib/pdf/highlight/annotation-sync";
import { callCommand } from "@/lib/platform/ipc";
import { joinVaultPath } from "@/lib/vault";
import { getVaultPath } from "@/lib/vault/store";
import {
	type AlphaXivNotesSummary,
	annotationSourceIds,
	planAlphaXivNotes,
} from "@/lib/workspace/papers/alphaxiv-notes-plan";
import { updateMarkdownOnDisk } from "@/lib/workspace/persistence";

export async function importAlphaXivNotes(input: {
	vaultPath: string;
	path: string;
	paperGroupId: string;
	arxivId: string;
}): Promise<AlphaXivNotesSummary> {
	const { vaultPath, path, paperGroupId, arxivId } = input;
	const records = await callCommand(() =>
		commands.alphaxivPrepareNotes(vaultPath, path, paperGroupId, arxivId),
	);
	if (!matchesVault(getVaultPath(), vaultPath))
		throw new Error(i18n.t("sidebar:alphaxivImport.noVault"));
	let summary = { added: 0, existing: 0, excerpts: 0 };
	if (!records.length) return summary;
	const paperDir = joinVaultPath(vaultPath, path);
	await enqueueAnnotationSave(paperDir, async () => {
		const sourceIds = annotationSourceIds(
			(await readAnnotationSnapshot(paperDir)).items,
		);
		let plan: ReturnType<typeof planAlphaXivNotes> | undefined;
		await updateMarkdownOnDisk(
			notesPathForPaper(paperDir),
			(current) => {
				plan = planAlphaXivNotes(current, records, arxivId, sourceIds);
				return plan.markdown;
			},
			i18n.t("sidebar:alphaxivImport.notesDirty"),
		);
		if (!plan) return;
		summary = plan.summary;
		const { incoming } = plan;
		if (incoming.size) {
			const saved = await mergeAnnotationItems(
				paperDir,
				(disk) => {
					const current = annotationSourceIds(disk);
					const fresh = [...incoming].filter(([id]) => !current.has(id));
					const items = fresh.flatMap(([, items]) => items);
					return {
						items: items.length ? disk.concat(items) : disk,
						result: fresh.length,
					};
				},
				vaultPath,
			);
			summary.added += saved;
			summary.existing += incoming.size - saved;
		}
	});
	return summary;
}
