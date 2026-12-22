import { trashOpenResources } from "@/lib/workspace/resource-change";
import { removeSidebarViewForTransfer } from "@/lib/workspace/sidebar-tabs";
/**
 * Vault actions: vault switching, tree CRUD (create/trash/move/rename),
 * Finder/terminal reveal, and recycle-bin maintenance. Cross-domain effects
 * (open tabs, wiki links, library rows) flow through the domain stores.
 */

import i18n from "@/i18n";
import { clearSelections } from "@/lib/agent/selection-store";
import { clearVisualDrafts } from "@/lib/agent/visual-context-store";
import { errorText } from "@/lib/core/error";
import { dirnameOf, displayPath } from "@/lib/core/path";
import { flushPendingLayouts, preloadWorkspaceLayout } from "@/lib/layout";
import {
	arePaperNotes,
	collectPaperFoldersFromTree,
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
import {
	notifyAction,
	notifyError,
	notifySuccess,
	notifyWarning,
} from "@/lib/platform/notify";
import { isTauri } from "@/lib/platform/tauri";
import { setZoteroOpen } from "@/lib/shell/ui-store";
import type { FileNode } from "@/lib/vault";
import {
	createVault,
	createVaultDirectory,
	createVaultFile,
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
	clearCutPaths,
	currentVaultSession,
	getVaultPath,
	refreshRecentVaults,
	refreshTree,
	setCreateDraft,
	setCutPaths,
	setRenameDraft,
	setTree,
	setTreeSelectedPath,
	setVaultBusy,
	setVaultPath,
	vaultStore,
} from "@/lib/vault/store";
import { isWritingProjectMetadataPath } from "@/lib/vault/writing-manifest";
import { moveVaultPath, normalizeVaultRel } from "@/lib/wiki";
import {
	rebuildWikiAndNotify,
	trackInternalRenamePaths,
} from "@/lib/wiki/store";
import {
	closeTabsUnderPath,
	dirtyVaultPaths,
	openPath,
} from "@/lib/workspace/actions";
import { syncMovedPaths } from "@/lib/workspace/actions/wiki-rename";
import { dockHandle } from "@/lib/workspace/dock-registry";
import {
	openWritingSourceAt,
	selectCampaign,
} from "@/lib/workspace/navigation";
import { prepareLeave } from "@/lib/workspace/prepare-leave";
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

// Preparation can overlap, but only the newest request can start committing.
// Once disconnect begins the old remote may be gone, so finish that commit
// before considering another one. A rejected commit never poisons the queue.
let latestSwitch = 0;
let switchQueue = Promise.resolve();

export async function activateVault(path: string): Promise<void> {
	await switchVault(path, ++latestSwitch);
}

async function switchVault(path: string, ticket: number): Promise<boolean> {
	const isCurrent = () => ticket === latestSwitch;
	if (!isCurrent()) return false;
	const current = getVaultPath();
	if (current && current.replace(/[\\/]+$/, "") === path.replace(/[\\/]+$/, ""))
		return true;
	await preloadWorkspaceLayout(path, {
		label: currentWindowLabel(),
		fresh: isFreshWindow(),
		isCurrent,
	});
	const commit = switchQueue.then(async () => {
		if (!isCurrent()) return false;
		const prev = getVaultPath();
		if (!prev) {
			commitVault(path);
			return true;
		}
		return prepareLeave({ reason: "switch-vault" }, async () => {
			if (!isCurrent()) return false;
			flushPendingLayouts();
			const live = dockHandle()?.snapshotLayout?.();
			if (live) saveWorkspaceLayout(currentWindowLabel(), prev, live);
			const prevId = remoteSessionIdFromHandle(prev);
			if (prevId) {
				// Once remote publication starts there is no safe way to edit
				// against the outgoing connection. Restore input even on failure.
				const root =
					typeof document === "undefined"
						? null
						: document.getElementById("root");
				const inert = root?.inert ?? false;
				if (root) root.inert = true;
				try {
					await remoteDisconnect(prevId);
					clearRemoteSessionMeta();
				} finally {
					if (root) root.inert = inert;
				}
			}
			commitVault(path);
			return true;
		});
	});
	switchQueue = commit.then(
		() => {},
		() => {},
	);
	if (!(await commit)) return false;
	if (!isRemoteVaultHandle(path)) await rebuildWikiAndNotify(path);
	return isCurrent();
}

function commitVault(path: string): void {
	// The main window holds from vault:opened, popouts after activation.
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
}

async function requestVaultOpen(
	open: (ticket: number) => Promise<void>,
): Promise<void> {
	if (!isTauri()) {
		notifyError(i18n.t("app:errors.openVaultDesktopOnly"));
		return;
	}
	const ticket = ++latestSwitch;
	setVaultBusy(true);
	try {
		await open(ticket);
	} catch (error) {
		if (ticket === latestSwitch) notifyError(errorText(error));
	} finally {
		if (ticket === latestSwitch) setVaultBusy(false);
	}
}

export function openVault(): Promise<void> {
	return requestVaultOpen(async (ticket) => {
		const path = await pickVaultDirectory();
		if (path) await switchVault(path, ticket);
	});
}

export function openRemoteVault(args: {
	host: string;
	user?: string;
	remotePath: string;
}): Promise<void> {
	return requestVaultOpen(async (ticket) => {
		const info = await remoteConnect(args);
		try {
			await switchVault(info.vaultHandle, ticket);
		} finally {
			// A superseded candidate never became this window's connection.
			if (getVaultPath() !== info.vaultHandle)
				await remoteDisconnect(info.sessionId);
		}
		if (getVaultPath() !== info.vaultHandle) return;
		saveRemoteSessionMeta(info);
		rememberRecentRemoteVault({
			kind: "remote",
			host: args.host,
			user: args.user,
			remotePath: args.remotePath,
			label: info.displayName,
		});
	});
}

export async function openRecentVault(path: string): Promise<void> {
	await openLocalVaultPath(path, { missingAsRecentError: true });
}

/**
 * Attach a popout window (`doc` / `feature`) to a local or remote vault
 * without mutating `LAST_VAULT_KEY`, reordering or pruning `recentVaults`,
 * firing `track("vault.open")`, or touching main-window workspace layout
 * persistence. Returns `true` when the window is attached to `vaultPath`.
 */
export async function attachWindowToVault(vaultPath: string): Promise<boolean> {
	const trimmed = vaultPath?.trim();
	if (!trimmed || !isTauri()) return false;
	const current = getVaultPath();
	if (
		current &&
		current.replace(/[\\/]+$/, "") === trimmed.replace(/[\\/]+$/, "")
	) {
		return true;
	}
	const ticket = ++latestSwitch;
	setVaultBusy(true);
	try {
		if (!isRemoteVaultHandle(trimmed)) {
			await ensureLocalFsScope(trimmed);
			const { exists } = await import("@tauri-apps/plugin-fs");
			const found = await exists(trimmed);
			if (ticket !== latestSwitch) return false;
			if (!found) {
				notifyError(i18n.t("app:vault.openPathMissing", { path: trimmed }));
				return false;
			}
		}
		if (ticket !== latestSwitch) return false;
		setVaultPath(trimmed);
		setTreeSelectedPath(null);
		setLibraryQuery("");
		setLibraryScopePath(null);
		clearVisualDrafts();
		clearSelections();
		if (!isRemoteVaultHandle(trimmed)) {
			await rebuildWikiAndNotify(trimmed);
		}
		return ticket === latestSwitch;
	} catch (error) {
		if (ticket === latestSwitch) notifyError(errorText(error));
		return false;
	} finally {
		if (ticket === latestSwitch) setVaultBusy(false);
	}
}

/** Open a local directory (recent, deep link, CLI). */
export async function openLocalVaultPath(
	path: string,
	opts?: { missingAsRecentError?: boolean },
): Promise<void> {
	const trimmed = path?.trim();
	if (!trimmed) return;
	return requestVaultOpen(async (ticket) => {
		await ensureLocalFsScope(trimmed);
		const { exists } = await import("@tauri-apps/plugin-fs");
		const found = await exists(trimmed);
		if (ticket !== latestSwitch) return;
		if (!found) {
			if (opts?.missingAsRecentError) {
				removeRecentVault(trimmed);
				refreshRecentVaults();
				notifyError(i18n.t("app:vault.recentMissing", { path: trimmed }));
			} else {
				notifyError(i18n.t("app:vault.openPathMissing", { path: trimmed }));
			}
			return;
		}
		await switchVault(trimmed, ticket);
	});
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

/** Manual refresh and structural mutations share the same ordered reads. */
async function refreshVaultContents(path: string) {
	const session = currentVaultSession();
	if (path !== session.vaultPath) return;
	await refreshTree(path);
	if (!session.isActive()) return;
	if (!isRemoteVaultHandle(path)) await rebuildWikiAndNotify(path);
	if (session.isActive()) await refreshLibrary();
}

export function refreshAll(): void {
	const path = getVaultPath();
	if (path) void refreshVaultContents(path);
}

/** Bootstrap fresh vaults, then check for package updates off the startup path. */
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
			if (getVaultPath() === path) {
				const { checkInstructions } = await import(
					"@/lib/shell/instruction-reminder"
				);
				void checkInstructions(path).catch(() => {
					/* optional check on open */
				});
			}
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
	const session = currentVaultSession();
	const vaultPath = session.vaultPath;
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
	if (
		!(await confirmEmbeddedTableDelete(vaultPath, valid)) ||
		!session.isActive()
	)
		return;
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
		if (!session.isActive()) return;
		let moved: string[] = [];
		await trashOpenResources(
			valid,
			async () => {
				const trashed = await trashPaths(vaultPath, rels);
				if (!session.isActive()) return [];
				setLastTrashBatch({ vaultPath, batchId: trashed.batchId });
				moved = trashed.rels.map((rel) => joinVaultPath(vaultPath, rel));
				return moved;
			},
			(path, ids) => {
				closeTabsUnderPath(path);
				for (const id of ids) removeSidebarViewForTransfer(id);
			},
		);
		if (!session.isActive() || !moved.length) return;
		if (forgetPlan.paperKeys.length > 0 || forgetPlan.pdfSha256s.length > 0) {
			await forgetPaperReflowCache(
				forgetPlan.paperKeys,
				forgetPlan.pdfSha256s,
			).catch(() => {});
		}
		if (!session.isActive()) return;
		// Optimistic prune so a concurrent remote list of the deleted path
		// cannot leave a ghost folder while refresh rebuilds.
		let pruned = vaultStore.getState().tree;
		for (const p of moved) {
			pruned = removeTreeNode(pruned, p);
		}
		setTree(pruned);
		const treeNorm = vaultStore
			.getState()
			.treeSelectedPath?.replace(/\\/g, "/")
			.replace(/\/+$/, "");
		if (
			treeNorm &&
			moved.some((p) => treeNorm === p || treeNorm.startsWith(`${p}/`))
		) {
			setTreeSelectedPath(null);
		}
		await refreshVaultContents(vaultPath);
	} catch (e) {
		notifyError(
			e instanceof Error ? e.message : i18n.t("sidebar:fileTree.deleteFailed"),
		);
	} finally {
		trackInternalRenamePaths(valid, Date.now() + 2000);
		if (session.isActive()) setVaultBusy(false);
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
	await refreshVaultContents(vaultPath);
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

/** Keep watcher suppression and workspace updates paired with each host move. */
async function moveItem(
	vault: string,
	from: string,
	fromRel: string,
	toRel: string,
	paperParent?: string,
): Promise<MovedPathPair> {
	const pending = [from, joinVaultPath(vault, toRel)];
	trackInternalRenamePaths(pending, Number.POSITIVE_INFINITY);
	try {
		const dirty = dirtyVaultPaths(vault);
		const { newRel, linkUpdate } =
			paperParent !== undefined
				? await movePaperFolder(vault, fromRel, paperParent, dirty)
				: {
						newRel: toRel,
						linkUpdate: await moveVaultPath(vault, fromRel, toRel, dirty),
					};
		const to = joinVaultPath(vault, newRel);
		syncMovedPaths(vault, from, to, fromRel, newRel, linkUpdate);
		return { from, to };
	} finally {
		trackInternalRenamePaths(pending, Date.now() + 2000);
	}
}

/** Library and sidebar dialogs move paper folders only. */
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
			try {
				moved.push(
					await moveItem(vaultPath, path, rel, expectedToRel, destParentRel),
				);
			} catch (e) {
				failed++;
				notifyMoveTargetExists(e, basenameOf(rel));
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

/**
 * Destination parent folder for a paste or drop target. Files land in their
 * parent folder, and so does a paper unit — unless every source is a note the
 * paper can take, then the notes land in the paper root.
 */
export function resolvePasteDestination(
	vaultPath: string,
	tree: FileNode[],
	targetPath: string | null | undefined,
	srcAbsPaths: string[],
): PasteDestination | null {
	if (
		!targetPath ||
		isLibraryVirtualPath(targetPath) ||
		isTrashVirtualPath(targetPath)
	) {
		// No selection / virtual target → paste at vault root.
		return { abs: vaultPath, rel: "" };
	}
	const norm = targetPath.replace(/\\/g, "/").replace(/\/+$/, "");
	const rootKey = pathKey(vaultPath);
	if (pathKey(norm) === rootKey) {
		return { abs: vaultPath, rel: "" };
	}
	const node = findTreeNode(tree, norm);
	const paper =
		node?.kind === "directory" && isPaperDirectory(node.path, node.children);
	const abs =
		node?.kind === "directory" &&
		(!paper || arePaperNotes(srcAbsPaths, (src) => findTreeNode(tree, src)))
			? norm
			: dirnameOf(norm);
	if (!abs || pathKey(abs) === rootKey) return { abs: vaultPath, rel: "" };
	return { abs, rel: vaultRelativePath(vaultPath, abs) || "" };
}

type PasteDestination = {
	abs: string;
	rel: string;
};

/**
 * The Host never overwrites a move target. Name that reason instead of only
 * counting the item as failed.
 */
function notifyMoveTargetExists(error: unknown, name: string): void {
	if (/already exists/i.test(errorText(error))) {
		notifyWarning(i18n.t("sidebar:fileTree.moveTargetExists", { name }));
	}
}

/** A source path and the absolute path it now lives at. */
export type MovedPathPair = { from: string; to: string };

/** Move a list of absolute source paths into a resolved destination parent. */
async function movePathsToDestination(
	vaultPath: string,
	srcAbsPaths: string[],
	dest: PasteDestination,
	tree: FileNode[],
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

		// A paper unit, or a folder holding one, stays under papers/ to preserve
		// catalog integrity. Notes and attachments inside a unit may leave.
		const srcNode = findTreeNode(tree, normSrc);
		const holdsPaper = srcNode
			? collectPaperFoldersFromTree([srcNode]).length > 0
			: isUnderPapers(srcRel);
		if (holdsPaper && !destUnderPapers) {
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
		try {
			const paperParent =
				destUnderPapers && isUnderPapers(srcRel) ? destRel : undefined;
			moved.push(
				await moveItem(vaultPath, normSrc, srcRel, toRel, paperParent),
			);
		} catch (e) {
			failed.push(srcAbs);
			notifyMoveTargetExists(e, base);
		}
	}

	return { failed, blocked, moved };
}

export function pasteCutPaths(targetPath: string | null | undefined) {
	return moveTreeSelection(targetPath, "paste");
}

export function dropMovePaths(
	rawPaths: string[],
	targetPath: string | null | undefined,
) {
	return moveTreeSelection(targetPath, rawPaths);
}

async function moveTreeSelection(
	targetPath: string | null | undefined,
	source: "paste" | string[],
): Promise<MovedPathPair[]> {
	const paste = source === "paste";
	const vaultPath = getVaultPath();
	if (!vaultPath) {
		notifyError(i18n.t("sidebar:fileTree.needsVault"));
		return [];
	}
	if (!isTauri()) {
		notifyError(
			i18n.t(
				paste
					? "sidebar:fileTree.pasteDesktopOnly"
					: "sidebar:fileTree.moveDesktopOnly",
			),
		);
		return [];
	}
	if (isRemoteVaultHandle(vaultPath)) {
		notifyWarning(i18n.t("sidebar:fileTree.remoteCutPasteDisabled"));
		return [];
	}
	const { tree, cutPaths } = vaultStore.getState();
	if (paste && !cutPaths.length) return [];
	const sources = paste ? cutPaths : source;
	const dest = resolvePasteDestination(vaultPath, tree, targetPath, sources);
	if (!dest) {
		notifyError(i18n.t("sidebar:fileTree.pasteNeedsSelection"));
		return [];
	}
	setVaultBusy(true);
	let moved: MovedPathPair[] = [];
	try {
		const result = await movePathsToDestination(vaultPath, sources, dest, tree);
		moved = result.moved;
		const remaining = [...result.failed, ...result.blocked];
		if (paste) setCutPaths(remaining);
		await refreshTree(vaultPath);
		await refreshLibrary();
		await rebuildWikiAndNotify(vaultPath);
		if (remaining.length)
			notifyWarning(
				i18n.t(
					paste
						? "sidebar:fileTree.pastedWithErrors"
						: "sidebar:fileTree.movedWithErrors",
					{ count: remaining.length },
				),
			);
		return moved;
	} catch (e) {
		notifyError(
			e instanceof Error
				? e.message
				: i18n.t(
						paste
							? "sidebar:fileTree.pasteFailed"
							: "sidebar:fileTree.moveFailed",
					),
		);
		return paste ? moved : [];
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
	let rollbackFolder: string | null = null;
	try {
		if (folderAbs && !(await vaultPathExists(folderAbs))) {
			await createVaultDirectory(folderAbs);
			rollbackFolder = folderAbs;
		}
		const result = await moveVaultPath(
			vaultPath,
			fromRel,
			toRel,
			dirtyVaultPaths(vaultPath),
		);
		// The move is committed. A later refresh failure must not undo it.
		rollbackFolder = null;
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
		if (rollbackFolder) {
			// Do not leave an empty folder behind when the move is rejected.
			try {
				await removeVaultPath(rollbackFolder, { recursive: false });
				await refreshTree(vaultPath);
			} catch {
				// Best-effort cleanup; the original error is more useful.
			}
		}
		notifyError(
			error instanceof Error
				? error.message
				: i18n.t("sidebar:fileTree.renameFailed"),
		);
		// The rename field locks itself before this returns. Reject so it can
		// accept Escape again if it is still mounted.
		throw error;
	} finally {
		trackInternalRenamePaths(pendingEventPaths, Date.now() + 2000);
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

/** Create a campaign from the tree and open its workbench. */
async function createExperimentCampaign(
	vaultPath: string,
	title: string,
): Promise<void> {
	const { labStore } = await import("@/lib/experiments/lab-store");
	const created = await labStore.getState().createCampaign({
		vault: vaultPath,
		id: null,
		title,
		goal: null,
		kind: "eln",
		autonomy: "eln",
		metricName: null,
		metricDirection: null,
		metricBaseline: null,
		metricTarget: null,
		defaultMachine: null,
		allowedMachines: [],
		repoPath: null,
		baseBranch: null,
		envCmd: null,
		linkedPapers: [],
		linkedNotes: [],
		maxRuns: null,
		maxDurationMins: null,
		locale: i18n.language,
	});
	await refreshTree(vaultPath);
	selectCampaign(created.id);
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
	if (
		!createDraft ||
		createDraft.kind === "project" ||
		!vaultPath ||
		!isTauri()
	) {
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
		if (isWritingProjectMetadataPath(vaultPath, full)) {
			notifyError(i18n.t("sidebar:writing.invalidProjectConfig"));
			return;
		}
		if (kind === "experiment") {
			await createExperimentCampaign(vaultPath, trimmed);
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
		const { createResearchTable, isResearchTablePath, researchTableStem } =
			await import("@/lib/research-table/model");
		const table = isResearchTablePath(trimmed)
			? createResearchTable(researchTableStem(trimmed))
			: null;
		if (table) table.fields[0].name = i18n.t("editor:researchTable.name");
		const initialContent = table ? `${JSON.stringify(table, null, 2)}\n` : "";
		if (!(await createVaultFile(full, initialContent))) {
			notifyError(i18n.t("sidebar:fileTree.alreadyExists", { name: trimmed }));
			return;
		}
		await refreshTree(vaultPath);
		if (getVaultPath() === vaultPath) await openWritingSourceAt(full);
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
		const session = currentVaultSession();
		for (let index = 1; session.isActive(); index++) {
			const name = index === 1 ? base : `${base} ${index}`;
			const full = joinVaultPath(parentPath, `${name}.md`);
			if (!(await createVaultFile(full, ""))) continue;
			if (!session.isActive()) return null;
			await refreshTree(vaultPath);
			if (!session.isActive()) return null;
			openPath(full);
			return full;
		}
		return null;
	} catch (e) {
		notifyError(errorText(e));
		return null;
	} finally {
		setVaultBusy(false);
	}
}

export function createNewVault(): Promise<void> {
	return requestVaultOpen(async (ticket) => {
		const path = await pickCreateVaultDirectory();
		if (!path || ticket !== latestSwitch) return;
		const result = await createVault(path, i18n.language);
		const root = result.path || path;
		if (!(await switchVault(root, ticket))) return;
		const sep = root.includes("\\") ? "\\" : "/";
		const openRel = result.openPath || "AGENTS.md";
		const openAbs = `${root.replace(/[\\/]+$/, "")}${sep}${openRel.replace(/\//g, sep)}`;
		openPath(openAbs);
	});
}

/** Welcome-page entry: create a vault, then open the Zotero migrate dialog. */
export function migrateZoteroFromWelcome(): Promise<void> {
	return requestVaultOpen(async (ticket) => {
		const path = await pickCreateVaultDirectory(
			i18n.t("app:vault.zoteroVaultDialogTitle"),
		);
		if (!path || ticket !== latestSwitch) return;
		const isZotero = await isZoteroDataDir(path);
		if (ticket !== latestSwitch) return;
		if (isZotero) {
			notifyError(i18n.t("sidebar:zoteroMigrate.vaultIsZotero"));
			return;
		}
		const result = await createVault(path, i18n.language);
		const root = result.path || path;
		if (!(await switchVault(root, ticket))) return;
		setZoteroOpen(true);
	});
}

/**
 * Validate a restored local Vault: the path can remain in localStorage after
 * the directory is deleted. Clears all vault state when missing.
 *
 * Resolves once the check settles so callers can order work after it.
 */
export function validateRestoredVault(): Promise<void> {
	const session = currentVaultSession();
	const restoredPath = session.vaultPath;
	if (!isTauri() || !restoredPath || isRemoteVaultHandle(restoredPath)) {
		return Promise.resolve();
	}
	return ensureLocalFsScope(restoredPath)
		.then(() => import("@tauri-apps/plugin-fs"))
		.then(({ exists }) => exists(restoredPath))
		.then((pathExists) => {
			if (pathExists || !session.isActive()) return;
			saveVaultPath(null);
			setVaultPath(null);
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
