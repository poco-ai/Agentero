import i18n from "@/i18n";
import { notifyError } from "@/lib/platform/notify";
import { bumpLookupOpenSignal, layout, uiStore } from "@/lib/shell/ui-store";
import { getVaultPath } from "@/lib/vault/store";

/** ⇧⌘I — expand the left rail (popover owns focus) and open the wand. */
export function openMagicWand(): void {
	if (!getVaultPath()) {
		notifyError(i18n.t("sidebar:lookup.needsVault"));
		return;
	}
	if (uiStore.getState().sidebarCollapsed) {
		layout()?.setLeftCollapsed(false);
	}
	bumpLookupOpenSignal();
}
