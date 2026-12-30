import i18n from "@/i18n";
import { notifyError } from "@/lib/platform/notify";
import {
	currentVaultSession,
	setTreeSelectedPath,
	vaultStore,
} from "@/lib/vault/store";
import {
	cacheActiveTabBeforeDock,
	dockHandle,
} from "@/lib/workspace/dock-registry";
import { hasUnsavedChanges, prepareLeave } from "@/lib/workspace/prepare-leave";
import { getActiveTabId, getTabs, updateTab } from "@/lib/workspace/store";
import {
	basenameOf,
	type DocTab,
	findCanonicalTab,
	isCanonicalView,
	loadTabResources,
	normalizeTabPath,
	patchFromTabResources,
	remapPathUnder,
	revokeTabMediaSources,
	tabTitleForPath,
} from "./tabs";

const history = new WeakMap<AbortSignal, Map<string, string>>();
function recentWritingFiles() {
	const { signal } = currentVaultSession();
	let files = history.get(signal);
	if (!files) {
		files = new Map();
		history.set(signal, files);
	}
	return files;
}
export function remapWritingSources(fromAbs: string, toAbs: string) {
	for (const [root, source] of [...recentWritingFiles()]) {
		const nextRoot = remapPathUnder(root, fromAbs, toAbs);
		const nextSource = remapPathUnder(source, fromAbs, toAbs);
		if (nextRoot === root && nextSource === source) continue;
		recentWritingFiles().delete(root);
		recentWritingFiles().set(nextRoot, nextSource);
	}
}

/** Latest source swap request per writing panel; stale loads are dropped. */
const writingSourceSwaps = new Map<string, symbol>();

export function rememberWritingSource(path: string, root: string): void {
	if (/\.tex$/i.test(path)) recentWritingFiles().set(root, path);
}

/** Last source shown by a writing project, matched case-insensitively. */
function recentWritingSource(root: string): string | null {
	const key = normalizeTabPath(root);
	for (const [project, source] of recentWritingFiles()) {
		if (normalizeTabPath(project) === key) return source;
	}
	return null;
}

/**
 * The one dock panel that owns a writing project. A legacy session can still
 * hold several tabs for one root (each was opened as its own source): prefer
 * the active one, then the tab showing the project's recent source.
 */
export function writingPanelForRoot(
	tabs: readonly DocTab[],
	root: string,
): DocTab | null {
	const key = normalizeTabPath(root);
	const candidates = tabs.filter(
		(tab) =>
			tab.writingRoot &&
			normalizeTabPath(tab.writingRoot) === key &&
			isCanonicalView(tab),
	);
	if (!candidates.length) return null;
	const activeId = getActiveTabId();
	const active = candidates.find((tab) => tab.id === activeId);
	if (active) return active;
	const recent = recentWritingSource(root);
	if (recent) {
		const recentKey = normalizeTabPath(recent);
		const matching = candidates.find(
			(tab) => normalizeTabPath(tab.path) === recentKey,
		);
		if (matching) return matching;
	}
	return candidates[0] ?? null;
}

/**
 * Open a source file of a writing project.
 *
 * The project owns one dock panel: an existing project panel swaps its left
 * source pane in place (the embedded compiled PDF, its page/zoom/scroll and
 * the source/PDF split stay untouched), a target already open in another tab
 * is focused, and a different project opens/activates its own panel.
 *
 * `restoreSource` is the compiled-PDF entry: it shows the project's recent
 * source instead of the PDF itself.
 */
export function openWritingPanel(
	openTab: (path: string) => void,
	path: string,
	root: string,
	restoreSource = false,
): void {
	const target = restoreSource ? (recentWritingSource(root) ?? root) : path;
	const existing = findCanonicalTab(getTabs(), target);
	if (existing) {
		// Existing dedupe: never open the same file twice. Give a tab that
		// predates project identity its owner so later opens find it.
		if (
			!existing.writingRoot ||
			normalizeTabPath(existing.writingRoot) !== normalizeTabPath(root)
		) {
			updateTab(existing.id, { writingRoot: root });
		}
		rememberWritingSource(target, root);
		setTreeSelectedPath(target);
		cacheActiveTabBeforeDock(existing.id);
		dockHandle()?.activatePanel(existing.id);
		return;
	}
	const panel = writingPanelForRoot(getTabs(), root);
	if (panel) {
		swapWritingSource(panel, target, root);
		return;
	}
	rememberWritingSource(target, root);
	setTreeSelectedPath(target);
	openTab(target);
	const opened = findCanonicalTab(getTabs(), target);
	if (opened) updateTab(opened.id, { writingRoot: root });
}

/**
 * Navigate from the writing outline into `path` without spawning a new tab.
 * Swaps the owning writing panel (or active `.tex` editor tab) in place; only
 * focuses another tab if `path` is already open canonically. Returns `false`
 * when no matching panel exists so the caller can fall back to standard open.
 */
export function openWritingOutlineSource(
	path: string,
	opts?: { panelId?: string; projectRoot?: string },
): boolean {
	const tabs = getTabs();
	const existing = findCanonicalTab(tabs, path);
	if (existing) {
		const ownerRoot =
			existing.writingRoot ??
			(opts?.panelId
				? tabs.find((tab) => tab.id === opts.panelId)?.writingRoot
				: undefined);
		if (ownerRoot) {
			if (
				!existing.writingRoot ||
				normalizeTabPath(existing.writingRoot) !== normalizeTabPath(ownerRoot)
			) {
				updateTab(existing.id, { writingRoot: ownerRoot });
			}
			rememberWritingSource(path, ownerRoot);
		}
		setTreeSelectedPath(path);
		cacheActiveTabBeforeDock(existing.id);
		dockHandle()?.activatePanel(existing.id);
		return true;
	}
	const candidate = opts?.panelId
		? (tabs.find((tab) => tab.id === opts.panelId && isCanonicalView(tab)) ??
			null)
		: null;
	if (candidate) {
		if (candidate.writingRoot) {
			swapWritingSource(candidate, path, candidate.writingRoot);
			return true;
		}
		if (
			candidate.mode === "text" &&
			/\.(?:tex|bib|sty|cls|bst)$/i.test(candidate.path)
		) {
			swapWritingSource(candidate, path, undefined);
			return true;
		}
	}
	if (opts?.projectRoot) {
		const panel = writingPanelForRoot(tabs, opts.projectRoot);
		if (panel) {
			swapWritingSource(panel, path, panel.writingRoot ?? opts.projectRoot);
			return true;
		}
	}
	return false;
}

/**
 * Replace one writing panel's source pane with `target`, keeping the dockview
 * panel id and `writingRoot` (so `ProjectPdf` keyed by the root does not reload
 * and the split ratio survives). The outgoing editor flushes first, then
 * `textEpoch` remounts the source viewer on the new file.
 */
function swapWritingSource(
	panel: DocTab,
	target: string,
	root: string | undefined,
): void {
	const token = Symbol();
	writingSourceSwaps.delete(panel.id);
	cacheActiveTabBeforeDock(panel.id);
	dockHandle()?.activatePanel(panel.id);
	if (normalizeTabPath(panel.path) === normalizeTabPath(target)) {
		if (root) rememberWritingSource(target, root);
		setTreeSelectedPath(target);
		return;
	}
	writingSourceSwaps.set(panel.id, token);
	void (async () => {
		const vaultState = vaultStore.getState();
		const session = currentVaultSession();
		const res = await loadTabResources(
			target,
			vaultState.vaultPath,
			vaultState.tree,
			vaultState.paperFolders,
		);
		const stillCurrent = () =>
			writingSourceSwaps.get(panel.id) === token &&
			session.isActive() &&
			getTabs().find((tab) => tab.id === panel.id && tab.path === panel.path);
		if (!stillCurrent()) {
			revokeTabMediaSources(res);
			return;
		}
		if (res.error) {
			revokeTabMediaSources(res);
			notifyError(
				res.error === "cannotPreview"
					? i18n.t("app:errors.cannotPreview", { name: basenameOf(target) })
					: res.error,
			);
			return;
		}
		// The outgoing editor must not lose its debounced autosave to the
		// remount below. A refused save (disk conflict) keeps the panel as-is.
		const saved = await prepareLeave({
			reason: "replace-view",
			viewIds: [panel.id],
		});
		const latest = saved && !hasUnsavedChanges([panel.id]) && stillCurrent();
		if (!latest) {
			revokeTabMediaSources(res);
			return;
		}
		// The outgoing source pane may currently show a project asset (image /
		// material PDF) holding a viewer source lease; replace releases it.
		revokeTabMediaSources(latest);
		updateTab(panel.id, {
			...patchFromTabResources(res, latest),
			path: target,
			title: tabTitleForPath(target),
			...(root ? { writingRoot: root } : {}),
			// Remount the source viewer on the new file. The dockview panel (and
			// the compiled-PDF pane inside it) stays mounted.
			textEpoch: latest.textEpoch + 1,
			markdownDirty: false,
			notesDirty: false,
			textDirty: false,
		});
		if (root) rememberWritingSource(target, root);
		setTreeSelectedPath(target);
	})().finally(() => {
		if (writingSourceSwaps.get(panel.id) === token)
			writingSourceSwaps.delete(panel.id);
	});
}
