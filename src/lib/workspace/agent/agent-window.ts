/**
 * Whole-window Agent workspace.
 *
 * Opening swaps the main shell into Agent mode: the left rail lists ACP
 * history, the center dock owns one tab per conversation, and the document
 * workspace stays mounted but hidden. Both modes share the right rail.
 */

import { agentDock } from "@/lib/agent/agent-dock-registry";
import { zenStore } from "@/lib/agent/zen-store";
import { setAgentWindowOpen, uiStore } from "@/lib/shell/ui-store";
import { getVaultPath } from "@/lib/vault/store";

export function openAgentWindow(): void {
	const vaultPath = getVaultPath();
	if (!vaultPath || uiStore.getState().agentWindowOpen) return;
	if (!zenStore.getState().slots.length) zenStore.getState().addSlot();
	setAgentWindowOpen(true);
}

export function closeAgentWindow(): void {
	setAgentWindowOpen(false);
}

export function toggleAgentWindow(): void {
	if (uiStore.getState().agentWindowOpen) closeAgentWindow();
	else openAgentWindow();
}

/**
 * ⌘D / ⇧⌘D while Agent mode owns the center: split the conversation dock and
 * open a new session in the new pane. Returns false when Agent mode is closed
 * so callers fall back to the document split.
 */
export function splitAgentModePane(direction: "right" | "below"): boolean {
	if (!uiStore.getState().agentWindowOpen) return false;
	agentDock()?.splitActive(direction);
	return true;
}

/**
 * ⌘W inside the Agent window: close the active tab (conversation or pinned
 * surface). Closing the last tab empties the workspace and exits Agent mode;
 * with no panel active the window closes directly so the shortcut always gets
 * the user out.
 */
export function closeAgentTabOrWindow(): void {
	if (agentDock()?.closeActive()) return;
	closeAgentWindow();
}

/**
 * Vault switch with Agent mode open (the greeting's vault menu): re-aim the
 * window instead of leaving it. The old conversations belong to the vault being
 * released and are cancelled with it, so Agent mode keeps its place with one
 * fresh greeting that still uses the harness the user had picked. Returns
 * whether Agent mode stays open, so the vault teardown can skip its usual close.
 */
export function rebaseAgentWindowForVaultSwitch(): boolean {
	if (!uiStore.getState().agentWindowOpen) return false;
	const { slots, activeSlotId } = zenStore.getState();
	const active = slots.find((slot) => slot.id === activeSlotId) ?? slots[0];
	const agent = active?.agent;
	zenStore.getState().closeAll();
	zenStore.getState().addSlot(
		agent?.id || agent?.name
			? {
					agentId: agent.id,
					agentName: agent.name,
					agentTemplate: agent.template,
				}
			: undefined,
	);
	return true;
}
