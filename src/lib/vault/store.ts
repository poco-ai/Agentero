/**
 * Vault / file-tree state (zustand vanilla).
 * Plain modules mutate via exported functions; React subscribes through
 * `useVaultStore` with selectors. Tree-derived lists are computed once per
 * `setTree` so consumers never chain useMemo over the whole tree.
 */

import { createStore } from "zustand/vanilla";
import { errorText } from "@/lib/core/error";
import { toVaultRelative } from "@/lib/core/path";
import { createDisposableScope } from "@/lib/lifecycle/scope";
import { notifyError } from "@/lib/platform/notify";
import { perfActive, perfWait } from "@/lib/platform/perf";
import { isTauri } from "@/lib/platform/tauri";
import {
	collectDirectoryRelPaths,
	collectFileRelPaths,
	collectMarkdownRelPaths,
	collectPdfRelPaths,
	collectTreeRefreshTargets,
	collectWikiTargetRelPaths,
	directoryIsLoaded,
	type FileNode,
	getRecentVaults,
	getSavedVaultPath,
	isPathMissingError,
	listVaultDirChildren,
	loadVaultTree,
	pendingDirsAmongExpanded,
	removeTreeNode,
	replaceTreeNodeChildren,
	upsertTreeChild,
} from "@/lib/vault";
import { collectPaperFoldersFromTree } from "@/lib/vault/paper-folders";
import { watchRefreshDelayMs } from "@/lib/vault/shell-activity";

export type TreeCreateKind =
	| "note"
	| "file"
	| "folder"
	| "project"
	| "table"
	| "experiment";

export type TreeCreateDraft = {
	kind: TreeCreateKind;
	/** Absolute path of the parent directory (vault root or folder). */
	parentPath: string;
	/**
	 * Where the entry is actually written when it differs from the row that
	 * hosts the inline input (paper folders create under `attachments/`).
	 */
	writeParentPath?: string;
};

export type TreeRenameDraft = {
	/** Absolute path of the file/folder/paper being renamed. */
	path: string;
	/** Current disk name (basename). */
	currentName: string;
};

type VaultTreeDerived = {
	vaultMdFiles: string[];
	vaultFilePaths: string[];
	vaultWikiTargetFiles: string[];
	/** Directory paths for Agent context chip folder icons. */
	vaultDirPaths: string[];
	/** Paper folders at any depth under papers/ (marker-based, absolute). */
	paperFolders: string[];
	/** Vault-relative paper paths for Agent chip paper icons. */
	vaultPaperPaths: string[];
	/** Vault-relative PDF paths for paper `@` search aliases. */
	vaultPdfPaths: string[];
};

type VaultStore = VaultTreeDerived & {
	vaultPath: string | null;
	tree: FileNode[];
	treeLoading: boolean;
	busy: boolean;
	/** File-tree selection / create-parent context. */
	treeSelectedPath: string | null;
	/** Inline new file/folder draft in the tree (IDE-style). */
	createDraft: TreeCreateDraft | null;
	/** Inline rename draft in the tree (replaces the rename dialog). */
	renameDraft: TreeRenameDraft | null;
	recentVaults: string[];
	/** Absolute paths staged by Cut (⌘X) until pasted or cancelled. */
	cutPaths: string[];
};

function deriveFromTree(
	tree: FileNode[],
	vaultPath: string | null,
): VaultTreeDerived {
	const paperFolders = collectPaperFoldersFromTree(tree);
	return {
		vaultMdFiles: collectMarkdownRelPaths(tree, vaultPath),
		vaultFilePaths: collectFileRelPaths(tree, vaultPath),
		vaultWikiTargetFiles: collectWikiTargetRelPaths(tree, vaultPath),
		vaultDirPaths: collectDirectoryRelPaths(tree, vaultPath),
		paperFolders,
		vaultPaperPaths: paperFolders
			.map((p) => toVaultRelative(vaultPath, p))
			.filter((p) => p.length > 0),
		vaultPdfPaths: collectPdfRelPaths(tree, vaultPath),
	};
}

/**
 * Content equality for tree-derived lists: watcher refreshes usually rebuild
 * identical lists, and always-new references would re-render every
 * derived-list subscriber (wiki nav, agent chips) for nothing.
 */
function sameStringArrays(a: string[], b: string[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

/**
 * `deriveFromTree` with reference stability: lists with identical content
 * keep their previous reference so array-identity subscribers bail out.
 */
function deriveGuarded(
	tree: FileNode[],
	vaultPath: string | null,
	prev: VaultStore,
): VaultTreeDerived {
	const next = deriveFromTree(tree, vaultPath);
	const keep = (key: keyof VaultTreeDerived): string[] =>
		sameStringArrays(next[key], prev[key]) ? prev[key] : next[key];
	return {
		vaultMdFiles: keep("vaultMdFiles"),
		vaultFilePaths: keep("vaultFilePaths"),
		vaultWikiTargetFiles: keep("vaultWikiTargetFiles"),
		vaultDirPaths: keep("vaultDirPaths"),
		paperFolders: keep("paperFolders"),
		vaultPaperPaths: keep("vaultPaperPaths"),
		vaultPdfPaths: keep("vaultPdfPaths"),
	};
}

export const vaultStore = createStore<VaultStore>(() => ({
	vaultPath: null,
	tree: [],
	treeLoading: false,
	busy: false,
	treeSelectedPath: null,
	createDraft: null,
	renameDraft: null,
	recentVaults: [],
	cutPaths: [],
	...deriveFromTree([], null),
}));

let initialized = false;

/** Seed persisted vault path / recents; call once after settings are loaded. */
export function initVaultStore(): void {
	if (initialized) return;
	initialized = true;
	const vaultPath = isTauri()
		? getSavedVaultPath({ allowRestore: !perfActive() })
		: null;
	vaultStore.setState({
		vaultPath,
		treeLoading: Boolean(vaultPath),
		recentVaults: getRecentVaults(),
		...deriveFromTree([], vaultPath),
	});
	if (typeof window !== "undefined") {
		window.addEventListener("storage", (e) => {
			if (e.key === "agentero-recent-vaults" || e.key === null) {
				refreshRecentVaults();
			}
		});
	}
}

export function getVaultPath(): string | null {
	return vaultStore.getState().vaultPath;
}

// Each WebView owns its session and local readers. A path alone cannot
// distinguish A → B → A. The Host owns shared jobs and the set of holders:
// main acquires in vault:opened, popouts adopt on open, settings holds none.
let sessionScope = createDisposableScope();

export function currentVaultSession() {
	const vaultPath = getVaultPath();
	const scope = sessionScope;
	return {
		vaultPath,
		generation: treeLoadGeneration,
		signal: scope.signal,
		onDispose: scope.onDispose,
		isActive: () => scope.isActive() && vaultPath === getVaultPath(),
	};
}

/** Publish the new identity and its empty tree in one store notification. */
export function setVaultPath(path: string | null): void {
	if (path === getVaultPath()) return;
	sessionScope.dispose();
	sessionScope = createDisposableScope();
	bumpTreeGeneration();
	vaultStore.setState({
		vaultPath: path,
		tree: [],
		treeLoading: !!path,
		...(path ? {} : { busy: false }),
		cutPaths: [],
		...deriveFromTree([], path),
	});
}

export function setTree(tree: FileNode[]): void {
	const prev = vaultStore.getState();
	vaultStore.setState({ tree, ...deriveGuarded(tree, prev.vaultPath, prev) });
}

export function setTreeLoading(loading: boolean): void {
	vaultStore.setState({ treeLoading: loading });
}

export function setVaultBusy(busy: boolean): void {
	vaultStore.setState({ busy });
}

export function setTreeSelectedPath(
	path: string | null | ((previous: string | null) => string | null),
): void {
	if (typeof path === "function") {
		vaultStore.setState((s) => ({
			treeSelectedPath: path(s.treeSelectedPath),
		}));
		return;
	}
	vaultStore.setState({ treeSelectedPath: path });
}

export function setCreateDraft(draft: TreeCreateDraft | null): void {
	vaultStore.setState({ createDraft: draft });
}

export function setRenameDraft(draft: TreeRenameDraft | null): void {
	vaultStore.setState({ renameDraft: draft });
}

export function setCutPaths(paths: string[]): void {
	vaultStore.setState({ cutPaths: paths });
}

export function clearCutPaths(): void {
	vaultStore.setState({ cutPaths: [] });
}

export function refreshRecentVaults(): void {
	vaultStore.setState({ recentVaults: getRecentVaults() });
}

/** Invalidates in-flight tree loads when the active Vault changes. */
let treeLoadGeneration = 0;
let latestFullRead = 0;
let latestVisibleRead = 0;
let treeRefreshTimer: ReturnType<typeof setTimeout> | null = null;
/** Changed paths accumulated for the next debounced (targeted) tree refresh. */
const treeRefreshPaths = new Set<string>();

function bumpTreeGeneration(): void {
	treeLoadGeneration += 1;
	if (treeRefreshTimer) {
		clearTimeout(treeRefreshTimer);
		treeRefreshTimer = null;
	}
	treeRefreshPaths.clear();
}

/** Current `treeLoadGeneration`. Not a separate counter. */
export function vaultLoadGeneration(): number {
	return treeLoadGeneration;
}

export async function refreshTree(
	path: string,
	{ quiet = false }: { quiet?: boolean } = {},
): Promise<void> {
	if (getVaultPath() !== path) return;
	const generation = treeLoadGeneration;
	const read = ++latestFullRead;
	const initial = vaultStore.getState().tree;
	const current = () =>
		read === latestFullRead &&
		getVaultPath() === path &&
		generation === treeLoadGeneration;
	if (!quiet) {
		latestVisibleRead = read;
		vaultStore.setState({ treeLoading: true, busy: true });
	}
	try {
		const nodes = await loadVaultTree(path);
		if (current()) {
			// A directory patch landed during the read. Keep it and obtain a
			// fresh full snapshot rather than overwriting it with older data.
			if (vaultStore.getState().tree === initial) setTree(nodes);
			else scheduleTreeRefresh();
		}
	} catch (e) {
		if (current()) {
			if (quiet) {
				// best-effort background refresh
			} else {
				const message = errorText(e);
				notifyError(message);
				// Keep the previous tree: a transient remote miss must not blank the sidebar.
			}
		}
	} finally {
		// Do not require path equality: validateRestoredVault may clear
		// vaultPath mid-load (invalid restored path), and a path-based guard
		// would strand busy:true, freezing the whole welcome page.
		if (
			!quiet &&
			latestVisibleRead === read &&
			treeLoadGeneration === generation
		) {
			vaultStore.setState({ treeLoading: false, busy: false });
		}
	}
}

/**
 * Lazy tree expand: list one level under a non-eager folder (`src/`, …).
 * Eager roots (`papers/` …) are fully loaded in `loadVaultTree`.
 */
export async function loadDirChildren(dirPath: string): Promise<void> {
	const vault = getVaultPath();
	if (!vault) return;
	const session = currentVaultSession();
	const initial = vaultStore.getState().tree;
	const stale = () =>
		!session.isActive() || vaultStore.getState().tree !== initial;
	try {
		const children = await listVaultDirChildren(vault, dirPath);
		if (!stale()) {
			setTree(replaceTreeNodeChildren(initial, dirPath, children));
			return;
		}
	} catch (e) {
		if (!stale()) {
			if (isPathMissingError(e)) setTree(removeTreeNode(initial, dirPath));
			else notifyError(errorText(e));
			return;
		}
	}
	// A newer tree can remove the folder or already contain its children.
	if (
		session.isActive() &&
		pendingDirsAmongExpanded(vaultStore.getState().tree, new Set([dirPath]))
			.length
	) {
		await loadDirChildren(dirPath);
	}
}

/**
 * Debounced, quiet file-tree reload (no busy flicker) for external
 * create/delete/rename. Re-lists only the affected directories when the
 * changed paths map onto loaded tree nodes; falls back to a full rebuild
 * otherwise (change at the vault root, too many targets, remote vault).
 */
function parentPath(path: string): string {
	return path.replace(/[/\\][^/\\]+$/, "");
}

/**
 * List only these directories and splice each into its loaded parent.
 * A missing parent is left for {@link scheduleTreeRefresh}; a path that is
 * not a directory is skipped. This does not re-list `papers/`.
 */
export async function refreshKnownDirectories(
	absPaths: string[],
): Promise<void> {
	const vault = getVaultPath();
	if (!vault || !isTauri() || absPaths.length === 0) return;
	const generation = treeLoadGeneration;
	const initial = vaultStore.getState().tree;
	let tree = initial;

	const fallback: string[] = [];
	for (const abs of absPaths) {
		const parent = parentPath(abs);
		if (!parent || parent === abs || !directoryIsLoaded(tree, parent)) {
			fallback.push(abs);
			continue;
		}
		try {
			const children = await listVaultDirChildren(vault, abs);
			const name = abs.split(/[/\\]/).pop() || abs;
			const node: FileNode = {
				id: abs,
				name,
				path: abs,
				kind: "directory",
				children,
				childrenPending: false,
			};

			tree = upsertTreeChild(tree, parent, node);
		} catch {
			// A file create/delete, or a directory that is already gone. The
			// targeted tree refresh lists the loaded parent and applies it.
			fallback.push(abs);
		}
		if (generation !== treeLoadGeneration || getVaultPath() !== vault) return;
	}
	// A delayed upsert must not resurrect a directory removed by a newer read.
	if (vaultStore.getState().tree !== initial)
		return scheduleTreeRefresh(absPaths);
	if (tree !== initial) setTree(tree);
	if (fallback.length > 0) scheduleTreeRefresh(fallback);
}

export function removeTreePaths(absPaths: string[]): void {
	if (absPaths.length === 0) return;
	let tree = vaultStore.getState().tree;
	for (const path of absPaths) tree = removeTreeNode(tree, path);
	setTree(tree);
}

export function scheduleTreeRefresh(changedAbsPaths?: string[]): void {
	// Callers without path info (rescan, manual) force a full rebuild.
	if (!changedAbsPaths?.length) treeRefreshPaths.add("");
	else for (const p of changedAbsPaths) treeRefreshPaths.add(p);
	if (treeRefreshTimer) clearTimeout(treeRefreshTimer);
	const scheduledAt = performance.now();
	const delay = watchRefreshDelayMs("tree");
	treeRefreshTimer = setTimeout(() => {
		treeRefreshTimer = null;
		perfWait("watch_wait.tree", performance.now() - scheduledAt);
		const vault = getVaultPath();
		const changed = [...treeRefreshPaths];
		treeRefreshPaths.clear();
		if (!vault) return;
		const generation = treeLoadGeneration;
		const fresh = () =>
			getVaultPath() === vault && treeLoadGeneration === generation;

		const targets = changed.includes("")
			? null
			: collectTreeRefreshTargets(vaultStore.getState().tree, vault, changed);
		if (targets && targets.length === 0) return;

		const refresh = async () => {
			if (targets) {
				const initial = vaultStore.getState().tree;
				const patches = await Promise.all(
					targets.map(async (dir) => ({
						dir,
						children: await listVaultDirChildren(vault, dir),
					})),
				);
				if (!fresh()) return;
				if (initial !== vaultStore.getState().tree)
					return scheduleTreeRefresh(changed);
				setTree(
					patches.reduce(
						(acc, p) => replaceTreeNodeChildren(acc, p.dir, p.children),
						vaultStore.getState().tree,
					),
				);
				return;
			}
			if (fresh()) await refreshTree(vault, { quiet: true });
		};
		void refresh().catch(() => {
			// A target may have vanished mid-refresh: fall back to a full reload.
			if (targets && fresh()) void refreshTree(vault, { quiet: true });
		});
	}, delay);
}
