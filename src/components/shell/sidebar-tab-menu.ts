import type { GetTabContextMenuItemsParams } from "dockview-react";
import {
	buildTabContextMenu,
	type TabContextMenuItem,
	type TabContextMenuLabels,
} from "@/components/workspace/tab-context-menu";
import { errorText } from "@/lib/core/error";
import { notifyError } from "@/lib/core/notify";
import { displayPath } from "@/lib/core/path";
import { paperDirFromPath } from "@/lib/paper/detect";
import { notesPathForPaper } from "@/lib/paper/paths";
import {
	closeSidebarTab,
	openOrActivateSidebarTarget,
	type SidebarPanelParams,
	type SidebarPanelTarget,
} from "@/lib/shell/sidebar-tabs";
import { joinVaultPath } from "@/lib/vault/path";
import {
	canMoveSidebarPanelToMain,
	moveSidebarPanelToMain,
} from "@/lib/workspace/dock-transfer";
import {
	type SidebarFileTarget,
	preferredPaperNotePath,
	sidebarVaultRelative,
} from "@/lib/workspace/sidebar-files";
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
	const target = (panel.params as SidebarPanelParams).target;
	const path = sidebarPathForTarget(vaultPath, target);
	const notes = sidebarNotesForTarget(vaultPath, target, paperFolders);
	const pdf = target.kind === "pdf" ? pdfHandleFor(panel.id) : null;
	return buildTabContextMenu({
		panel,
		group,
		api,
		labels,
		panelPath: path ? displayPath(path) : null,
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
