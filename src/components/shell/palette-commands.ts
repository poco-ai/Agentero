/**
 * Built-in palette commands. They close over the action modules (all stable),
 * so this list is a module constant. Importing the module registers them as
 * builtins; the live palette reads `listCommands()`.
 */

import { fileTreeHandle } from "@/components/shell/file-tree-registry";
import { pinActiveSelection } from "@/lib/agent/selection-store";
import { openMagicWand } from "@/lib/paper/import-actions";
import { refreshLibrary } from "@/lib/paper/library-store";
import { registerBuiltinCommands } from "@/lib/shell/commands/registry";
import type { AppCommand } from "@/lib/shell/commands/types";
import {
	closeSettingsWindow,
	openSettingsWindow,
} from "@/lib/shell/settings-window";
import { layout, toggleSidebar, uiStore } from "@/lib/shell/ui-store";
import { getVaultPath } from "@/lib/vault/store";
import {
	closeTabOrWindow,
	cycleActiveGroupTab,
	cycleActiveTab,
	reopenClosedTab,
	selectLibrary,
	splitActivePane,
	splitActivePaneDown,
} from "@/lib/workspace/actions";
import {
	closeAgentTabOrWindow,
	splitAgentModePane,
} from "@/lib/workspace/agent/agent-window";
import { presentAgentComposer } from "@/lib/workspace/agent/composer-focus";
import {
	activeMarkdownEditorId,
	toggleActiveMarkdownSource,
} from "@/lib/workspace/markdown-source-toggle";
import { openOrActivateSidebarTarget } from "@/lib/workspace/sidebar-tabs";
import { getActiveTab } from "@/lib/workspace/store";
import { toggleChat } from "@/lib/workspace/ui-window-actions";
import {
	createNewVault,
	openSelectedInTerminal,
	openVault,
	refreshAll,
	revealSelectedInFinder,
} from "@/lib/workspace/vault-actions";
import { resolveActivePdfHandle } from "@/lib/workspace/viewer/pdf-viewer-registry";

const hasVault = () => Boolean(getVaultPath());

export const paletteCommands: AppCommand[] = [
	{
		id: "settings.open",
		titleKey: "commands.settingsOpen",
		categoryKey: "commands.catApp",
		keywords: ["preferences", "settings"],
		run: () => openSettingsWindow(),
	},
	{
		id: "settings.close",
		titleKey: "commands.settingsClose",
		categoryKey: "commands.catApp",
		when: () => uiStore.getState().settingsOpen,
		run: () => closeSettingsWindow(),
	},
	{
		id: "vault.open",
		titleKey: "commands.vaultOpen",
		categoryKey: "commands.catVault",
		run: () => void openVault(),
	},
	{
		id: "vault.create",
		titleKey: "commands.vaultCreate",
		categoryKey: "commands.catVault",
		run: () => void createNewVault(),
	},
	{
		id: "vault.refresh",
		titleKey: "commands.vaultRefresh",
		categoryKey: "commands.catVault",
		when: hasVault,
		run: () => refreshAll(),
	},
	{
		id: "vault.reveal",
		titleKey: "commands.vaultReveal",
		categoryKey: "commands.catVault",
		when: hasVault,
		run: () => revealSelectedInFinder(),
	},
	{
		id: "vault.terminal",
		titleKey: "commands.vaultTerminal",
		categoryKey: "commands.catVault",
		when: hasVault,
		run: () => openSelectedInTerminal(),
	},
	{
		id: "vault.collapseTreeCurrent",
		titleKey: "commands.vaultCollapseTreeCurrent",
		categoryKey: "commands.catVault",
		when: hasVault,
		keywords: ["collapse", "folder", "tree", "fold"],
		run: () => fileTreeHandle()?.collapseSelected(),
	},
	{
		id: "vault.collapseTreeDefault",
		titleKey: "commands.vaultCollapseTreeDefault",
		categoryKey: "commands.catVault",
		when: hasVault,
		keywords: ["collapse", "default", "papers", "tree", "fold"],
		run: () => fileTreeHandle()?.collapseToDefault(),
	},
	{
		id: "view.toggleSidebar",
		titleKey: "commands.viewToggleSidebar",
		categoryKey: "commands.catView",
		run: () => toggleSidebar(),
	},
	{
		id: "view.toggleChat",
		titleKey: "commands.viewToggleChat",
		categoryKey: "commands.catView",
		keywords: ["agent", "chat"],
		run: () => toggleChat(),
	},
	{
		id: "view.addSelectionToChat",
		titleKey: "commands.viewAddSelectionToChat",
		categoryKey: "commands.catView",
		keywords: ["agent", "chat", "selection", "context"],
		run: () => {
			pinActiveSelection();
			presentAgentComposer();
		},
	},
	{
		id: "terminal.open",
		titleKey: "commands.terminalOpen",
		categoryKey: "commands.catView",
		keywords: ["shell", "console", "command", "pty"],
		when: hasVault,
		run: () => {
			void openOrActivateSidebarTarget({
				kind: "terminal",
				cwd: getVaultPath() ?? null,
			});
		},
	},
	{
		id: "graph.open",
		titleKey: "commands.graphOpen",
		categoryKey: "commands.catView",
		keywords: ["graph", "knowledge", "citations", "wikilinks", "图谱", "引用"],
		when: hasVault,
		run: () => {
			void openOrActivateSidebarTarget({ kind: "graph" });
		},
	},
	{
		id: "view.focusSidebar",
		titleKey: "commands.viewFocusSidebar",
		categoryKey: "commands.catView",
		run: () => layout()?.focusSidebar(),
	},
	{
		id: "view.focusEditor",
		titleKey: "commands.viewFocusEditor",
		categoryKey: "commands.catView",
		run: () => layout()?.focusEditorPane(),
	},
	{
		id: "view.focusNotes",
		titleKey: "commands.viewFocusNotes",
		categoryKey: "commands.catView",
		run: () => layout()?.focusNotesEditor(),
	},
	{
		id: "library.focus",
		titleKey: "commands.libraryFocus",
		categoryKey: "commands.catLibrary",
		when: hasVault,
		run: () => {
			selectLibrary();
			void refreshLibrary();
		},
	},
	{
		id: "tab.close",
		titleKey: "commands.tabClose",
		categoryKey: "commands.catTab",
		// Mirrors ⌘W: Agent mode owns its own dock, so resolve the same branch.
		run: () => {
			if (uiStore.getState().agentWindowOpen) closeAgentTabOrWindow();
			else closeTabOrWindow();
		},
	},
	{
		id: "tab.reopen",
		titleKey: "commands.tabReopen",
		categoryKey: "commands.catTab",
		keywords: ["reopen", "restore", "undo close", "recent"],
		run: () => reopenClosedTab(),
	},
	{
		id: "tab.splitPane",
		titleKey: "commands.tabSplitPane",
		categoryKey: "commands.catTab",
		run: () => {
			if (!splitAgentModePane("right")) splitActivePane();
		},
	},
	{
		id: "tab.splitPaneDown",
		titleKey: "commands.tabSplitPaneDown",
		categoryKey: "commands.catTab",
		keywords: ["split", "down", "below", "horizontal", "duplicate"],
		run: () => {
			if (!splitAgentModePane("below")) splitActivePaneDown();
		},
	},
	{
		id: "tab.next",
		titleKey: "commands.tabNext",
		categoryKey: "commands.catTab",
		run: () => cycleActiveTab(1),
	},
	{
		id: "tab.prev",
		titleKey: "commands.tabPrev",
		categoryKey: "commands.catTab",
		run: () => cycleActiveTab(-1),
	},
	{
		id: "tab.nextInGroup",
		titleKey: "commands.tabNextInGroup",
		categoryKey: "commands.catTab",
		run: () => cycleActiveGroupTab(1),
	},
	{
		id: "tab.prevInGroup",
		titleKey: "commands.tabPrevInGroup",
		categoryKey: "commands.catTab",
		run: () => cycleActiveGroupTab(-1),
	},
	{
		id: "editor.toggleMarkdownSource",
		titleKey: "commands.toggleMarkdownSource",
		categoryKey: "commands.catEditor",
		keywords: ["markdown", "source", "wysiwyg", "源码", "渲染"],
		when: () => activeMarkdownEditorId() !== null,
		run: () => {
			toggleActiveMarkdownSource();
		},
	},
	{
		id: "pdf.immersiveReading",
		titleKey: "commands.immersiveReading",
		categoryKey: "commands.catPdf",
		keywords: ["fullscreen", "immersive", "reading", "全屏", "沉浸"],
		when: () => Boolean(resolveActivePdfHandle()),
		run: () => {
			layout()?.toggleImmersiveReading();
		},
	},
	{
		id: "pdf.exportAnnotatedPdf",
		titleKey: "commands.exportAnnotatedPdf",
		categoryKey: "commands.catPdf",
		keywords: ["export", "pdf", "annotated", "highlight", "comment"],
		when: () => getActiveTab()?.mode === "pdf",
		run: () => {
			const handle = resolveActivePdfHandle();
			if (handle) void handle.exportAnnotatedPdf();
		},
	},
	{
		id: "wand.open",
		titleKey: "commands.wandOpen",
		categoryKey: "commands.catVault",
		keywords: ["import", "arxiv", "doi", "lookup"],
		when: hasVault,
		run: () => openMagicWand(),
	},
];

// Second evaluation (HMR / reimport) skips ids already registered.
registerBuiltinCommands(paletteCommands);
