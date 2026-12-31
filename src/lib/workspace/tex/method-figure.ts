import i18n from "@/i18n";
import { matchesVault } from "@/lib/core/path";
import { notifyTexProjectFilesChanged } from "@/lib/tex/project-index";
import { commitVaultText, readVaultFile } from "@/lib/vault/fs";
import { getVaultPath } from "@/lib/vault/store";
import { compileTexProject } from "@/lib/workspace/actions/tex-actions";
import { getTexEditor } from "@/lib/workspace/tex/editor-navigation";
import { flushTextEditorFor } from "@/lib/workspace/text-editor-flush";
import type { TexChange } from "@/lib/writing/method-figure/manuscript";

/** Validate every affected buffer before editing. One undo transaction per open file. */
export async function insertMethodFigure(
	vault: string,
	root: string,
	changes: TexChange[],
	signal: AbortSignal,
) {
	const conflict = () => new Error(i18n.t("latexBuild:figure.conflict"));
	const paths = [...new Set(changes.map((c) => c.path))];
	for (const { path, source } of changes) {
		const value =
			getTexEditor(path)?.state.doc.toString() ?? (await readVaultFile(path));
		if (value !== source) throw conflict();
	}
	for (const path of paths) {
		signal.throwIfAborted();
		if (!matchesVault(vault, getVaultPath())) throw conflict();
		const edits = changes
			.filter((c) => c.path === path)
			.sort((a, b) => a.from - b.from);
		const { source } = edits[0];
		const editor = getTexEditor(path);
		if (editor) {
			if (editor.state.doc.toString() !== source || editor.state.readOnly)
				throw conflict();
			editor.dispatch({
				changes: edits.map(({ from, to, insert }) => ({ from, to, insert })),
				userEvent: "input",
			});
			if (!(await flushTextEditorFor(path))) throw conflict();
		} else {
			const next = edits.reduceRight(
				(s, e) => s.slice(0, e.from) + e.insert + s.slice(e.to),
				source,
			);
			if (!(await commitVaultText(path, source, next))) throw conflict();
		}
	}
	notifyTexProjectFilesChanged(paths);
	signal.throwIfAborted();
	await compileTexProject(root);
}
