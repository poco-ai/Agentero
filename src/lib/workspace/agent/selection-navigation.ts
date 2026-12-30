import i18n from "@/i18n";
import {
	agentSessionStore,
	getActiveLines,
} from "@/lib/agent/agent-session-store";
import { selectionNavigationStore } from "@/lib/agent/selection-navigation-state";
import {
	matchesChatSource,
	resolveSelectionRange,
} from "@/lib/agent/selection-source";
import type { SelectionContext } from "@/lib/agent/selection-store";
import { toVaultRelative } from "@/lib/core/path";
import { openReviewDiscussionHref } from "@/lib/paper/external-links";
import { notifyError } from "@/lib/platform/notify";
import { openExternalUrl } from "@/lib/platform/open-external";
import { isWorkspaceWindowLabel } from "@/lib/platform/window-label";
import { joinVaultPath } from "@/lib/vault/path";
import { currentVaultSession } from "@/lib/vault/store";
import { supportsSidebarBrowser } from "@/lib/web-view/sidebar-browser-url";
import { openOrActivateSidebarTarget } from "@/lib/workspace/sidebar-tabs";

let navigation = 0;
let clearFlash: (() => void) | undefined;
function reveal(range: Range) {
	const element =
		range.startContainer instanceof Element
			? range.startContainer
			: range.startContainer.parentElement;
	element?.scrollIntoView({ block: "center", inline: "nearest" });
	clearFlash?.();
	if (typeof Highlight !== "undefined") {
		const highlight = new Highlight(range);
		CSS.highlights.set("agentero-annotation-navigation", highlight);
		clearFlash = () => {
			if (CSS.highlights.get("agentero-annotation-navigation") === highlight)
				CSS.highlights.delete("agentero-annotation-navigation");
		};
		window.setTimeout(clearFlash, 2400);
	}
}
/** A failed/ambiguous quote never falls back to the first matching sentence. */
export async function navigateToSelection(
	selection: SelectionContext,
	store = agentSessionStore,
): Promise<void> {
	const nonce = ++navigation;
	const { vaultPath, isActive } = currentVaultSession();
	let tabId: string | undefined;
	const current = () =>
		nonce === navigation &&
		isActive() &&
		(!tabId || tabId === store.getState().activeTabId);
	try {
		if (selection.surface === "openreview") {
			const url = openReviewDiscussionHref(selection.sourceUrl);
			if (!url) throw new Error("missing discussion");
			// A detached Agent window has no sidebar to receive the request.
			if (supportsSidebarBrowser() && isWorkspaceWindowLabel()) {
				await openOrActivateSidebarTarget({ kind: "browser", url });
			} else openExternalUrl(url);
			return;
		}
		const live = resolveSelectionRange(selection, store);
		if (live) {
			reveal(live);
			return;
		}
		if (selection.sourceUrl && /^https?:\/\//i.test(selection.sourceUrl)) {
			openExternalUrl(selection.sourceUrl);
			return;
		}
		const { openVaultRel, openPaper, openPath, scheduleCitationJump } =
			await import("@/lib/workspace/actions");
		if (selection.origin === "pdf" && selection.page) {
			if (!current()) return;
			const paper =
				selection.paperAbsPath ||
				(vaultPath ? joinVaultPath(vaultPath, selection.sourcePath) : null);
			if (!paper) throw new Error("missing source");
			const rects = selection.rects ?? [];
			const x = rects.length ? Math.min(...rects.map((r) => r.x)) : 0;
			const y = rects.length ? Math.min(...rects.map((r) => r.y)) : 0;
			const w = rects.length ? Math.max(...rects.map((r) => r.x + r.w)) - x : 1;
			const h = rects.length ? Math.max(...rects.map((r) => r.y + r.h)) - y : 1;
			const isAttachment = Boolean(
				selection.sourcePdfKey?.startsWith("attachments/"),
			);
			const targetAbs =
				isAttachment && selection.sourcePdfKey
					? paper.toLowerCase().endsWith(".pdf")
						? paper
						: joinVaultPath(paper, selection.sourcePdfKey)
					: paper;
			if (isAttachment) openPath(targetAbs);
			else openPaper(paper);
			scheduleCitationJump(targetAbs, {
				paperPath: toVaultRelative(vaultPath, paper),
				path: isAttachment
					? toVaultRelative(vaultPath, targetAbs)
					: selection.sourcePath,
				fragment: `page=${selection.page}`,
				pageIndex: selection.page - 1,
				bbox: { x, y, w, h },
				regionId: `selection-${selection.id}`,
				title: null,
			});
			return;
		}
		if (!current()) return;
		if (selection.origin === "chat") {
			if (!selection.messageId) throw new Error("missing message");
			const state = store.getState();
			if (
				!matchesChatSource(selection, `Chat ${state.activeTabId}`, store) ||
				!getActiveLines(
					state.sessions,
					state.activeTabId,
					state.draftLines,
				).some((line) => line.id === selection.messageId)
			) {
				const source = state.sessions.find(
					(session) =>
						matchesChatSource(selection, `Chat ${session.id}`, store) &&
						session.lines.some((line) => line.id === selection.messageId),
				);
				if (!source) throw new Error("source conversation unavailable");
				state.setActiveTabId(source.id);
			}
			tabId = store.getState().activeTabId;
		} else openVaultRel(selection.sourcePath);
		const range = await new Promise<Range | null | undefined>((resolve) => {
			let ready = !tabId;
			const observer = new MutationObserver(check);
			const timeout = window.setTimeout(() => finish(null), 6000);
			function finish(found?: Range | null) {
				observer.disconnect();
				window.clearTimeout(timeout);
				resolve(found);
			}
			function check() {
				if (!current()) return finish();
				if (!ready) return;
				const found = resolveSelectionRange(selection, store);
				if (found) finish(found);
			}
			if (tabId && selection.messageId) {
				selectionNavigationStore.setState({
					store,
					tabId,
					messageId: selection.messageId,
					nonce,
					onSettled(reached) {
						// A user scroll or a superseding navigation cancels this request.
						if (!reached) return finish();
						ready = true;
						check();
					},
				});
			}
			observer.observe(document.body, {
				childList: true,
				subtree: true,
				characterData: true,
			});
			check();
		});
		if (!current() || range === undefined) return;
		if (!range) throw new Error("quote missing or ambiguous");
		reveal(range);
	} catch {
		if (current()) notifyError(i18n.t("viewer:selection.sourceUnavailable"));
	} finally {
		if (selectionNavigationStore.getState().nonce === nonce)
			selectionNavigationStore.setState({
				store: undefined,
				messageId: null,
				onSettled: undefined,
			});
	}
}
