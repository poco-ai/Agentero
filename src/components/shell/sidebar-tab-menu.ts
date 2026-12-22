import type { GetTabContextMenuItemsParams } from "dockview-react";
import {
	buildTabContextMenu,
	buildTabContextMenuItem,
	type TabContextMenuItem,
	type TabContextMenuLabels,
} from "@/components/workspace/tab-context-menu";
import i18n from "@/i18n";
import { errorText } from "@/lib/core/error";
import { displayPath } from "@/lib/core/path";
import { notesPathForPaper } from "@/lib/paper/paths";
import { notifyError } from "@/lib/platform/notify";
import { paperDirFromPath } from "@/lib/vault/paper-folders";
import { joinVaultPath } from "@/lib/vault/path";
import {
	canMoveSidebarPanelToMain,
	moveSidebarPanelToMain,
} from "@/lib/workspace/dock-transfer";
import { requestNoteRename } from "@/lib/workspace/paper-note-rename";
import {
	preferredPaperNotePath,
	type SidebarFileTarget,
	sidebarVaultRelative,
} from "@/lib/workspace/sidebar-files";
import {
	closeSidebarTab,
	openOrActivateSidebarTarget,
	type SidebarPanelParams,
	type SidebarPanelTarget,
	sidebarExtraNotePath,
} from "@/lib/workspace/sidebar-tabs";
import { pdfHandleFor } from "@/lib/workspace/viewer/pdf-viewer-registry";

type SidebarTabMenuOptions = {
	vaultPath: string;
	paperFolders?: readonly string[];
	labels: TabContextMenuLabels;
};

function sidebarPathForTarget(
	vaultPath: string,
	target: SidebarPanelTarget,
): string | null {
	return target.kind === "pdf" ||
		target.kind === "notes" ||
		target.kind === "html" ||
		target.kind === "image" ||
		target.kind === "text"
		? joinVaultPath(vaultPath, target.vaultRelPath)
		: null;
}

function sidebarNotesForTarget(
	vaultPath: string,
	target: SidebarPanelTarget,
	paperFolders?: readonly string[],
): SidebarFileTarget | null {
	if (target.kind !== "pdf" && target.kind !== "html") return null;
	if (target.pane) return null;
	const paper = paperDirFromPath(
		joinVaultPath(vaultPath, target.vaultRelPath),
		paperFolders ? [...paperFolders] : null,
	);
	if (!paper) return null;
	const notesPath = preferredPaperNotePath(notesPathForPaper(paper));
	const notes = sidebarVaultRelative(vaultPath, notesPath);
	return notes ? { kind: "notes", vaultRelPath: notes } : null;
}

export function sidebarTabContextMenuItems(
	{ panel, group, api }: GetTabContextMenuItemsParams,
	{ vaultPath, paperFolders, labels }: SidebarTabMenuOptions,
): TabContextMenuItem[] {
	const params = panel.params as SidebarPanelParams;
	const target = params.target;
	const path = sidebarPathForTarget(vaultPath, target);
	const notes = sidebarNotesForTarget(vaultPath, target, paperFolders);
	const pdf = target.kind === "pdf" ? pdfHandleFor(panel.id) : null;
	return buildTabContextMenu({
		panel,
		group,
		api,
		labels,
		panelPath: path ? displayPath(path) : null,
		leadingItems: sidebarExtraNotePath(vaultPath, params)
			? [
					buildTabContextMenuItem({
						label: i18n.t("app:tabs.renameNote"),
						action: () => requestNoteRename(panel.id),
					}),
					"separator",
				]
			: undefined,
		onClosePanel: (panelId) => {
			void closeSidebarTab(panelId);
		},
		openNotes: notes
			? {
					action: () => {
						void openOrActivateSidebarTarget(notes);
					},
				}
			: undefined,
		exportAnnotatedPdf: pdf
			? {
					action: () => {
						pdf
							.exportAnnotatedPdf()
							.catch((error: unknown) => notifyError(errorText(error)));
					},
				}
			: undefined,
		moveToMain: canMoveSidebarPanelToMain(panel.id)
			? {
					action: () => {
						void moveSidebarPanelToMain({
							panelId: panel.id,
							position: "center",
							referencePanelId: null,
						});
					},
				}
			: undefined,
	});
}
