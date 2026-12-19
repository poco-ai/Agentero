/**
 * Listen for Host workspace UI requests (`agentero paper open`, `agentero ui …`,
 * `agentero://ui?action=…`).
 *
 * A request addresses the workspace without the Host knowing the frontend's tab
 * registry: switch the active Vault when needed, then dispatch to the same
 * open/close primitives the UI uses.
 */

import { useEffect } from "react";
import { events, type UiRequestPayload } from "@/generated/bindings";
import { takePendingUiRequest } from "@/lib/cli/api";
import { listenPending } from "@/lib/cli/pending";
import { matchesVault } from "@/lib/core/path";
import { isTauri } from "@/lib/platform/tauri";
import { listenWindowEventSafe } from "@/lib/platform/tauri-events";
import { joinVaultPath } from "@/lib/vault/path";
import { vaultStore } from "@/lib/vault/store";
import { getActiveTabId, getTabs } from "@/lib/workspace/store";
import { findCanonicalTab, type SplitDirection } from "@/lib/workspace/tabs";
import { openLocalVaultPath } from "@/lib/workspace/vault-actions";

const SPLIT_DIRECTIONS: readonly SplitDirection[] = [
	"left",
	"right",
	"above",
	"below",
	"within",
];

function normalizeDirection(value: string | null | undefined): SplitDirection {
	const v = value?.trim().toLowerCase();
	return SPLIT_DIRECTIONS.includes(v as SplitDirection)
		? (v as SplitDirection)
		: "right";
}

/** Switch the active Vault when the request targets a different one. */
async function ensureVault(vaultPath: string): Promise<boolean> {
	if (matchesVault(vaultStore.getState().vaultPath, vaultPath)) {
		return true;
	}
	await openLocalVaultPath(vaultPath);
	return matchesVault(vaultStore.getState().vaultPath, vaultPath);
}

async function dispatch(payload: UiRequestPayload): Promise<void | boolean> {
	const vaultPath = payload.vaultPath?.trim();
	const rel = payload.path?.trim();

	switch (payload.action) {
		case "open-paper": {
			if (!vaultPath || !rel) return;
			if (!(await ensureVault(vaultPath))) return false;
			const activeVault = vaultStore.getState().vaultPath;
			if (!activeVault) return;
			const { openPaper } = await import("@/lib/workspace/actions");
			openPaper(joinVaultPath(activeVault, rel));
			return;
		}
		case "open-path": {
			if (!vaultPath || !rel) return;
			if (!(await ensureVault(vaultPath))) return false;
			const { openVaultRel } = await import("@/lib/workspace/actions");
			openVaultRel(rel);
			return;
		}
		case "close-path": {
			if (!vaultPath || !rel) return;
			// Closing only makes sense inside the active Vault.
			const activeVault = vaultStore.getState().vaultPath;
			if (!activeVault || !matchesVault(activeVault, vaultPath)) {
				return;
			}
			const { closeTabsUnderPath } = await import("@/lib/workspace/actions");
			closeTabsUnderPath(joinVaultPath(activeVault, rel));
			return;
		}
		case "open-window": {
			const view = payload.window?.trim();
			if (view === "settings") {
				const { tryOpenSettingsWindow } = await import(
					"@/lib/shell/settings-window"
				);
				return tryOpenSettingsWindow(payload.section?.trim() || "general");
			}
			if (view === "agent" || view === "annotations") {
				const { openFeatureWindow } = await import(
					"@/lib/shell/feature-window"
				);
				return openFeatureWindow(view);
			}
			return;
		}
		case "split": {
			if (!vaultPath) return;
			if (!(await ensureVault(vaultPath))) return false;
			const activeVault = vaultStore.getState().vaultPath;
			if (!activeVault) return;
			const { openTab, splitActivePane } = await import(
				"@/lib/workspace/actions"
			);
			// No path → split the active pane (⌘\ semantics).
			if (!rel) {
				splitActivePane();
				return;
			}
			const reference = payload.reference?.trim();
			const referencePath = reference
				? joinVaultPath(activeVault, reference)
				: "";
			const referencePanelId = reference
				? (findCanonicalTab(getTabs(), referencePath)?.id ?? null)
				: getActiveTabId();
			openTab(joinVaultPath(activeVault, rel), {
				placement: {
					direction: normalizeDirection(payload.direction),
					referencePanelId,
				},
			});
			return;
		}
	}
}

export function useUiRequest(): void {
	useEffect(() => {
		if (!isTauri()) return;
		return listenPending(
			(wake) => listenWindowEventSafe(events.uiRequest, wake),
			takePendingUiRequest,
			dispatch,
		);
	}, []);
}
