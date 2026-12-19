/**
 * Notes-tab switcher. A paper folder can hold more than one note, but a notes
 * surface shows one at a time — opening another one replaces it in place. This
 * menu lists the paper's notes so switching stays on the tab instead of a
 * detour through the file tree.
 *
 * Shared by the main workspace notes column and the right rail's notes tabs:
 * both read the same paper folder and the same last-opened record, and each
 * supplies the action that swaps the note in its own surface.
 *
 * Rendered only on paper-note tabs, and only once the paper actually has more
 * than one note, so single-note papers keep the plain tab.
 */

import { ChevronDown, FilePlus2, NotebookPen } from "lucide-react";
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useVaultStore } from "@/hooks/use-app-stores";
import { contextPathIcon } from "@/lib/agent/context-path-icon";
import { basenameOf } from "@/lib/core/path";
import { createNoteInFolder } from "@/lib/workspace/vault-actions";
import { isMarkdownPath } from "@/lib/vault/path-kinds";
import { switchPaperNote } from "@/lib/workspace/actions";
import { requestNoteRename } from "@/lib/workspace/paper-note-rename";
import {
	isMainPaperNote,
	paperNotePaths,
	paperNotesDir,
} from "@/lib/workspace/paper-notes";
import { getTabs } from "@/lib/workspace/store";
import {
	type DocTab,
	findCanonicalTab,
	normalizeTabPath,
} from "@/lib/workspace/tabs";

type NoteEntry = {
	path: string;
	key: string;
	label: string;
	main: boolean;
};

/** Note name as shown in the menu: no `.md`, the main note keeps its label. */
function noteLabel(path: string, main: boolean, mainLabel: string): string {
	if (main) return mainLabel;
	return basenameOf(path).replace(/\.md$/i, "");
}

export type PaperNoteMenuProps = {
	/** Canonical note of the paper (`…/NOTES.md`). */
	notesPath: string;
	/** Note currently shown by this surface. */
	currentPath: string;
	/** Menu heading: the paper's title, or the folder name before metadata. */
	paperTitle: string;
	/** Only list notes this surface renders (the rail's notes pane is Markdown). */
	markdownOnly?: boolean;
	/** Swap this surface to `path`; called with an entry different from `currentPath`. */
	onSelect: (path: string) => void;
	/** Create a note beside the others; omit to hide the action. */
	onCreate?: () => void;
};

export function PaperNoteMenu({
	notesPath,
	currentPath,
	paperTitle,
	markdownOnly = false,
	onSelect,
	onCreate,
}: PaperNoteMenuProps) {
	const { t } = useTranslation("app");
	const tree = useVaultStore((s) => s.tree);

	const entries = useMemo<NoteEntry[]>(() => {
		return paperNotePaths(notesPath, tree)
			.filter((path) => !markdownOnly || isMarkdownPath(path))
			.map((path) => {
				const main = isMainPaperNote(path);
				return {
					path,
					key: normalizeTabPath(path),
					label: noteLabel(path, main, t("tabs.noteMain")),
					main,
				};
			});
	}, [notesPath, tree, t, markdownOnly]);

	if (entries.length < 2) return null;

	const current = normalizeTabPath(currentPath);

	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<button
					type="button"
					className="dv-default-tab-action flex items-center justify-center"
					aria-label={t("tabs.noteSwitcher")}
					title={t("tabs.noteSwitcher")}
					// Keep dockview from starting a tab drag; the click still opens
					// the menu (this must not preventDefault).
					onPointerDown={(event) => event.stopPropagation()}
				>
					<ChevronDown className="size-3.5" />
				</button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="w-60">
				<DropdownMenuLabel className="truncate">{paperTitle}</DropdownMenuLabel>
				<DropdownMenuRadioGroup
					value={current}
					onValueChange={(key) => {
						const entry = entries.find((item) => item.key === key);
						if (entry) onSelect(entry.path);
					}}
				>
					{entries.map((entry) => {
						// Same glyph the file tree and the tab strip use for this path.
						const Icon = entry.main ? NotebookPen : contextPathIcon(entry.path);
						return (
							<DropdownMenuRadioItem key={entry.key} value={entry.key}>
								<Icon className="size-3.5 shrink-0 text-muted-foreground" />
								<span className="min-w-0 truncate">{entry.label}</span>
							</DropdownMenuRadioItem>
						);
					})}
				</DropdownMenuRadioGroup>
				{onCreate ? (
					<>
						<DropdownMenuSeparator />
						<DropdownMenuItem onSelect={onCreate}>
							<FilePlus2 className="size-3.5 shrink-0" />
							{t("tabs.newNote")}
						</DropdownMenuItem>
					</>
				) : null}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

export function PaperNoteSwitcher({ tab }: { tab: DocTab }) {
	const notesPath = tab.notesPath;

	// Two steps: the note is created and shown in this column, then its tab is
	// put straight into rename mode with the placeholder name selected.
	const createNote = useCallback(async () => {
		if (!notesPath) return;
		const created = await createNoteInFolder(paperNotesDir(notesPath));
		if (!created) return;
		const opened = findCanonicalTab(getTabs(), created);
		if (opened) requestNoteRename(opened.id);
	}, [notesPath]);

	if (!notesPath) return null;

	const paperTitle =
		tab.paperMeta?.title?.trim() || basenameOf(paperNotesDir(notesPath));

	return (
		<PaperNoteMenu
			notesPath={notesPath}
			currentPath={tab.path}
			paperTitle={paperTitle}
			onSelect={(path) => switchPaperNote(tab.id, path)}
			onCreate={() => void createNote()}
		/>
	);
}
