import type {
	BuiltInChipContextMenuItem,
	BuiltInContextMenuItem,
	DockviewApi,
	DockviewGroupPanel,
	IDockviewPanel,
	ITabGroup,
	ReactContextMenuItemConfig,
} from "dockview-react";
import { copyTextToClipboard } from "@/lib/platform/clipboard";

export type TabContextMenuLabels = {
	copyPath: string;
	copiedPath: string;
	copyPathFailed: string;
	openNotes: string;
	exportAnnotatedPdf: string;
	moveToMain: string;
	moveToNewWindow: string;
	close: string;
	closeOthers: string;
	closeAll: string;
	createTabGroup: string;
	removeFromTabGroup: string;
	defaultGroupName: string;
};

export type TabContextMenuItem =
	| BuiltInContextMenuItem
	| ReactContextMenuItemConfig;

type TabContextMenuAction = {
	action: () => void;
	disabled?: boolean;
	shortcut?: string;
};

/**
 * Dockview's built-in menu items only support a plain `label` string.
 * Build a custom row so we can show a right-aligned shortcut hint.
 */
export function buildTabContextMenuItem(opts: {
	label: string;
	shortcut?: string;
	action: () => void;
	disabled?: boolean;
}): ReactContextMenuItemConfig {
	const el = document.createElement("div");
	el.className = "dv-context-menu-item";
	el.setAttribute("role", "menuitem");
	if (opts.disabled) {
		el.classList.add("dv-context-menu-item--disabled");
		el.setAttribute("aria-disabled", "true");
	}
	if (opts.shortcut) {
		el.classList.add("agentero-dv-context-menu-item--with-shortcut");
		const labelEl = document.createElement("span");
		labelEl.textContent = opts.label;
		const shortcutEl = document.createElement("span");
		shortcutEl.className = "agentero-dv-context-menu-shortcut";
		shortcutEl.textContent = opts.shortcut;
		el.append(labelEl, shortcutEl);
	} else {
		el.textContent = opts.label;
	}
	if (!opts.disabled) {
		el.addEventListener("click", () => {
			opts.action();
			// Custom `element` items skip dockview's built-in close(); drop the
			// popover wrapper. PopupService clears leftover listeners on next open.
			el.closest(".dv-context-menu")?.parentElement?.remove();
		});
	}
	return { element: el };
}

export type TabContextMenuOptions = {
	panel: IDockviewPanel;
	group: DockviewGroupPanel;
	api: DockviewApi;
	labels: TabContextMenuLabels;
	panelPath?: string | null;
	onClosePanel: (panelId: string) => void;
	isPanelClosable?: (panelId: string) => boolean;
	closeShortcut?: string;
	leadingItems?: TabContextMenuItem[];
	openNotes?: TabContextMenuAction;
	exportAnnotatedPdf?: TabContextMenuAction;
	moveToMain?: TabContextMenuAction;
	moveToNewWindow?: TabContextMenuAction;
};

export function buildTabContextMenu({
	panel,
	group,
	api,
	labels,
	panelPath,
	onClosePanel,
	isPanelClosable = () => true,
	closeShortcut,
	leadingItems = [],
	openNotes,
	exportAnnotatedPdf,
	moveToMain,
	moveToNewWindow,
}: TabContextMenuOptions): TabContextMenuItem[] {
	const menu: TabContextMenuItem[] = [...leadingItems];
	if (moveToNewWindow) {
		menu.push(
			buildTabContextMenuItem({
				label: labels.moveToNewWindow,
				...moveToNewWindow,
			}),
		);
	}
	if (moveToMain) {
		menu.push(
			buildTabContextMenuItem({
				label: labels.moveToMain,
				...moveToMain,
			}),
		);
	}
	if (openNotes) {
		menu.push(
			buildTabContextMenuItem({
				label: labels.openNotes,
				...openNotes,
			}),
		);
	}
	if (exportAnnotatedPdf) {
		menu.push(
			buildTabContextMenuItem({
				label: labels.exportAnnotatedPdf,
				...exportAnnotatedPdf,
			}),
		);
	}
	if (panelPath) {
		menu.push(
			buildTabContextMenuItem({
				label: labels.copyPath,
				action: () => {
					void copyTextToClipboard(panelPath, {
						successMessage: labels.copiedPath,
						errorMessage: labels.copyPathFailed,
						successNotify: { duration: 2000 },
					});
				},
			}),
		);
	}
	const closableOthers = group.panels.filter(
		(candidate) => candidate !== panel && isPanelClosable(candidate.id),
	).length;
	const closableAll = group.panels.filter((candidate) =>
		isPanelClosable(candidate.id),
	).length;
	menu.push(
		buildTabContextMenuItem({
			label: labels.close,
			shortcut: closeShortcut,
			disabled: !isPanelClosable(panel.id),
			action: () => onClosePanel(panel.id),
		}),
		{
			label: labels.closeOthers,
			disabled: closableOthers === 0,
			action: () => {
				for (const candidate of [...group.panels]) {
					if (candidate !== panel && isPanelClosable(candidate.id)) {
						onClosePanel(candidate.id);
					}
				}
			},
		},
		{
			label: labels.closeAll,
			disabled: closableAll === 0,
			action: () => {
				for (const candidate of [...group.panels]) {
					if (isPanelClosable(candidate.id)) onClosePanel(candidate.id);
				}
			},
		},
		"separator",
	);
	const existing = api.getTabGroupForPanel({
		groupId: group.id,
		panelId: panel.id,
	});
	if (existing) {
		menu.push({
			label: labels.removeFromTabGroup,
			action: () => {
				api.removePanelFromTabGroup({
					groupId: group.id,
					panelId: panel.id,
				});
			},
		});
	} else {
		menu.push({
			label: labels.createTabGroup,
			action: () => {
				const tabGroup = api.createTabGroup({
					groupId: group.id,
					label: labels.defaultGroupName,
					color: "blue",
				});
				api.addPanelToTabGroup({
					groupId: group.id,
					tabGroupId: tabGroup.id,
					panelId: panel.id,
				});
			},
		});
	}
	return menu;
}

type TabGroupChipContextMenuItem =
	| BuiltInChipContextMenuItem
	| ReactContextMenuItemConfig;

export function buildTabGroupChipContextMenuItems({
	tabGroup,
	group,
	api,
	dissolveLabel,
}: {
	tabGroup: ITabGroup;
	group: DockviewGroupPanel;
	api: DockviewApi;
	dissolveLabel: string;
}): TabGroupChipContextMenuItem[] {
	return [
		"rename",
		"colorPicker",
		"separator",
		{
			label: dissolveLabel,
			action: () => {
				api.dissolveTabGroup({
					groupId: group.id,
					tabGroupId: tabGroup.id,
				});
			},
		},
	];
}
