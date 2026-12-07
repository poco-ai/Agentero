/**
 * Vault actions: vault switching, tree CRUD (create/trash/move/rename),
 * Finder/terminal reveal, and recycle-bin maintenance. Cross-domain effects
 * (open tabs, wiki links, library rows) flow through the domain stores.
 */

import i18n from "@/i18n";
import { clearSelections } from "@/lib/agent/selection-store";
import { clearVisualDrafts } from "@/lib/agent/visual-context-store";
import { errorText } from "@/lib/core/error";
import {
	notifyAction,
	notifyError,
	notifySuccess,
	notifyWarning,
} from "@/lib/core/notify";
import { dirnameOf, displayPath } from "@/lib/core/path";
import { isTauri } from "@/lib/core/tauri";
import { flushPendingLayouts, preloadWorkspaceLayout } from "@/lib/layout";
import {
	isPaperDirectory,
	isPaperInternalDirName,
	isPapersRoot,
	isUnderPapers,
	paperDeleteDescent,
} from "@/lib/paper";
import {
	isLibraryVirtualPath,
	isTrashVirtualPath,
	listTrash,
	movePaperFolder,
	purgeAllTrash,
	trashPaths,
} from "@/lib/paper/api";
import { isZoteroDataDir } from "@/lib/paper/import/zotero-migrate";
import {
	bumpTrashReloadSignal,
	refreshLibrary,
	setLastTrashBatch,
	setLibraryQuery,
	setLibraryScopePath,
} from "@/lib/paper/library-store";
import { forgetPaperReflowCache } from "@/lib/pdf/reflow/cache-manage";
import { pdfSha256 } from "@/lib/pdf/reflow/cache-utils";
import { setZoteroOpen } from "@/lib/shell/ui-store";
import type { FileNode } from "@/lib/vault";
import {
	createVault,
	createVaultDirectory,
	ensureLocalFsScope,
	ensureVault,
	isValidVaultEntryName,
	joinVaultPath,
	listVaultDirChildren,
	openNewWindow,
	pickCreateVaultDirectory,
	pickVaultDirectory,
	planVaultRename,
	readVaultBytes,
	readVaultFile,
	removeRecentVault,
	removeTreeNode,
	removeVaultPath,
	saveVaultPath,
	seededSkillIdsFromCreated,
	treeFindNode,
	vaultPathExists,
	vaultRelativePath,
	writeVaultFile,
} from "@/lib/vault";
import { normalizePathKey as pathKey } from "@/lib/vault/path";
import {
	clearRemoteSessionMeta,
	isRemoteVaultHandle,
	rememberRecentRemoteVault,
	remoteConnect,
	remoteDisconnect,
	remoteSessionIdFromHandle,
	saveRemoteSessionMeta,
} from "@/lib/vault/remote/remote-vault";
import { openInTerminal, revealInFileManager } from "@/lib/vault/reveal";
import { isFreshWindow } from "@/lib/vault/session";
import type { TreeCreateKind } from "@/lib/vault/store";
import {
	bumpTreeGeneration,
	clearCutPaths,
	getVaultPath,
	refreshRecentVaults,
	refreshTree,
	setCreateDraft,
	setCutPaths,
	setRenameDraft,
	setTree,
	setTreeLoading,
	setTreeSelectedPath,
	setVaultBusy,
	setVaultPath,
	vaultStore,
} from "@/lib/vault/store";
import { moveVaultPath, normalizeVaultRel } from "@/lib/wiki";
import { syncMovedPaths } from "@/lib/wiki/actions";
import {
	rebuildWikiAndNotify,
	trackInternalRenamePaths,
} from "@/lib/wiki/store";
import {
	closeTabsUnderPath,
	dirtyVaultPaths,
	openPath,
} from "@/lib/workspace/actions";
import { dockHandle } from "@/lib/workspace/dock-registry";
import {
	clearClosedTabs,
	clearWorkspace,
	currentWindowLabel,
	getTabs,
	replaceWorkspaceForVault,
	setActiveTabId,
} from "@/lib/workspace/store";
import { basenameOf, saveWorkspaceLayout } from "@/lib/workspace/tabs";

/** Drop the open workspace when a restored vault is gone. */
function resetOpenTabs(): void {
	const panelIds = getTabs().map((tab) => tab.id);
	clearWorkspace();
	const dock = dockHandle();
	if (dock?.restoreLayout) {
		dock.restoreLayout(null);
		return;
	}
	for (const panelId of panelIds) dock?.removePanel(panelId);
}

export async function activateVault(path: string): Promise<void> {
	// Do not vaultHold here. The main window holds from `vault:opened` and
	// releases that scope once; a second hold would be dropped by that single
	// release while the window still had the vault open. Popout windows hold
	// after this returns.
	// Tear down previous remote session so work catalogs are flushed.
	const prev = getVaultPath();
	if (prev && isRemoteVaultHandle(prev) && prev !== path) {
		const prevId = remoteSessionIdFromHandle(prev);
		if (prevId) {
			await remoteDisconnect(prevId);
		}
		clearRemoteSessionMeta();
	}
	bumpTreeGeneration();
	setTree([]);
	setTreeLoading(true);
	// Flush pending debounced layouts (tree expansion, sidebar dock, dockview)
	// onto the vault we are leaving before the store swaps.
	if (prev && prev !== path) {
		flushPendingLayouts();
		const live = dockHandle()?.snapshotLayout?.();
		if (live) saveWorkspaceLayout(currentWindowLabel(), prev, live);
	}
	await preloadWorkspaceLayout(path, {
		label: currentWindowLabel(),
		fresh: isFreshWindow(),
	});
	saveVaultPath(path);
	setVaultPath(path);
	void import("@/lib/activity").then(({ track }) => {
		track("vault.open");
	});
	// Swap to this window's layout for the vault being opened. A new window
	// has no scoped layout, so it starts empty instead of inheriting another
	// window's tabs. The active tab comes from that layout.
	const layout = replaceWorkspaceForVault(path);
	dockHandle()?.restoreLayout(layout);
	clearClosedTabs();
	setTreeSelectedPath(null);
	setLibraryQuery("");
	setLibraryScopePath(null);
	// Ephemeral composer context is vault-scoped in practice; clear so drafts
	// never write marks into the previous vault after a switch.
	clearVisualDrafts();
	clearSelections();
	refreshRecentVaults();
	// Wiki rebuild needs local fs watcher semantics; remote is best-effort.
	if (!isRemoteVaultHandle(path)) {
		await rebuildWikiAndNotify(path);
	}
}

export async function openVault(): Promise<void> {
	try {
		if (!isTauri()) {
			notifyError(i18n.t("app:errors.openVaultDesktopOnly"));
			return;
		}
		setVaultBusy(true);
		const path = await pickVaultDirectory();
		if (!path) return;
		await activateVault(path);
	} catch (e) {
		notifyError(errorText(e));
	} finally {
		setVaultBusy(false);
	}
}

export async function openRemoteVault(args: {
	host: string;
	user?: string;
	remotePath: string;
}): Promise<void> {
	try {
		if (!isTauri()) {
			notifyError(i18n.t("app:errors.openVaultDesktopOnly"));
			return;
		}
		setVaultBusy(true);
		const info = await remoteConnect(args);
		try {
			await activateVault(info.vaultHandle);
		} catch (error) {
			await remoteDisconnect(info.sessionId);
			throw error;
		}
		saveRemoteSessionMeta(info);
		rememberRecentRemoteVault({
			kind: "remote",
			host: args.host,
			user: args.user,
			remotePath: args.remotePath,
			label: info.displayName,
		});
	} catch (e) {
		notifyError(
			e instanceof Error ? e.message : i18n.t("app:vault.remoteConnectFailed"),
		);
	} finally {
		setVaultBusy(false);
	}
}

export async function openRecentVault(path: string): Promise<void> {
	await openLocalVaultPath(path, { missingAsRecentError: true });
}

/**
 * Open a local directory as the active Vault (picker, recent, deep link, CLI).
 * Host validates deep-link paths before emit; still re-check existence here.
 */
export async function openLocalVaultPath(
	path: string,
	opts?: { missingAsRecentError?: boolean },
): Promise<void> {
	const trimmed = path?.trim();
	if (!trimmed) return;
	try {
		if (!isTauri()) {
			notifyError(i18n.t("app:errors.openVaultDesktopOnly"));
			return;
		}
		setVaultBusy(true);
		await ensureLocalFsScope(trimmed);
		const { exists } = await import("@tauri-apps/plugin-fs");
		if (!(await exists(trimmed))) {
			if (opts?.missingAsRecentError) {
				removeRecentVault(trimmed);
				refreshRecentVaults();
				notifyError(i18n.t("app:vault.recentMissing", { path: trimmed }));
			} else {
				notifyError(i18n.t("app:vault.openPathMissing", { path: trimmed }));
			}
			return;
		}
		// Skip no-op switch to the already-active vault (normalize trailing slash).
		const current = (getVaultPath() ?? "").replace(/[\\/]+$/, "");
		const next = trimmed.replace(/[\\/]+$/, "");
		if (current && current === next) {
			return;
		}
		await activateVault(trimmed);
	} catch (e) {
		notifyError(errorText(e));
	} finally {
		setVaultBusy(false);
	}
}

export function removeRecent(path: string): void {
	removeRecentVault(path);
	refreshRecentVaults();
}

export async function newWindow(): Promise<void> {
	try {
		if (!isTauri()) {
			notifyError(i18n.t("app:errors.openVaultDesktopOnly"));
			return;
		}
		await openNewWindow();
	} catch (e) {
		notifyError(errorText(e));
	}
}

/** Full refresh: tree, wiki index, library rows. */
export function refreshAll(): void {
	const vaultPath = getVaultPath();
	if (!vaultPath) return;
	void (async () => {
		await refreshTree(vaultPath);
		// Wiki rebuild needs local fs semantics; a remote handle always fails.
		if (!isRemoteVaultHandle(vaultPath)) {
			await rebuildWikiAndNotify(vaultPath);
		}
		await refreshLibrary();
	})();
}

/**
 * After app updates, seed new bundled skills and safely upgrade managed
 * first-party skills (frontmatter `version` only). User-owned files
 * (no/higher/same version) stay put.
 */
export function seedVaultSkills(path: string): void {
	if (!isTauri() || !path) return;
	void (async () => {
		try {
			// A restored vault may have been moved/deleted since the path was
			// persisted; never seed (and thus scaffold) a missing local path.
			if (!isRemoteVaultHandle(path)) {
				const { exists } = await import("@tauri-apps/plugin-fs");
				if (!(await exists(path))) return;
			}
			const result = await ensureVault(path, i18n.language);
			const installed = seededSkillIdsFromCreated(result.created);
			const updated = seededSkillIdsFromCreated(result.updated);
			if (installed.length === 0 && updated.length === 0) return;
			// Path may have changed while ensure was in flight.
			if (getVaultPath() !== path) return;
			if (installed.length > 0) {
				notifySuccess(
					i18n.t("app:vault.skillsSeeded", {
						count: installed.length,
						names: installed.join(", "),
					}),
					{ id: "vault-skills-seeded" },
				);
			}
			if (updated.length > 0) {
				notifySuccess(
					i18n.t("app:vault.skillsUpdated", {
						count: updated.length,
						names: updated.join(", "),
					}),
					{ id: "vault-skills-updated" },
				);
			}
		} catch {
			// Best-effort: opening the vault must not fail if seed is blocked.
		}
	})();
}

/** ⌥⌘R — reveal selected vault path in Finder / Explorer. */
export function revealSelectedInFinder(): void {
	const { treeSelectedPath, vaultPath } = vaultStore.getState();
	const path = treeSelectedPath;
	if (!path || isLibraryVirtualPath(path) || isTrashVirtualPath(path)) return;
	if (isRemoteVaultHandle(vaultPath) || isRemoteVaultHandle(path)) {
		notifyWarning(i18n.t("app:vault.remoteNoFinder"));
		return;
	}
	if (!isTauri()) {
		notifyError(i18n.t("sidebar:fileTree.revealDesktopOnly"));
		return;
	}
	void (async () => {
		try {
			await revealInFileManager(path);
		} catch {
			notifyError(i18n.t("sidebar:fileTree.revealFailed"));
		}
	})();
}

/** ⌥⌘T — open system terminal at selected path (dir = self, file = parent). */
export function openSelectedInTerminal(): void {
	const { treeSelectedPath, vaultPath } = vaultStore.getState();
	const path = treeSelectedPath;
	if (!path || isLibraryVirtualPath(path) || isTrashVirtualPath(path)) return;
	if (isRemoteVaultHandle(vaultPath) || isRemoteVaultHandle(path)) {
		notifyWarning(i18n.t("app:vault.remoteNoTerminal"));
		return;
	}
	if (!isTauri()) {
		notifyError(i18n.t("sidebar:fileTree.openInTerminalDesktopOnly"));
		return;
	}
	void (async () => {
		try {
			await openInTerminal(path);
		} catch {
			notifyError(i18n.t("sidebar:fileTree.openInTerminalFailed"));
		}
	})();
}

type PaperCacheFolder = { path: string; pdfs: string[] };

/** Paper folders under a delete, with the root-level PDFs that key the build cache. */
async function paperFoldersForCacheForget(
	vaultPath: string,
	start: string,
): Promise<PaperCacheFolder[]> {
	const out: PaperCacheFolder[] = [];
	const stack = [start];
	const seen = new Set<string>();
	while (stack.length > 0) {
		const path = stack.pop();
		if (!path) continue;
		const key = path.replace(/\\/g, "/").replace(/\/+$/, "");
		if (seen.has(key)) continue;
		seen.add(key);
		const known = treeFindNode(vaultStore.getState().tree, path);
		if (known?.kind === "file") continue;
		let children: FileNode[];
		try {
			children = await listVaultDirChildren(vaultPath, path);
		} catch {
			continue;
		}
		const enriched = await Promise.all(
			children.map(async (child) => {
				if (child.kind !== "directory" || isPaperInternalDirName(child.name))
					return child;
				if (child.children && !child.childrenPending) return child;
				try {
					const nested = await listVaultDirChildren(vaultPath, child.path);
					return { ...child, children: nested, childrenPending: false };
				} catch {
					return child;
				}
			}),
		);
		const decision = paperDeleteDescent(path, enriched);
		for (const paper of decision.papers) {
			out.push({
				path: paper,
				pdfs: enriched
					.filter(
						(child) =>
							child.kind === "file" &&
							child.name.toLowerCase().endsWith(".pdf"),
					)
					.map((child) => child.path),
			});
		}
		stack.push(...decision.descend);
	}
	return out;
}

async function reflowCacheForgetPlan(
	vaultPath: string,
	absPaths: string[],
): Promise<{ paperKeys: string[]; pdfSha256s: string[] }> {
	const paperKeys = new Set<string>();
	const pdfPaths = new Set<string>();
	for (const start of absPaths) {
		const folders = await paperFoldersForCacheForget(vaultPath, start);
		for (const folder of folders) {
			const rel = vaultRelativePath(vaultPath, folder.path);
			if (rel) paperKeys.add(rel);
			const abs = folder.path.replace(/\\/g, "/").replace(/\/+$/, "");
			if (abs && abs !== rel) paperKeys.add(abs);
			for (const pdf of folder.pdfs) pdfPaths.add(pdf);
		}
	}
	const pdfSha256s: string[] = [];
	for (const pdf of pdfPaths) {
		try {
			pdfSha256s.push(await pdfSha256(await readVaultBytes(pdf)));
		} catch {
			// Missing bytes skip the build cache. The IR directory still goes.
		}
	}
	return { paperKeys: [...paperKeys], pdfSha256s };
}

/** Delete vault paths into the recycle bin (`.agentero/.trash/`). */
export async function trashPathsAndNotify(absPaths: string[]): Promise<void> {
	const vaultPath = getVaultPath();
	if (!vaultPath || !isTauri()) {
		notifyError(i18n.t("sidebar:fileTree.deleteDesktopOnly"));
		return;
	}
	const rootNorm = vaultPath.replace(/\\/g, "/").replace(/\/+$/, "");
	const valid = absPaths
		.map((p) => p.replace(/\\/g, "/").replace(/\/+$/, ""))
		.filter(
			(p) =>
				p &&
				!isLibraryVirtualPath(p) &&
				!isTrashVirtualPath(p) &&
				p !== rootNorm &&
				p.startsWith(`${rootNorm}/`),
		);
	if (valid.length === 0) return;
	if (!(await confirmEmbeddedTableDelete(vaultPath, valid))) return;
	setVaultBusy(true);
	trackInternalRenamePaths(valid, Number.POSITIVE_INFINITY);
	let forgetPlan: { paperKeys: string[]; pdfSha256s: string[] } = {
		paperKeys: [],
		pdfSha256s: [],
	};
	if (!isRemoteVaultHandle(vaultPath)) {
		try {
			forgetPlan = await reflowCacheForgetPlan(vaultPath, valid);
		} catch {
			// Cache cleanup is best-effort. The trash still proceeds.
		}
	}
	try {
		const rels = valid
			.map((p) => vaultRelativePath(vaultPath, p))
			.filter((r): r is string => Boolean(r));
		const trashed = await trashPaths(vaultPath, rels);
		setLastTrashBatch({ vaultPath, batchId: trashed.batchId });
		if (forgetPlan.paperKeys.length > 0 || forgetPlan.pdfSha256s.length > 0) {
			await forgetPaperReflowCache(
				forgetPlan.paperKeys,
				forgetPlan.pdfSha256s,
			).catch(() => {});
		}
		for (const p of valid) closeTabsUnderPath(p);
		// Optimistic prune so a concurrent remote list of the deleted path
		// cannot leave a ghost folder while refresh rebuilds.
		let pruned = vaultStore.getState().tree;
		for (const p of valid) {
			pruned = removeTreeNode(pruned, p);
		}
		setTree(pruned);
		const treeNorm = vaultStore
			.getState()
			.treeSelectedPath?.replace(/\\/g, "/")
			.replace(/\/+$/, "");
		if (
			treeNorm &&
			valid.some((p) => treeNorm === p || treeNorm.startsWith(`${p}/`))
		) {
			setTreeSelectedPath(null);
		}
		await refreshTree(vaultPath);
		if (!isRemoteVaultHandle(vaultPath)) {
			await rebuildWikiAndNotify(vaultPath);
		}
		await refreshLibrary();
	} catch (e) {
		notifyError(
			e instanceof Error ? e.message : i18n.t("sidebar:fileTree.deleteFailed"),
		);
	} finally {
		trackInternalRenamePaths(valid, Date.now() + 2000);
		setVaultBusy(false);
	}
}

export function deleteSelectedPath(): void {
	const path = vaultStore.getState().treeSelectedPath;
	if (!path || isLibraryVirtualPath(path) || isTrashVirtualPath(path)) {
		notifyError(i18n.t("sidebar:fileTree.deleteNeedsSelection"));
		return;
	}
	void trashPathsAndNotify([path]);
}

/** Refresh tree / library / wiki after a recycle-bin restore. */
export async function handleTrashChanged(): Promise<void> {
	const vaultPath = getVaultPath();
	if (!vaultPath) return;
	setTreeSelectedPath(null);
	await refreshTree(vaultPath);
	// Wiki rebuild needs local fs semantics; a remote handle always fails.
	if (!isRemoteVaultHandle(vaultPath)) {
		await rebuildWikiAndNotify(vaultPath);
	}
	await refreshLibrary();
}

/** Empty recycle bin from the trash node context menu (confirm + purge). */
export async function emptyTrash(): Promise<void> {
	const vaultPath = getVaultPath();
	if (!vaultPath || !isTauri()) return;
	try {
		const items = await listTrash(vaultPath);
		if (items.length === 0) return;
		if (
			!window.confirm(
				i18n.t("sidebar:recycleBin.emptyConfirm", { count: items.length }),
			)
		) {
			return;
		}
		await purgeAllTrash(vaultPath);
		bumpTrashReloadSignal();
	} catch (e) {
		notifyError(
			e instanceof Error ? e.message : i18n.t("sidebar:recycleBin.purgeFailed"),
		);
	}
}

/** Core move loop reused by the dialog and by drag-and-drop. */
export async function movePathsTo(
	rawPaths: string[],
	destParentRel: string,
): Promise<MovedPathPair[]> {
	const vaultPath = getVaultPath();
	if (!vaultPath) return [];
	const paths = rawPaths.filter(
		(p) => !isLibraryVirtualPath(p) && !isTrashVirtualPath(p),
	);
	if (paths.length === 0) return [];
	setVaultBusy(true);
	let failed = 0;
	const moved: MovedPathPair[] = [];
	try {
		for (const path of paths) {
			const rel = vaultRelativePath(vaultPath, path);
			if (!rel) {
				failed++;
				continue;
			}
			const destinationParent = normalizeVaultRel(destParentRel) || "papers";
			const expectedToRel = `${destinationParent}/${basenameOf(rel)}`;
			// Already at the requested destination; nothing to do.
			if (normalizeVaultRel(expectedToRel) === normalizeVaultRel(rel)) {
				continue;
			}
			const pendingEventPaths = [path, joinVaultPath(vaultPath, expectedToRel)];
			trackInternalRenamePaths(pendingEventPaths, Number.POSITIVE_INFINITY);
			try {
				const result = await movePaperFolder(
					vaultPath,
					rel,
					destParentRel,
					dirtyVaultPaths(vaultPath),
				);
				const toAbs = joinVaultPath(vaultPath, result.newRel);
				syncMovedPaths(
					vaultPath,
					path,
					toAbs,
					rel,
					result.newRel,
					result.linkUpdate,
				);
				moved.push({ from: path, to: toAbs });
			} catch {
				trackInternalRenamePaths(pendingEventPaths, Date.now() + 2000);
				failed++;
			}
		}
		await refreshTree(vaultPath);
		await refreshLibrary();
		if (failed > 0) {
			notifyWarning(
				i18n.t("sidebar:fileTree.movedWithErrors", { count: failed }),
			);
		}
		return moved;
	} catch (e) {
		notifyError(
			e instanceof Error ? e.message : i18n.t("sidebar:fileTree.moveFailed"),
		);
		return moved;
	} finally {
		setVaultBusy(false);
	}
}

/** Find a tree node by absolute path (case-insensitive). */
function findTreeNode(tree: FileNode[], target: string): FileNode | undefined {
	const key = pathKey(target);
	let found: FileNode | undefined;
	const walk = (nodes: FileNode[]) => {
		for (const n of nodes) {
			if (pathKey(n.path) === key) {
				found = n;
				return;
			}
			if (n.children) walk(n.children);
		}
	};
	walk(tree);
	return found;
}

/** Stage non-virtual vault paths for a subsequent paste (Cut). */
export function cutSelectedPaths(rawPaths: string[]): void {
	const vaultPath = getVaultPath();
	if (!vaultPath) {
		notifyError(i18n.t("sidebar:fileTree.needsVault"));
		return;
	}
	if (!isTauri()) {
		notifyError(i18n.t("sidebar:fileTree.cutDesktopOnly"));
		return;
	}
	if (isRemoteVaultHandle(vaultPath)) {
		notifyWarning(i18n.t("sidebar:fileTree.remoteCutPasteDisabled"));
		return;
	}
	const rootKey = pathKey(vaultPath);
	const valid = rawPaths
		.map((p) => p.replace(/\\/g, "/").replace(/\/+$/, ""))
		.filter(
			(p) =>
				p &&
				pathKey(p).startsWith(`${rootKey}/`) &&
				!isLibraryVirtualPath(p) &&
				!isTrashVirtualPath(p),
		);
	if (valid.length === 0) {
		notifyError(i18n.t("sidebar:fileTree.cutNeedsSelection"));
		return;
	}
	setCutPaths(valid);
	notifyAction(i18n.t("sidebar:fileTree.cutItems", { count: valid.length }), {
		id: "file-tree-cut",
		duration: 6000,
		actionLabel: i18n.t("sidebar:fileTree.clearCut"),
		onAction: () => clearCutPaths(),
	});
}

/** Resolve the destination parent folder for a paste or drop target. */
export function resolvePasteDestination(
	vaultPath: string,
	tree: FileNode[],
	targetPath: string | null | undefined,
): { abs: string; rel: string; isPaperLeaf: boolean } | null {
	if (
		!targetPath ||
		isLibraryVirtualPath(targetPath) ||
		isTrashVirtualPath(targetPath)
	) {
		// No selection / virtual target → paste at vault root.
		return { abs: vaultPath, rel: "", isPaperLeaf: false };
	}
	const norm = targetPath.replace(/\\/g, "/").replace(/\/+$/, "");
	const rootKey = pathKey(vaultPath);
	if (pathKey(norm) === rootKey) {
		return { abs: vaultPath, rel: "", isPaperLeaf: false };
	}
	const node = findTreeNode(tree, norm);
	const isPaperLeaf =
		node?.kind === "directory" && isPaperDirectory(node.path, node.children);

	// Paper folders are minimal catalog units: never paste inside them.
	if (isPaperLeaf) {
		const parentAbs = dirnameOf(norm);
		if (!parentAbs || pathKey(parentAbs) === rootKey) {
			return { abs: vaultPath, rel: "", isPaperLeaf: true };
		}
		return {
			abs: parentAbs,
			rel: vaultRelativePath(vaultPath, parentAbs) || "",
			isPaperLeaf: true,
		};
	}

	if (node?.kind === "directory") {
		return {
			abs: norm,
			rel: vaultRelativePath(vaultPath, norm) || "",
			isPaperLeaf: false,
		};
	}

	// File → use parent directory.
	const parentAbs = dirnameOf(norm);
	if (!parentAbs || pathKey(parentAbs) === rootKey) {
		return { abs: vaultPath, rel: "", isPaperLeaf: false };
	}
	return {
		abs: parentAbs,
		rel: vaultRelativePath(vaultPath, parentAbs) || "",
		isPaperLeaf: false,
	};
}

type PasteDestination = {
	abs: string;
	rel: string;
	isPaperLeaf: boolean;
};

/** A source path and the absolute path it now lives at. */
export type MovedPathPair = { from: string; to: string };

/** Move a list of absolute source paths into a resolved destination parent. */
async function movePathsToDestination(
	vaultPath: string,
	srcAbsPaths: string[],
	dest: PasteDestination,
): Promise<{ failed: string[]; blocked: string[]; moved: MovedPathPair[] }> {
	const destRel = normalizeVaultRel(dest.rel);
	const destUnderPapers = destRel === "papers" || destRel.startsWith("papers/");
	const rootKey = pathKey(vaultPath);
	const failed: string[] = [];
	const blocked: string[] = [];
	const moved: MovedPathPair[] = [];

	for (const srcAbs of srcAbsPaths) {
		const normSrc = srcAbs.replace(/\\/g, "/").replace(/\/+$/, "");
		if (!normSrc || pathKey(normSrc) === rootKey) {
			failed.push(srcAbs);
			continue;
		}
		const srcRel = vaultRelativePath(vaultPath, normSrc);
		if (!srcRel) {
			failed.push(srcAbs);
			continue;
		}

		// Reject moving papers/ root itself.
		if (isPapersRoot(srcRel)) {
			failed.push(srcAbs);
			continue;
		}

		// Reject descendant moves (pasting into the source or its child).
		const destAbsKey = pathKey(dest.abs);
		const srcKey = pathKey(normSrc);
		if (destAbsKey === srcKey || destAbsKey.startsWith(`${srcKey}/`)) {
			failed.push(srcAbs);
			continue;
		}

		// Keep items currently under papers/ inside papers/ to preserve catalog integrity.
		if (isUnderPapers(srcRel) && !destUnderPapers) {
			notifyWarning(
				i18n.t("sidebar:fileTree.paperMoveOutsidePapers", {
					name: basenameOf(srcRel),
				}),
			);
			blocked.push(srcAbs);
			continue;
		}

		const base = basenameOf(srcRel);
		const toRel = destRel ? `${destRel}/${base}` : base;
		const toAbs = joinVaultPath(vaultPath, toRel);
		// Already at the resolved destination; nothing to do.
		if (pathKey(toAbs) === srcKey) {
			continue;
		}
		const pendingEventPaths = [normSrc, toAbs];
		trackInternalRenamePaths(pendingEventPaths, Number.POSITIVE_INFINITY);

		try {
			if (destUnderPapers && isUnderPapers(srcRel)) {
				const result = await movePaperFolder(
					vaultPath,
					srcRel,
					destRel || "papers",
					dirtyVaultPaths(vaultPath),
				);
				syncMovedPaths(
					vaultPath,
					normSrc,
					toAbs,
					srcRel,
					result.newRel,
					result.linkUpdate,
				);
			} else {
				const result = await moveVaultPath(
					vaultPath,
					srcRel,
					toRel,
					dirtyVaultPaths(vaultPath),
				);
				syncMovedPaths(vaultPath, normSrc, toAbs, srcRel, toRel, result);
			}
		} catch {
			trackInternalRenamePaths(pendingEventPaths, Date.now() + 2000);
			failed.push(srcAbs);
			continue;
		}
		moved.push({ from: normSrc, to: toAbs });
	}

	return { failed, blocked, moved };
}

/** Paste previously cut paths into the given target (folder, file, or vault root). */
export async function pasteCutPaths(
	targetPath: string | null | undefined,
): Promise<MovedPathPair[]> {
	const vaultPath = getVaultPath();
	if (!vaultPath) {
		notifyError(i18n.t("sidebar:fileTree.needsVault"));
		return [];
	}
	if (!isTauri()) {
		notifyError(i18n.t("sidebar:fileTree.pasteDesktopOnly"));
		return [];
	}
	if (isRemoteVaultHandle(vaultPath)) {
		notifyWarning(i18n.t("sidebar:fileTree.remoteCutPasteDisabled"));
		return [];
	}

	const { cutPaths } = vaultStore.getState();
	if (cutPaths.length === 0) return [];

	const { tree } = vaultStore.getState();
	const dest = resolvePasteDestination(vaultPath, tree, targetPath);
	if (!dest) {
		notifyError(i18n.t("sidebar:fileTree.pasteNeedsSelection"));
		return [];
	}

	setVaultBusy(true);
	let moved: MovedPathPair[] = [];

	try {
		const {
			failed,
			blocked,
			moved: applied,
		} = await movePathsToDestination(vaultPath, cutPaths, dest);
		moved = applied;
		// Clear successfully moved items; keep failed/blocked ones staged so the
		// user sees what did not move.
		setCutPaths([...failed, ...blocked]);
		await refreshTree(vaultPath);
		await refreshLibrary();
		if (!isRemoteVaultHandle(vaultPath)) {
			await rebuildWikiAndNotify(vaultPath);
		}
		if (failed.length > 0 || blocked.length > 0) {
			notifyWarning(
				i18n.t("sidebar:fileTree.pastedWithErrors", {
					count: failed.length + blocked.length,
				}),
			);
		}
	} catch (e) {
		notifyError(
			e instanceof Error ? e.message : i18n.t("sidebar:fileTree.pasteFailed"),
		);
	} finally {
		setVaultBusy(false);
	}
	return moved;
}

/** Move a list of paths to the destination implied by the drop target. */
export async function dropMovePaths(
	rawPaths: string[],
	targetPath: string | null | undefined,
): Promise<MovedPathPair[]> {
	const vaultPath = getVaultPath();
	if (!vaultPath) {
		notifyError(i18n.t("sidebar:fileTree.needsVault"));
		return [];
	}
	if (!isTauri()) {
		notifyError(i18n.t("sidebar:fileTree.moveDesktopOnly"));
		return [];
	}
	if (isRemoteVaultHandle(vaultPath)) {
		notifyWarning(i18n.t("sidebar:fileTree.remoteCutPasteDisabled"));
		return [];
	}

	const { tree } = vaultStore.getState();
	const dest = resolvePasteDestination(vaultPath, tree, targetPath);
	if (!dest) {
		notifyError(i18n.t("sidebar:fileTree.pasteNeedsSelection"));
		return [];
	}

	setVaultBusy(true);

	try {
		const { failed, blocked, moved } = await movePathsToDestination(
			vaultPath,
			rawPaths,
			dest,
		);
		await refreshTree(vaultPath);
		await refreshLibrary();
		if (!isRemoteVaultHandle(vaultPath)) {
			await rebuildWikiAndNotify(vaultPath);
		}
		if (failed.length > 0 || blocked.length > 0) {
			notifyWarning(
				i18n.t("sidebar:fileTree.movedWithErrors", {
					count: failed.length + blocked.length,
				}),
			);
		}
		return moved;
	} catch (e) {
		notifyError(
			e instanceof Error ? e.message : i18n.t("sidebar:fileTree.moveFailed"),
		);
		return [];
	} finally {
		setVaultBusy(false);
	}
}

/** Start inline rename for a tree path. */
export function startRenamePath(path: string): void {
	const vaultPath = getVaultPath();
	if (!vaultPath || isRemoteVaultHandle(vaultPath)) {
		notifyWarning(i18n.t("app:vault.remoteNoAutoLinkRepair"));
		return;
	}
	const fromRel = vaultRelativePath(vaultPath, path);
	if (!fromRel) return;
	setRenameDraft({ path, currentName: basenameOf(path) });
}

export function cancelRenamePath(): void {
	setRenameDraft(null);
}

export async function confirmRenamePath(
	path: string,
	nextName: string,
): Promise<void> {
	const vaultPath = getVaultPath();
	if (!vaultPath) {
		setRenameDraft(null);
		return;
	}
	const trimmed = nextName.trim();
	if (!isValidVaultEntryName(trimmed)) {
		notifyError(i18n.t("sidebar:fileTree.invalidName"));
		setRenameDraft(null);
		return;
	}
	const fromRel = vaultRelativePath(vaultPath, path);
	if (!fromRel) {
		notifyError(i18n.t("sidebar:fileTree.renameFailed"));
		setRenameDraft(null);
		return;
	}
	const currentName = basenameOf(fromRel);
	if (trimmed === currentName) {
		setRenameDraft(null);
		return;
	}
	const parent = fromRel.includes("/")
		? fromRel.slice(0, fromRel.lastIndexOf("/"))
		: "";
	const node = treeFindNode(vaultStore.getState().tree, path);
	const plan = planVaultRename({
		parentRel: parent,
		currentName,
		nextName: trimmed,
		kind: node?.kind ?? "directory",
	});
	const toRel = plan.toRel;
	const toAbs = joinVaultPath(vaultPath, toRel);
	const folderAbs = plan.folderRel
		? joinVaultPath(vaultPath, plan.folderRel)
		: null;
	const pendingEventPaths = folderAbs
		? [path, folderAbs, toAbs]
		: [path, toAbs];
	trackInternalRenamePaths(pendingEventPaths, Number.POSITIVE_INFINITY);
	setVaultBusy(true);
	let createdFolder = false;
	try {
		if (folderAbs && !(await vaultPathExists(folderAbs))) {
			await createVaultDirectory(folderAbs);
			createdFolder = true;
		}
		const result = await moveVaultPath(
			vaultPath,
			fromRel,
			toRel,
			dirtyVaultPaths(vaultPath),
		);
		syncMovedPaths(vaultPath, path, toAbs, fromRel, toRel, result);
		await refreshTree(vaultPath);
		await refreshLibrary();
		setRenameDraft(null);
		notifySuccess(
			i18n.t("sidebar:fileTree.renamedLinks", {
				count: result.updatedSources.length,
			}),
		);
	} catch (error) {
		// Drop the draft before anything else: leaving it set keeps the inline
		// editor mounted and blocks every selection, context menu and drop
		// handler, so the tree never recovers. Restore the row instead and let
		// the toast explain the failure.
		setRenameDraft(null);
		if (createdFolder && folderAbs) {
			// Do not leave an empty folder behind when the move is rejected.
			try {
				await removeVaultPath(folderAbs);
				await refreshTree(vaultPath);
			} catch {
				// Best-effort cleanup; the original error is more useful.
			}
		}
		trackInternalRenamePaths(pendingEventPaths, Date.now() + 2000);
		// The row stays in edit mode until this clears, and selection, context
		// menus, and drag all refuse to run while a rename draft exists.
		setRenameDraft(null);
		notifyError(
			error instanceof Error
				? error.message
				: i18n.t("sidebar:fileTree.renameFailed"),
		);
		// The rename field locks itself before this returns. Reject so it can
		// accept Escape again if it is still mounted.
		throw error;
	} finally {
		setVaultBusy(false);
	}
}

async function tableIdOf(absPath: string): Promise<string | null> {
	try {
		const text = await readVaultFile(absPath);
		const id = (JSON.parse(text) as { id?: unknown }).id;
		return typeof id === "string" && id.trim() ? id : null;
	} catch {
		return null;
	}
}

/**
 * Confirm before deleting a research table that notes embed.
 * A failed lookup reports the error and still allows the delete.
 */
async function confirmEmbeddedTableDelete(
	vaultPath: string,
	absPaths: string[],
): Promise<boolean> {
	const { isResearchTablePath } = await import("@/lib/research-table/model");
	const tables = absPaths.filter((path) => isResearchTablePath(path));
	if (tables.length === 0) return true;
	const { researchTableBacklinks } = await import(
		"@/lib/research-table/catalog"
	);
	let count = 0;
	for (const abs of tables) {
		const rel = vaultRelativePath(vaultPath, abs);
		if (!rel) continue;
		try {
			const id = await tableIdOf(abs);
			const notes = await researchTableBacklinks({
				vaultPath,
				path: rel,
				id: id ?? undefined,
			});
			count += notes.length;
		} catch (error) {
			notifyError(errorText(error));
		}
	}
	if (count < 1) return true;
	return window.confirm(
		i18n.t("sidebar:fileTree.deleteTableConfirm", { count }),
	);
}

async function writeExperimentPair(
	vaultPath: string,
	parent: string,
	name: string,
): Promise<void> {
	const { createResearchTable, TABLE_SUFFIX } = await import(
		"@/lib/research-table/model"
	);
	const { experimentFileStem, experimentNoteMarkdown } = await import(
		"@/lib/markdown/experiment"
	);
	const stem = experimentFileStem(name);
	const tableName = `${stem}${TABLE_SUFFIX}`;
	const noteName = `${stem}.md`;
	if (
		!stem ||
		!isValidVaultEntryName(tableName) ||
		!isValidVaultEntryName(noteName)
	) {
		notifyError(i18n.t("sidebar:fileTree.invalidName"));
		return;
	}
	const tableAbs = joinVaultPath(parent, tableName);
	const noteAbs = joinVaultPath(parent, noteName);
	if (await vaultPathExists(tableAbs)) {
		notifyError(i18n.t("sidebar:fileTree.alreadyExists", { name: tableName }));
		return;
	}
	if (await vaultPathExists(noteAbs)) {
		notifyError(i18n.t("sidebar:fileTree.alreadyExists", { name: noteName }));
		return;
	}
	const rel = vaultRelativePath(vaultPath, tableAbs);
	if (!rel) {
		notifyError(i18n.t("sidebar:fileTree.invalidName"));
		return;
	}
	const table = createResearchTable(stem);
	table.fields[0].name = i18n.t("editor:researchTable.name");
	await writeVaultFile(tableAbs, `${JSON.stringify(table, null, 2)}\n`);
	try {
		await writeVaultFile(noteAbs, experimentNoteMarkdown(table.id, rel));
	} catch (error) {
		try {
			await removeVaultPath(tableAbs);
		} catch {
			// The note error is the one the caller should see.
		}
		throw error;
	}
	await refreshTree(vaultPath);
	openPath(noteAbs);
}

export function startCreate(
	kind: TreeCreateKind,
	parentPath: string,
	writeParentPath?: string,
): void {
	if (!getVaultPath() || !isTauri()) {
		notifyError(i18n.t("sidebar:fileTree.needsVault"));
		return;
	}
	setCreateDraft({
		kind,
		parentPath,
		...(writeParentPath ? { writeParentPath } : {}),
	});
}

export function cancelCreate(): void {
	setCreateDraft(null);
}

export async function createVaultFolder(
	vaultPath: string,
	parentPath: string,
	name: string,
): Promise<string> {
	const trimmed = name.trim();
	if (!isValidVaultEntryName(trimmed)) {
		throw new Error(i18n.t("sidebar:fileTree.invalidName"));
	}
	const path = joinVaultPath(parentPath, trimmed);
	if (await vaultPathExists(path)) {
		throw new Error(
			i18n.t("sidebar:fileTree.alreadyExists", { name: trimmed }),
		);
	}
	await createVaultDirectory(path);
	await refreshTree(vaultPath);
	return path;
}

export async function confirmCreate(name: string): Promise<void> {
	const { createDraft } = vaultStore.getState();
	const vaultPath = getVaultPath();
	if (!createDraft || !vaultPath || !isTauri()) {
		setCreateDraft(null);
		return;
	}
	const trimmed = name.trim();
	if (!isValidVaultEntryName(trimmed)) {
		notifyError(i18n.t("sidebar:fileTree.invalidName"));
		setCreateDraft(null);
		return;
	}
	const targetParent = createDraft.writeParentPath ?? createDraft.parentPath;
	const full = joinVaultPath(targetParent, trimmed);
	const kind = createDraft.kind;
	// Clear draft first so the tree can re-render after create.
	setCreateDraft(null);
	try {
		setVaultBusy(true);
		if (kind === "experiment") {
			await writeExperimentPair(vaultPath, targetParent, trimmed);
			return;
		}
		if (kind === "folder") {
			// Paper folders write under `attachments/`; create that bucket first
			// for remote vaults, where mkdir is not recursive.
			if (
				createDraft.writeParentPath &&
				!(await vaultPathExists(targetParent))
			) {
				await createVaultDirectory(targetParent);
			}
			const path = await createVaultFolder(vaultPath, targetParent, trimmed);
			setTreeSelectedPath(path);
			return;
		}
		// Use vault-aware exists: local FS plugin cannot see `remote:<id>/…`.
		if (await vaultPathExists(full)) {
			notifyError(i18n.t("sidebar:fileTree.alreadyExists", { name: trimmed }));
			return;
		}
		const { createResearchTable, isResearchTablePath, researchTableStem } =
			await import("@/lib/research-table/model");
		const table = isResearchTablePath(trimmed)
			? createResearchTable(researchTableStem(trimmed))
			: null;
		if (table) table.fields[0].name = i18n.t("editor:researchTable.name");
		const initialContent = table ? `${JSON.stringify(table, null, 2)}\n` : "";
		await writeVaultFile(full, initialContent);
		await refreshTree(vaultPath);
		openPath(full);
	} catch (e) {
		notifyError(errorText(e));
	} finally {
		setVaultBusy(false);
	}
}

/**
 * Create an empty note in `parentPath` under a unique default name and open it.
 * The file tree asks for a name inline; the notes column switcher has no input
 * on screen, so it starts one and lets the user rename it afterwards.
 * Returns the created path so the caller can offer an inline rename.
 */
export async function createNoteInFolder(
	parentPath: string,
): Promise<string | null> {
	const vaultPath = getVaultPath();
	if (!vaultPath || !isTauri()) {
		notifyError(i18n.t("sidebar:fileTree.needsVault"));
		return null;
	}
	try {
		setVaultBusy(true);
		const base = i18n.t("sidebar:fileTree.untitledNote");
		let name = `${base}.md`;
		for (let index = 2; index < 100; index += 1) {
			if (!(await vaultPathExists(joinVaultPath(parentPath, name)))) break;
			name = `${base} ${index}.md`;
		}
		const full = joinVaultPath(parentPath, name);
		await writeVaultFile(full, "");
		await refreshTree(vaultPath);
		openPath(full);
		return full;
	} catch (e) {
		notifyError(errorText(e));
		return null;
	} finally {
		setVaultBusy(false);
	}
}

export async function createNewVault(): Promise<void> {
	try {
		if (!isTauri()) {
			notifyError(i18n.t("app:errors.openVaultDesktopOnly"));
			return;
		}
		setVaultBusy(true);
		const path = await pickCreateVaultDirectory();
		if (!path) return;
		const result = await createVault(path, i18n.language);
		const root = result.path || path;
		await activateVault(root);
		const sep = root.includes("\\") ? "\\" : "/";
		const openRel = result.openPath || "AGENTS.md";
		const openAbs = `${root.replace(/[\\/]+$/, "")}${sep}${openRel.replace(/\//g, sep)}`;
		openPath(openAbs);
	} catch (e) {
		notifyError(errorText(e));
	} finally {
		setVaultBusy(false);
	}
}

/** Welcome-page entry: create a vault, then open the Zotero migrate dialog. */
export async function migrateZoteroFromWelcome(): Promise<void> {
	try {
		if (!isTauri()) {
			notifyError(i18n.t("app:errors.openVaultDesktopOnly"));
			return;
		}
		setVaultBusy(true);
		const path = await pickCreateVaultDirectory(
			i18n.t("app:vault.zoteroVaultDialogTitle"),
		);
		if (!path) return;
		if (await isZoteroDataDir(path)) {
			notifyError(i18n.t("sidebar:zoteroMigrate.vaultIsZotero"));
			return;
		}
		const result = await createVault(path, i18n.language);
		const root = result.path || path;
		await activateVault(root);
		setZoteroOpen(true);
	} catch (e) {
		notifyError(errorText(e));
	} finally {
		setVaultBusy(false);
	}
}

/**
 * Validate a restored local Vault: the path can remain in localStorage after
 * the directory is deleted. Clears all vault state when missing.
 *
 * Resolves once the check settles so callers can order work after it.
 */
export function validateRestoredVault(): Promise<void> {
	const restoredPath = getVaultPath();
	if (!isTauri() || !restoredPath || isRemoteVaultHandle(restoredPath)) {
		return Promise.resolve();
	}
	return ensureLocalFsScope(restoredPath)
		.then(() => import("@tauri-apps/plugin-fs"))
		.then(({ exists }) => exists(restoredPath))
		.then((pathExists) => {
			if (pathExists || getVaultPath() !== restoredPath) return;
			saveVaultPath(null);
			setVaultPath(null);
			setTree([]);
			resetOpenTabs();
			setActiveTabId(null);
			clearClosedTabs();
			setTreeSelectedPath(null);
			notifyError(
				i18n.t("app:vault.restoredVaultMissing", {
					path: displayPath(restoredPath),
				}),
			);
		})
		.catch(() => {
			// Leave the restored state intact when the existence check fails.
		});
}
