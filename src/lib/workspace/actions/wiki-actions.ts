/**
 * Wiki link navigation and missing-note creation actions.
 */

import i18n from "@/i18n";
import { citationHrefFromWikiParts } from "@/lib/agent/citation-href";
import { errorText } from "@/lib/core/error";
import { basenameOf } from "@/lib/core/path";
import { paperDirFromPath } from "@/lib/paper";
import { lookupAnnotationRef } from "@/lib/pdf/annotation-ref";
import { notifyError } from "@/lib/platform/notify";
import { createVaultFile, joinVaultPath, vaultPathExists } from "@/lib/vault";
import { isPdfPath } from "@/lib/vault/path-kinds";
import { getVaultPath, refreshTree, vaultStore } from "@/lib/vault/store";
import {
	missingNotePath,
	newNoteMarkdown,
	normalizeVaultRel,
	type WikiNavTarget,
	wikiNavigationDestination,
} from "@/lib/wiki";
import { paperAbsFromWikiTarget } from "@/lib/wiki/annotation-link";
import { rebuildWikiAndNotify, trackSelfWrittenPath } from "@/lib/wiki/store";
import {
	citationResolveFailedMessage,
	tryOpenCitationHref,
} from "@/lib/workspace/actions/citation-actions";
import { openPaper, openPath, openTab } from "@/lib/workspace/navigation";
import { getTabs, setTabs } from "@/lib/workspace/store";
import { findCanonicalTab, patchTab } from "@/lib/workspace/tabs";
import { preferredModeForPath } from "@/lib/workspace/viewer";
import {
	type PdfViewerHandle,
	pdfHandleFor,
	subscribePdfHandles,
} from "@/lib/workspace/viewer/pdf-viewer-registry";

let wikiNavigationIntentId = 0;

function canonicalTabId(path: string): string | null {
	return findCanonicalTab(getTabs(), path)?.id ?? null;
}

/** Wait for the PDF handle registration after openPaper, then jump. */
function scheduleAnnotationJump(paperAbs: string, annotationId: string): void {
	const tabId = canonicalTabId(paperAbs);
	let unsubscribe: (() => void) | null = null;
	let timeoutId: number | null = null;
	let finished = false;

	const finish = () => {
		if (finished) return false;
		finished = true;
		unsubscribe?.();
		if (timeoutId !== null) window.clearTimeout(timeoutId);
		return true;
	};

	const jump = (handle: PdfViewerHandle) => {
		if (!finish()) return;
		void lookupAnnotationRef(paperAbs, annotationId).then((ref) => {
			if (!ref) {
				notifyError(
					i18n.t("app:errors.wikiLinkInvalidFragment", {
						target: `@${annotationId}`,
					}),
				);
				return;
			}
			if (ref.kind === "visual" || ref.kind === "agent-trace") {
				handle.scrollToVisualTrace(ref.id);
			} else {
				handle.scrollToHighlight(ref.id);
			}
		});
	};

	const tryJump = () => {
		const handle = pdfHandleFor(tabId);
		if (handle) jump(handle);
	};

	tryJump();
	if (finished) return;
	unsubscribe = subscribePdfHandles(tryJump);
	timeoutId = window.setTimeout(() => {
		finish();
	}, 2000);
}

/**
 * Whether a wikilink create target is already present. Checks the loaded Vault
 * tree first (covers remote Vaults) and then the disk.
 */
async function wikiCreateTargetExists(rel: string): Promise<boolean> {
	if (vaultStore.getState().vaultWikiTargetFiles.includes(rel)) return true;
	const vaultPath = getVaultPath();
	if (!vaultPath) return false;
	try {
		return await vaultPathExists(joinVaultPath(vaultPath, rel));
	} catch {
		return false;
	}
}

export async function navigateWiki(nav: WikiNavTarget): Promise<void> {
	const vaultPath = getVaultPath();
	// Invalid PDF anchors fail before opening/restoring an unrelated location.
	if (nav.status === "invalidFragment" && isPdfPath(nav.path ?? "")) {
		const href = citationHrefFromWikiParts(nav.path, nav.fragment);
		notifyError(
			href
				? citationResolveFailedMessage(href)
				: i18n.t("app:errors.wikiLinkInvalidFragment", {
						target: nav.targetRaw,
					}),
		);
		return;
	}
	const destination = wikiNavigationDestination(nav);
	if (destination) {
		if (!vaultPath) {
			notifyError(i18n.t("app:errors.openVaultForLinks"));
			return;
		}
		// PDF / layout citation fragments (page=/section=/figure=/…) share the
		// agent citation jumper so editor wikilinks and markdown links behave alike.
		const citationHref = citationHrefFromWikiParts(
			destination.path,
			destination.fragment,
		);
		if (citationHref && tryOpenCitationHref(citationHref)) {
			return;
		}
		const full = joinVaultPath(vaultPath, normalizeVaultRel(destination.path));

		// Annotation fragments always open the paper PDF unit, not NOTES alone.
		if (destination.fragment?.kind === "annotation") {
			const paperAbs =
				paperDirFromPath(full, vaultStore.getState().paperFolders) ??
				paperAbsFromWikiTarget(vaultPath, destination.path);
			openPaper(paperAbs);
			const intent = {
				id: ++wikiNavigationIntentId,
				fragment: destination.fragment,
			};
			const paperId = canonicalTabId(paperAbs);
			if (!paperId) return;
			setTabs((previous) =>
				patchTab(previous, paperId, {
					navigationIntent: intent,
				}),
			);
			if (destination.warning === "invalidFragment") {
				setTabs((previous) =>
					patchTab(previous, paperId, {
						navigationIntent: undefined,
					}),
				);
				notifyError(
					i18n.t("app:errors.wikiLinkInvalidFragment", {
						target: nav.targetRaw,
					}),
				);
				return;
			}
			scheduleAnnotationJump(paperAbs, destination.fragment.id);
			return;
		}

		openTab(full, { preferMode: preferredModeForPath(full) });
		const openedId = canonicalTabId(full);
		if (destination.fragment && openedId) {
			const intent = {
				id: ++wikiNavigationIntentId,
				fragment: destination.fragment,
			};
			setTabs((previous) =>
				patchTab(previous, openedId, { navigationIntent: intent }),
			);
		}
		if (destination.warning === "invalidFragment" && openedId) {
			setTabs((previous) =>
				patchTab(previous, openedId, {
					navigationIntent: undefined,
				}),
			);
			notifyError(
				i18n.t("app:errors.wikiLinkInvalidFragment", { target: nav.targetRaw }),
			);
		}
		return;
	}
	if (nav.status === "ambiguous") {
		notifyError(
			i18n.t("app:errors.wikiLinkAmbiguous", { target: nav.targetRaw }),
		);
		return;
	}
	if (nav.status === "invalidFragment") {
		notifyError(
			i18n.t("app:errors.wikiLinkInvalidFragment", { target: nav.targetRaw }),
		);
		return;
	}
	if (!vaultPath) {
		notifyError(i18n.t("app:errors.openVaultForCreate"));
		return;
	}
	if (isPdfPath(nav.targetRaw)) {
		notifyError(
			i18n.t("agent:citation.pdfNotFound", { name: basenameOf(nav.targetRaw) }),
		);
		return;
	}
	const createRel = missingNotePath(nav.targetRaw);
	const full = joinVaultPath(vaultPath, createRel);
	// The link can point at a note the resolver does not match (a hand-written
	// name, or one the user already has). Open it instead of creating over it:
	// overwriting here is exactly the data loss behind issue #1169.
	if (await wikiCreateTargetExists(createRel)) {
		openPath(full);
		return;
	}
	const ok = window.confirm(
		i18n.t("app:confirm.createNote", {
			target: nav.targetRaw,
			path: createRel,
		}),
	);
	if (!ok) return;

	const content = newNoteMarkdown(nav.targetRaw);
	try {
		if (!(await createVaultFile(full, content))) {
			// Another window created it between the check and this write.
			openPath(full);
			return;
		}
		// Own write: the watcher must not treat it as an external edit and
		// reseed an open editor from the seed this call just wrote (#1169).
		trackSelfWrittenPath(full, content);
		await rebuildWikiAndNotify(vaultPath);
		await refreshTree(vaultPath);
		openPath(full);
	} catch (e) {
		notifyError(errorText(e));
	}
}
