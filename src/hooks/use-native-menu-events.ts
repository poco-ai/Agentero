import { getCurrentWindow } from "@tauri-apps/api/window";
import { events } from "@/generated/bindings";
import { useTauriEvent } from "@/hooks/use-tauri-event";
import { isTauri } from "@/lib/platform/tauri";

const menuInvoked = isTauri()
	? events.menuInvoked(getCurrentWindow())
	: events.menuInvoked;

type NativeMenuHandlers = {
	onSettings: () => void;
	onOpenVault: () => void;
	onCreateVault: () => void;
	onRefresh: () => void;
	onToggleSidebar: () => void;
	onSplitPane: () => void;
	onSplitPaneDown: () => void;
	onToggleChat: () => void;
	onNewSidebarTab: () => void;
	onCycleTab: (delta: -1 | 1, browserFocused: boolean) => void;
	onCloseTabOrWindow: (browserFocused: boolean) => void;
};

/**
 * Subscribe to the desktop native menu bar events (Agentero → Settings…, File,
 * View). No-op outside the Tauri shell. `new_window` is handled natively in Rust.
 */
export function useNativeMenuEvents(handlers: NativeMenuHandlers): void {
	useTauriEvent(menuInvoked, (payload) => {
		switch (payload?.action) {
			case "settings":
				handlers.onSettings();
				break;
			case "open_vault":
				handlers.onOpenVault();
				break;
			case "create_vault":
				handlers.onCreateVault();
				break;
			case "refresh_tree":
				handlers.onRefresh();
				break;
			case "toggle_sidebar":
				handlers.onToggleSidebar();
				break;
			case "split_pane":
				handlers.onSplitPane();
				break;
			case "split_pane_down":
				handlers.onSplitPaneDown();
				break;
			case "toggle_chat":
				handlers.onToggleChat();
				break;
			case "new_sidebar_tab":
				handlers.onNewSidebarTab();
				break;
			case "previous_tab":
				handlers.onCycleTab(-1, payload.browserFocused);
				break;
			case "next_tab":
				handlers.onCycleTab(1, payload.browserFocused);
				break;
			// File → Close / ⌘W (macOS menu accelerator; keydown also handles
			// non-macOS)
			case "close_tab_or_window":
				handlers.onCloseTabOrWindow(payload.browserFocused);
				break;
		}
	});
}
