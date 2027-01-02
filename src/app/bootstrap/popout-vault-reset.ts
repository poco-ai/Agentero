/**
 * Per-vault domain store reset for lightweight popout windows (`FeatureWindowRoot`).
 *
 * Kept separate from `src/app/bootstrap/lifecycle.ts` so popout windows never
 * pull desktop-main lifecycle dependencies (`recommend`, workspace actions,
 * `pdf-lib`, etc.) into their static bundle closure.
 */

import { clearLibraryVaultState } from "@/lib/paper/library-store";
import { clearAnnotationsVaultState } from "@/lib/pdf/annotations-store";
import { clearLayoutVaultState } from "@/lib/pdf/layout/store";
import { clearRetainedTranslationSnapshots } from "@/lib/pdf/layout/translation-job";
import { clearReviewVaultState } from "@/lib/review/store";
import { clearTexProjectIndexVaultState } from "@/lib/tex/project-index";
import { clearWikiVaultState } from "@/lib/wiki/store";
import { resetViewHandleRegistry } from "@/lib/workspace/view-handle-registry";

/**
 * Clear per-vault domain stores when a popout window switches to another vault
 * (keeps agent handoff state managed separately by `FeatureWindowRoot`).
 */
export function clearPopoutVaultStores(): void {
	clearLibraryVaultState();
	clearWikiVaultState();
	clearAnnotationsVaultState();
	clearReviewVaultState();
	clearLayoutVaultState();
	clearRetainedTranslationSnapshots();
	clearTexProjectIndexVaultState();
	resetViewHandleRegistry();
}
