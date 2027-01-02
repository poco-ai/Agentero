/**
 * Per-vault domain store reset registration for all windows and lightweight
 * popouts (`FeatureWindowRoot`, `DocWindowRoot`).
 *
 * Kept separate from `src/app/bootstrap/lifecycle.ts` so popout windows never
 * pull desktop-main lifecycle dependencies (`recommend`, workspace actions,
 * `pdf-lib`, etc.) into their static bundle closure.
 *
 * ZERO import-time side effects: callers invoke `registerPopoutVaultResets()`
 * during window bootstrap, which registers
 * shared `"all"` handlers with the Tier-1 `VaultResetRegistry`.
 */

import { clearMessageSelectionVaultState } from "@/lib/agent/message-selection-store";
import { clearSelectionNavigationVaultState } from "@/lib/agent/selection-navigation-state";
import { clearSelections } from "@/lib/agent/selection-store";
import { clearVisualDrafts } from "@/lib/agent/visual-context-store";
import { registerVaultReset, runVaultReset } from "@/lib/lifecycle/vault-reset";
import {
	clearLibraryVaultState,
	setLibraryQuery,
	setLibraryScopePath,
} from "@/lib/paper/library-store";
import { clearAnnotationsVaultState } from "@/lib/pdf/annotations-store";
import { clearAllComparisonTranslations } from "@/lib/pdf/layout/comparison-translations-store";
import { clearLayoutVaultState } from "@/lib/pdf/layout/store";
import { clearRetainedTranslationSnapshots } from "@/lib/pdf/layout/translation-job";
import { clearReviewVaultState } from "@/lib/review/store";
import { clearTexBuildVaultState } from "@/lib/tex/build-state";
import { clearTexCommentsVaultState } from "@/lib/tex/comment-store";
import { clearEditorLintVaultState } from "@/lib/tex/editor-lint-bridge";
import { clearTexProjectIndexVaultState } from "@/lib/tex/project-index";
import { setTreeSelectedPath } from "@/lib/vault/store";
import { dismissVaultUndo } from "@/lib/vault/undo-store";
import { clearWikiVaultState } from "@/lib/wiki/store";
import { resetViewHandleRegistry } from "@/lib/workspace/view-handle-registry";
import { clearWritingFileReloadVaultState } from "@/lib/writing/history";

/**
 * Explicitly register all shared (`scope: "all"`) vault-scoped store resets
 * into the Tier-1 `VaultResetRegistry`. Idempotent by handler id.
 */
export function registerPopoutVaultResets(): () => void {
	const offs = [
		registerVaultReset({
			id: "vault:tree-selection",
			scope: "all",
			reset: () => setTreeSelectedPath(null),
		}),
		registerVaultReset({
			id: "vault:undo",
			scope: "all",
			reset: dismissVaultUndo,
		}),
		registerVaultReset({
			id: "paper:library",
			scope: "all",
			reset: () => {
				clearLibraryVaultState();
				setLibraryQuery("");
				setLibraryScopePath(null);
			},
		}),
		registerVaultReset({
			id: "wiki:store",
			scope: "all",
			reset: clearWikiVaultState,
		}),
		registerVaultReset({
			id: "pdf:annotations",
			scope: "all",
			reset: clearAnnotationsVaultState,
		}),
		registerVaultReset({
			id: "review:store",
			scope: "all",
			reset: clearReviewVaultState,
		}),
		registerVaultReset({
			id: "pdf:layout",
			scope: "all",
			reset: clearLayoutVaultState,
		}),
		registerVaultReset({
			id: "pdf:translation-snapshots",
			scope: "all",
			reset: clearRetainedTranslationSnapshots,
		}),
		registerVaultReset({
			id: "pdf:comparison-translations",
			scope: "all",
			reset: clearAllComparisonTranslations,
		}),
		registerVaultReset({
			id: "tex:project-index",
			scope: "all",
			reset: clearTexProjectIndexVaultState,
		}),
		registerVaultReset({
			id: "tex:comments",
			scope: "all",
			reset: clearTexCommentsVaultState,
		}),
		registerVaultReset({
			id: "tex:build",
			scope: "all",
			reset: clearTexBuildVaultState,
		}),
		registerVaultReset({
			id: "tex:editor-lint",
			scope: "all",
			reset: clearEditorLintVaultState,
		}),
		registerVaultReset({
			id: "agent:selections",
			scope: "all",
			reset: () => {
				clearVisualDrafts();
				clearSelections();
				clearMessageSelectionVaultState();
				clearSelectionNavigationVaultState();
			},
		}),
		registerVaultReset({
			id: "writing:file-reload",
			scope: "all",
			reset: clearWritingFileReloadVaultState,
		}),
		registerVaultReset({
			id: "workspace:view-handles",
			scope: "all",
			reset: resetViewHandleRegistry,
		}),
	];
	return () => {
		for (const off of offs) off();
	};
}

/**
 * Clear per-vault domain stores when a popout window switches to another vault
 * (keeps agent handoff state managed separately by `FeatureWindowRoot`).
 */
export function clearPopoutVaultStores(vaultId: string): void {
	runVaultReset({ scope: "popout", vaultId });
}
