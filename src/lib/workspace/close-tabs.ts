import { notePaperFocus } from "@/lib/activity";
import { isAgentDockPath } from "@/lib/agent/agent-dock-path";
import { isZenVirtualPath } from "@/lib/agent/zen-path";
import { closeZenWorkspace } from "@/lib/agent/zen-store";
import { isAnyLabVirtualPath } from "@/lib/experiments/path";
import { isLibraryVirtualPath, isTrashVirtualPath } from "@/lib/paper/api";
import { removeTabAnnotations } from "@/lib/pdf/annotations-store";
import { cancelPdfNavigationForTab } from "@/lib/pdf/pending-pdf-page";
import { isPlazaVirtualPath } from "@/lib/plaza";
import { currentVaultSession, getVaultPath } from "@/lib/vault/store";
import {
	cacheActiveTabBeforeDock,
	dockHandle,
} from "@/lib/workspace/dock-registry";
import {
	hasUnsavedChanges,
	needsSave,
	prepareLeave,
} from "@/lib/workspace/prepare-leave";
import {
	getActiveTabId,
	getTabs,
	pushClosedTabs,
	setTabs,
} from "@/lib/workspace/store";
import {
	type DocTab,
	ensureFullLibraryTab,
	readingPairCloseIds,
	removeTab,
	removeTabsUnderPath,
	revokeTabMediaSources,
} from "./tabs";

/**
 * Library is resident: with a Vault open its tab must always exist in the
 * strip. Active focus is left to dockview (`onDidActivePanelChange` / sync end).
 */
function withLibraryPresent(next: DocTab[]): DocTab[] {
	if (!getVaultPath()) return next;
	return ensureFullLibraryTab(next).tabs;
}

/** Put Library on the dock. `inactive` keeps the document the user is reading. */
export function showLibraryPanel(library: DocTab, inactive: boolean): void {
	if (!inactive) {
		cacheActiveTabBeforeDock(library.id);
		dockHandle()?.activatePanel(library.id);
	}
	dockHandle()?.openPanel(
		library,
		undefined,
		inactive ? { inactive: true } : undefined,
	);
}

/** Drop closed panels, and place Library if this update just inserted it. */
function detachClosedPanels(
	before: readonly DocTab[],
	removedIds: readonly string[],
): void {
	for (const id of removedIds) dockHandle()?.removePanel(id);
	const library = getTabs().find((tab) => isLibraryVirtualPath(tab.path));
	if (!library || before.some((tab) => tab.id === library.id)) return;
	const activeId = getActiveTabId();
	const keptActiveDocument = Boolean(
		activeId && !removedIds.includes(activeId),
	);
	const otherDocument = getTabs().some(
		(tab) => !isLibraryVirtualPath(tab.path),
	);
	showLibraryPanel(library, keptActiveDocument || otherDocument);
}

const closingTabs = new Set<string>();

/**
 * Close a tab; focus stays with dockview; full Library when emptied.
 * Closing a paper body (PDF/HTML) also closes its NOTES companion;
 * closing NOTES leaves the body open.
 */
export function closeTab(id: string, opts: { remember?: boolean } = {}): void {
	// Library is resident — never closable (its close affordance is hidden).
	const target = getTabs().find((t) => t.id === id);
	if (!target || isLibraryVirtualPath(target.path)) return;
	// Resolve pair before setState so Strict Mode double-invoke is stable.
	const idsToClose = readingPairCloseIds(getTabs(), id);
	if (closingTabs.has(id)) return;
	if (!needsSave(idsToClose)) {
		commitCloseTab(target, idsToClose, opts);
		return;
	}
	const session = currentVaultSession();
	const sources = getTabs().filter((tab) => idsToClose.includes(tab.id));
	closingTabs.add(id);
	void prepareLeave({ reason: "close-view", viewIds: idsToClose }).then(
		(saved) => {
			closingTabs.delete(id);
			if (!saved || !session.isActive() || hasUnsavedChanges(idsToClose))
				return;
			const tabs = getTabs();
			const pair = readingPairCloseIds(tabs, id);
			if (
				pair.length !== idsToClose.length ||
				!sources.every(
					(source) =>
						pair.includes(source.id) &&
						tabs.some(
							(tab) =>
								tab.id === source.id &&
								tab.path === source.path &&
								tab.mode === source.mode,
						),
				)
			)
				return;
			commitCloseTab(target, idsToClose, opts);
		},
	);
}

function commitCloseTab(
	target: DocTab,
	idsToClose: string[],
	opts: { remember?: boolean },
): void {
	const active = getActiveTabId();
	if (active && idsToClose.includes(active)) {
		notePaperFocus(null);
	}

	if (opts.remember !== false) rememberClosedTabs(idsToClose);

	const before = getTabs();
	const removedIds: string[] = [];
	setTabs((prev) => {
		let next = prev;
		const removedList: DocTab[] = [];
		for (const closeId of idsToClose) {
			const result = removeTab(next, closeId);
			next = result.tabs;
			if (result.removed) removedList.push(result.removed);
		}
		if (!removedList.length) return prev;
		removedIds.push(...removedList.map((tab) => tab.id));
		for (const r of removedList) revokeTabMediaSources(r);
		return withLibraryPresent(next);
	});
	detachClosedPanels(before, removedIds);
	for (const closeId of idsToClose) cancelPdfNavigationForTab(closeId);
	removeTabAnnotations(idsToClose);
	if (isZenVirtualPath(target.path)) closeZenWorkspace();
}

/**
 * Push the panels about to close onto the reopen history (⇧⌘T). Library and
 * Trash are auto-managed, and a NOTES companion is skipped when its paper body
 * closes with it — reopening the body brings NOTES back.
 */
function rememberClosedTabs(idsToClose: readonly string[]): void {
	const tabs = getTabs();
	const closing = idsToClose
		.map((closeId) => tabs.find((t) => t.id === closeId))
		.filter((tab): tab is DocTab => Boolean(tab));
	const companionIds = new Set(
		closing.flatMap((tab) =>
			readingPairCloseIds(tabs, tab.id).filter((closeId) => closeId !== tab.id),
		),
	);
	pushClosedTabs(
		closing
			.filter(
				(tab) =>
					!companionIds.has(tab.id) &&
					!isLibraryVirtualPath(tab.path) &&
					!isTrashVirtualPath(tab.path) &&
					!isZenVirtualPath(tab.path) &&
					!isAnyLabVirtualPath(tab.path) &&
					!isAgentDockPath(tab.path),
			)
			.map((tab) => ({
				path: tab.path,
				mode: tab.mode,
				...(tab.writingRoot ? { writingRoot: tab.writingRoot } : {}),
			})),
	);
}

/** Close every Plaza overview / source tab. */
export function closePlazaTabs(): void {
	const before = getTabs();
	let removedIds: string[] = [];
	setTabs((prev) => {
		const removed = prev.filter(
			(tab) => tab.kind === "plaza" || isPlazaVirtualPath(tab.path),
		);
		if (!removed.length) return prev;
		for (const tab of removed) revokeTabMediaSources(tab);
		removedIds = removed.map((tab) => tab.id);
		const tabs = prev.filter((tab) => !removedIds.includes(tab.id));
		return withLibraryPresent(tabs);
	});
	detachClosedPanels(before, removedIds);
	if (removedIds.length) removeTabAnnotations(removedIds);
}

/** Explicit close requests can flush drafts. A watcher observing a deleted
 * file must never save it back or discard its editor. */
export function requestCloseTabsUnderPath(path: string): Promise<boolean> {
	const session = currentVaultSession();
	const ids = removeTabsUnderPath(getTabs(), path).removed.map((tab) => tab.id);
	if (!ids.length) return Promise.resolve(true);
	return prepareLeave({ reason: "close-view", viewIds: ids }, async () => {
		if (!session.isActive()) return false;
		const current = removeTabsUnderPath(getTabs(), path).removed;
		if (current.some((tab) => !ids.includes(tab.id))) return false;
		return closeTabsUnderPath(path);
	});
}

export function closeTabsUnderPath(path: string): boolean {
	const before = getTabs();
	const { tabs, removed } = removeTabsUnderPath(before, path);
	if (!removed.length) return true;
	const removedIds = removed.map((tab) => tab.id);
	if (hasUnsavedChanges(removedIds)) return false;
	for (const tab of removed) revokeTabMediaSources(tab);
	setTabs(withLibraryPresent(tabs));
	detachClosedPanels(before, removedIds);
	for (const removedId of removedIds) cancelPdfNavigationForTab(removedId);
	removeTabAnnotations(removedIds);
	return true;
}
