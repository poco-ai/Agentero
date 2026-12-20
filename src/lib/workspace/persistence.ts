import { resourceChanging } from "./resource-change";
import { markdownEditorFor } from "./viewer/markdown-editor-registry";
/**
 * Save open editors and reload them when the file changes on disk.
 */

import i18n from "@/i18n";
import { errorText } from "@/lib/core/error";
import { normalizePath } from "@/lib/core/path";
import { localFileToArrayBuffer } from "@/lib/paper";
import { isRecentBookmarkWrite } from "@/lib/pdf/bookmark-echo";
import {
	notifyError,
	notifyReminder,
	notifyUndo,
	notifyWarning,
} from "@/lib/platform/notify";
import { isTauri } from "@/lib/platform/tauri";
import { isResearchTablePath } from "@/lib/research-table/model";
import { noteUserSaveBaseline } from "@/lib/review/api";
import {
	commitVaultText,
	isMarkdownPath,
	isPathMissingError,
	readVaultFile,
	vaultRelativePath,
} from "@/lib/vault";
import { primeSeedCache } from "@/lib/vault/seed-cache";
import { currentVaultSession, getVaultPath } from "@/lib/vault/store";
import { applyWikiPaths } from "@/lib/wiki/api";
import {
	bumpWikiIndexRevision,
	isSelfWrittenContent,
	trackSelfWrittenPath,
} from "@/lib/wiki/store";
import { paperNotesDir } from "@/lib/workspace/paper-notes";
import {
	getSidebarDocuments,
	setSidebarDocuments,
} from "@/lib/workspace/sidebar-documents";
import { getTabs, setTabs } from "@/lib/workspace/store";
import {
	applyMarkdownConflictChoice,
	type DocTab,
	displayedPdfPath,
	normalizeTabPath,
	refreshPdfTab,
	seedTabs,
	syncTabSeedsForPath,
	tabIsPaperNotes,
} from "./tabs";
import { textEditorFor } from "./text-editor-flush";
import { isHtmlPath, isPdfPath, viewerModeSpec } from "./viewer";

/** Collect vault-relative paths with unsaved edits (rename preflight). */
export function dirtyVaultPaths(
	root: string,
	tabs: readonly DocTab[] = openDocuments(),
): string[] {
	const dirty = new Set<string>();
	for (const tab of tabs) {
		if (tab.markdownDirty || tab.markdownConflict) {
			const rel = vaultRelativePath(root, tab.path);
			if (rel) dirty.add(rel);
		}
		if (tab.notesDirty && tab.notesPath) {
			const rel = vaultRelativePath(root, tab.notesPath);
			if (rel) dirty.add(rel);
		}
	}
	return [...dirty];
}

/** Normalized paths currently being reloaded from disk; suppresses any racing
 * editor autosave so an external/Agent write is never clobbered by stale
 * in-memory text. */
const reseedGuard = new Set<string>();

/** The editors that autosave through the shared persist pipeline. */
type PersistKind = "markdown" | "text";

/** One write lane per resource, even if two viewers use different modes. */
const persistQueues = new Map<string, Promise<boolean>>();

export async function updateMarkdownOnDisk(
	path: string,
	transform: (current: string) => string,
	dirtyError: string,
): Promise<void> {
	const key = normalizeTabPath(path);
	const session = currentVaultSession();
	const attempt = (persistQueues.get(key) ?? Promise.resolve(false))
		.catch(() => false)
		.then(async () => {
			const current = await readVaultFile(path).catch((error: unknown) => {
				if (isPathMissingError(error)) return null;
				throw error;
			});
			if (!session.isActive() || resourceChanging(path))
				throw new Error(dirtyError);
			const next = transform(current ?? "");
			if (next === (current ?? "")) return false;
			if (
				openDocuments().some(
					(tab) =>
						(tab.notesDirty && normalizeTabPath(tab.notesPath ?? "") === key) ||
						((tab.markdownDirty || tab.markdownConflict || tab.textDirty) &&
							normalizeTabPath(tab.path) === key),
				)
			) {
				throw new Error(dirtyError);
			}
			if (!(await commitVaultText(path, current, next)) || !session.isActive())
				throw new Error(dirtyError);
			await applyDiskChange(path);
			return true;
		});
	persistQueues.set(key, attempt);
	try {
		await attempt;
	} finally {
		if (persistQueues.get(key) === attempt) persistQueues.delete(key);
	}
}

/** Post-write outcome per kind, run only after the write is confirmed. */
const persistOutcomes: Record<
	PersistKind,
	(path: string, content: string, writerId: string) => void
> = {
	markdown: (path, content, writerId) => {
		primeSeedCache(path, content);
		// A distinct case variant in either pane must not receive this file's
		// bytes. Otherwise retain the folded-path behavior for Vault aliases.
		const exact = normalizePath(path);
		const folded = normalizeTabPath(path);
		const hasCaseSibling = openDocuments().some((tab) =>
			[tab.path, tab.notesPath].some(
				(candidate) =>
					candidate &&
					normalizeTabPath(candidate) === folded &&
					normalizePath(candidate) !== exact,
			),
		);
		const conflicts: string[] = [];
		updateDocuments((prev) => {
			const next = syncTabSeedsForPath(
				prev,
				path,
				content,
				writerId,
				hasCaseSibling ? normalizePath : normalizeTabPath,
			);
			for (let i = 0; i < next.length; i++) {
				if (next[i].markdownConflict && !prev[i].markdownConflict) {
					conflicts.push(next[i].id);
				}
			}
			return next;
		});
		for (const id of conflicts) promptMarkdownConflict(path, id);
	},
	text: (path, content, writerId) => {
		const key = normalizeTabPath(path);
		updateDocuments((tabs) =>
			tabs.map((tab) => {
				if (
					(tab.mode !== "text" && tab.mode !== "research-table") ||
					normalizeTabPath(tab.path) !== key
				)
					return tab;
				// The writer controls its own dirty flag. An independent dirty
				// sibling must retain its old baseline for the next conflict check.
				if (tab.id === writerId) return { ...tab, textSeed: content };
				if (tab.textDirty || tab.textSeed === content) return tab;
				return { ...tab, textSeed: content, textKey: tab.textKey + 1 };
			}),
		);
		// No TeX build here: autosave flows through this outcome too, so a build
		// would re-run latexmk on every typing pause. Only an explicit ⌘S save
		// compiles (compileTexOnManualSave).
	},
};

/**
 * Where disk-change reseeds land. The main window uses the workspace tab
 * store; doc popout windows pass a single-tab sink over local React state.
 * Both run the same pure tab-list transforms (`seedTabs` / `refreshPdfTab`).
 */
export type DiskChangeSink = {
	getTabs: () => DocTab[];
	/** Apply a tab-list transform to this window's panel list. */
	updateTabs: (update: (prev: DocTab[]) => DocTab[]) => void;
};

function openDocuments() {
	return [...getTabs(), ...getSidebarDocuments()];
}

function updateDocuments(update: (tabs: DocTab[]) => DocTab[]) {
	setTabs(update);
	setSidebarDocuments(update);
}

const defaultDiskChangeSink: DiskChangeSink = {
	getTabs: openDocuments,
	updateTabs: updateDocuments,
};

function captureDraft(tab: DocTab) {
	const editor = markdownEditorFor(tab.id) ?? textEditorFor(tab.id);
	const draft = editor?.draft?.();
	return (current: DocTab | undefined) =>
		current === tab &&
		(markdownEditorFor(tab.id) ?? textEditorFor(tab.id)) === editor &&
		editor?.draft?.() === draft;
}

/**
 * Reload only the panel the user chose, reading the current disk version. The
 * banner and this reminder share one resolution path: a tab marked
 * `markdownConflict` is reloaded through `applyMarkdownConflictChoice`, so the
 * editor banner, the toast action and any future entry point agree on which
 * pane changes and what its seed becomes.
 */
function promptMarkdownConflict(path: string, tabId: string): void {
	const session = currentVaultSession();
	const original = openDocuments().find((tab) => tab.id === tabId);
	if (!original) return;
	const unchanged = captureDraft(original);
	const current = () =>
		session.isActive() &&
		openDocuments().some(
			(tab) =>
				unchanged(tab) &&
				tab.markdownConflict &&
				normalizeTabPath(
					(tabIsPaperNotes(tab) && tab.notesPath) || tab.path,
				) === normalizeTabPath(path),
		);
	const name = path.split(/[\\/]/).pop() ?? path;
	notifyReminder(i18n.t("app:diskConflict.title", { name }), {
		id: `markdown-save-conflict:${tabId}`,
		actionLabel: i18n.t("app:diskConflict.reload"),
		onAction: () => {
			void (async () => {
				try {
					if (!current()) return;
					const content = await readVaultFile(path);
					if (!current()) return;
					primeSeedCache(path, content);
					updateDocuments((prev) =>
						applyMarkdownConflictChoice(prev, tabId, "load", content),
					);
				} catch (error) {
					notifyError(errorText(error));
				}
			})();
		},
	});
}

/** One text-like editor kind for disk-change reseeding: which open tabs own
 * the path plus the tab fields holding its in-memory seed / dirty flag. */
type DiskChangeKind = {
	/** Open tabs whose editor renders this path (notes: via the paper pairing). */
	owns: (tab: DocTab, norm: string) => boolean;
	/** Tab fields holding this editor's in-memory seed / unsaved-edits flag. */
	seed: "notesSeed" | "markdownSeed" | "textSeed";
	dirty: "notesDirty" | "markdownDirty" | "textDirty";
	/** External-write reseed transform (pure: the sink applies it to its tabs). */
	refresh: (prev: DocTab[], absPath: string, content: string) => DocTab[];
};

const diskChangeKinds: DiskChangeKind[] = [
	{
		// Paper body tabs share notesPath so a closed NOTES pane still refreshes
		// its seed. They do not render the note; a clean body tab must not reload
		// while the NOTES editor is dirty (see the single decision below).
		owns: (tab, norm) =>
			Boolean(tab.notesPath && normalizeTabPath(tab.notesPath) === norm),
		seed: "notesSeed",
		dirty: "notesDirty",
		refresh: (prev, absPath, content) =>
			seedTabs(
				prev,
				absPath.replace(/[\\/]NOTES\.md$/i, ""),
				content,
				"notes",
				true,
			),
	},
	{
		owns: (tab, norm) =>
			normalizeTabPath(tab.path) === norm &&
			isMarkdownPath(tab.path) &&
			!tabIsPaperNotes(tab),
		seed: "markdownSeed",
		dirty: "markdownDirty",
		refresh: (prev, absPath, content) =>
			seedTabs(prev, absPath, content, "markdown", true),
	},
	{
		owns: (tab, norm) =>
			normalizeTabPath(tab.path) === norm &&
			(tab.mode === "text" || tab.mode === "research-table"),
		seed: "textSeed",
		dirty: "textDirty",
		refresh: (prev, absPath, content) =>
			seedTabs(prev, absPath, content, "text", true),
	},
];

/**
 * Reload an open editor when its file changed on disk (external editor /
 * Agent). Reseeds only when disk content differs from the current seed —
 * equal content, or the body this app just wrote, is our own autosave. A
 * dirty editor is left in place (one toast); a clean sibling must not reload
 * it. The mounted editor reloads the new seed in place (no remount); the path
 * is guarded briefly so a racing autosave cannot overwrite the fresh disk text.
 */
export async function applyDiskChange(
	absPath: string,
	sink: DiskChangeSink = defaultDiskChangeSink,
): Promise<void> {
	const session = currentVaultSession();
	const norm = normalizeTabPath(absPath);
	const openTabs = sink.getTabs();
	if (
		openTabs.some(
			(tab) =>
				tab.mode === "html" &&
				isHtmlPath(tab.path) &&
				normalizeTabPath(tab.path) === norm,
		)
	) {
		sink.updateTabs((prev) =>
			prev.map((tab) =>
				tab.mode === "html" &&
				isHtmlPath(tab.path) &&
				normalizeTabPath(tab.path) === norm
					? { ...tab, htmlKey: tab.htmlKey + 1 }
					: tab,
			),
		);
	}
	const kindOwners = diskChangeKinds.map((kind) => ({
		kind,
		owners: openTabs.filter((tab) => kind.owns(tab, norm)),
	}));
	// A paper and its translation can both point to the paper directory.
	// Only a file-backed pane can reload bytes directly from the event path.
	const hasPdfOwner =
		isPdfPath(absPath) &&
		openTabs.some(
			(tab) =>
				!tab.texCompiling &&
				normalizeTabPath(displayedPdfPath(tab)) === norm &&
				viewerModeSpec(tab.mode).resource === "pdf" &&
				(!tab.notesPath ||
					normalizeTabPath(paperNotesDir(tab.notesPath)) !== norm),
		);
	const hasTextOwners = kindOwners.some((entry) => entry.owners.length > 0);
	if (!hasTextOwners && !hasPdfOwner) return;
	// PDF panes reload from bytes: one read feeds every matching pane (source
	// tab + translation split); the fresh ArrayBuffer identity is the mounted
	// viewer's reload signal. Panes still on the compile shimmer are skipped
	// inside refreshPdfTab — the compile flow fills them when the run lands.
	// A bookmark write already updated the in-memory outline. Reloading the
	// buffer here remounts EmbedPDF and flashes the page.
	if (hasPdfOwner && !isRecentBookmarkWrite(absPath)) {
		const bytes = await localFileToArrayBuffer(absPath);
		if (bytes && session.isActive())
			sink.updateTabs((prev) => refreshPdfTab(prev, absPath, bytes));
	}
	if (!hasTextOwners) return;
	let content: string;
	try {
		content = await readVaultFile(absPath);
	} catch {
		return;
	}
	if (!session.isActive()) return;
	// Keep the open-path seed cache in step with what the reload just read.
	primeSeedCache(absPath, content);
	// Autosave records the body before the watcher echo. The tab seed can still
	// be the previous text: wiki indexing runs after the write, and a popout
	// copies the seed only after that returns. Reloading here wipes keystrokes
	// typed during that gap and toasts a false external edit.
	if (
		isSelfWrittenContent(absPath, content) ||
		ownWrites(session.signal).get(norm)?.content === content
	) {
		return;
	}
	// Disk diverged from the body this window last wrote. Forget that baseline
	// so a later save cannot treat the external bytes as our own.
	ownWrites(session.signal).delete(norm);
	// The pre-read snapshot misses a seed advanced while this read was in flight.
	const ownersNow = diskChangeKinds.map((kind) => ({
		kind,
		owners: sink.getTabs().filter((tab) => kind.owns(tab, norm)),
	}));
	const guard = () => {
		reseedGuard.add(norm);
		window.setTimeout(() => reseedGuard.delete(norm), 500);
	};
	const promptReload = (reload: () => void) => {
		const name = absPath.split(/[\\/]/).pop() ?? absPath;
		notifyUndo(i18n.t("app:diskConflict.title", { name }), {
			actionLabel: i18n.t("app:diskConflict.reload"),
			onAction: reload,
			duration: 12000,
		});
	};
	for (const { kind, owners } of ownersNow) {
		if (owners.length === 0) continue;
		const reload = (content: string) => {
			guard();
			sink.updateTabs((prev) => kind.refresh(prev, absPath, content));
		};
		const dirty = owners.filter((tab) => tab[kind.dirty]);
		if (dirty.length > 0) {
			// The paper PDF tab is a notes owner and is never marked dirty.
			// Reloading from it reseeds the NOTES editor and drops the unsaved
			// text. Toast only when a dirty editor's own seed differs.
			if (dirty.some((tab) => content !== tab[kind.seed])) {
				const checks = owners.map(captureDraft);
				const valid = () => {
					const now = sink.getTabs().filter((tab) => kind.owns(tab, norm));
					return (
						session.isActive() &&
						now.length === checks.length &&
						checks.every((check, i) => check(now[i]))
					);
				};
				promptReload(async () => {
					try {
						if (!valid()) return;
						const latest = await readVaultFile(absPath);
						if (!valid()) return;
						primeSeedCache(absPath, latest);
						reload(latest);
					} catch (error) {
						notifyError(errorText(error));
					}
				});
			}
			continue;
		}
		if (owners.some((tab) => content !== tab[kind.seed])) reload(content);
	}
}

/**
 * Body this window last wrote, keyed by normalized path. Unlike the watcher
 * echo TTL, this stays until an external edit replaces it: PDF-anchor
 * resolution keeps the wiki lock (and the editor's saved snapshot) busy long
 * after the write, and opening `[[` searches that same index.
 */
type OwnWrites = Map<string, { content: string; writerId: string }>;
const writesBySession = new WeakMap<AbortSignal, OwnWrites>();
function ownWrites(signal: AbortSignal): OwnWrites {
	let writes = writesBySession.get(signal);
	if (!writes) {
		writes = new Map();
		writesBySession.set(signal, writes);
	}
	return writes;
}

/**
 * True when `disk` is neither the editor's last saved snapshot nor a body
 * this window just wrote. Equal bytes are not an external edit.
 */
export function markdownDiskConflicts(
	disk: string,
	lastSaved: string,
	ownWrite: string | undefined,
): boolean {
	if (disk === lastSaved) return false;
	if (ownWrite !== undefined && disk === ownWrite) return false;
	return true;
}

/**
 * Shared autosave pipeline for the text-like editors (Markdown / plain text):
 * per-path serialization, disk-conflict guard, self-write echo registration,
 * then the kind's post-write reseed.
 *
 * The returned promise resolves when the write and seed update finish. Wiki
 * indexing stays on the per-path queue so later saves still wait for it, but
 * the editor can adopt the new snapshot before PDF fragment resolution returns.
 */
function persistTextLike(
	kind: PersistKind,
	path: string,
	content: string,
	lastSaved: string,
	writerId = "",
	onMarkdownConflict?: () => void,
	popout?: DocTab,
): Promise<boolean> {
	if (!isTauri() || !getVaultPath() || !path) return Promise.resolve(false);
	const session = currentVaultSession();
	const normalizedPath = normalizeTabPath(path);
	const previous = persistQueues.get(normalizedPath) ?? Promise.resolve(false);
	let resolveEditor: (ok: boolean) => void = () => {};
	const editorResult = new Promise<boolean>((resolve) => {
		resolveEditor = resolve;
	});
	const attempt = previous
		.catch(() => false)
		.then(async () => {
			try {
				// Skip while this path is being reloaded from disk (external/Agent
				// write): the unmount-flush must not clobber the fresh disk content.
				if (
					!session.isActive() ||
					resourceChanging(path) ||
					reseedGuard.has(normalizedPath)
				)
					return false;
				const writer =
					kind === "markdown"
						? (openDocuments().find((tab) => tab.id === writerId) ??
							(popout?.id === writerId ? popout : undefined))
						: undefined;
				if (writer?.markdownConflict) {
					promptMarkdownConflict(path, writerId);
					return false;
				}
				// Conflict guard: if the file changed on disk since we last saved,
				// do NOT silently overwrite — keep the user's in-memory edit and warn.
				// Only this writer can reuse its previous write, even when the
				// editor snapshot is still the pre-index text.
				const disk = await readVaultFile(path).catch((error: unknown) => {
					// A failed read is not evidence that it is safe to overwrite.
					if (
						!writer?.notesMissing ||
						writer.notesPath !== path ||
						!isPathMissingError(error)
					)
						throw error;
					return null;
				});
				if (
					!session.isActive() ||
					resourceChanging(path) ||
					reseedGuard.has(normalizedPath)
				)
					return false;
				let conflict = false;
				if (disk !== null && disk !== content) {
					const ownWrite = ownWrites(session.signal).get(normalizedPath);
					conflict =
						(writer?.notesMissing &&
							writer.notesPath === path &&
							ownWrite?.writerId !== writerId) ||
						(isResearchTablePath(path)
							? disk !== lastSaved
							: markdownDiskConflicts(
									disk,
									lastSaved,
									writerId && ownWrite?.writerId === writerId
										? ownWrite?.content
										: undefined,
								));
				}
				if (conflict || !(await commitVaultText(path, disk, content))) {
					if (!session.isActive()) return false;
					if (kind === "markdown" && onMarkdownConflict) {
						onMarkdownConflict();
						return false;
					}
					if (writer) {
						updateDocuments((prev) =>
							prev.map((tab) =>
								tab.id === writerId ? { ...tab, markdownConflict: true } : tab,
							),
						);
						promptMarkdownConflict(path, writerId);
						return false;
					}
					const name = path.split(/[\\/]/).pop() ?? path;
					const editor = kind === "text" ? textEditorFor(writerId) : undefined;
					if (editor?.reload && editor.path === normalizedPath) {
						notifyReminder(i18n.t("app:diskConflict.title", { name }), {
							id: `text-save-conflict:${writerId}`,
							actionLabel: i18n.t("app:diskConflict.reload"),
							async onAction() {
								const current = () =>
									session.isActive() &&
									textEditorFor(writerId) === editor &&
									editor.draft?.() === content;
								try {
									if (!current()) return;
									const disk = await readVaultFile(path);
									if (current()) editor.reload?.(disk);
								} catch (error) {
									notifyError(errorText(error));
								}
							},
						});
						return false;
					}
					const notify = isResearchTablePath(path)
						? notifyError
						: notifyWarning;
					notify(
						i18n.t("app:diskConflict.saveBlocked", { name }),
						kind === "markdown"
							? { id: `markdown-save-conflict:${normalizedPath}` }
							: undefined,
					);
					return false;
				}
				if (!session.isActive()) return false;
				noteUserSaveBaseline(getVaultPath(), path, content, lastSaved);
				ownWrites(session.signal).set(normalizedPath, { content, writerId });
				// Advance the seed and remember the body before any await. Wiki
				// indexing yields long enough for the watcher echo to land; if the
				// seed is still the previous text, that echo looks like an external
				// edit and a clean paper tab reloads the note over the keystrokes.
				trackSelfWrittenPath(path, content);
				persistOutcomes[kind](path, content, writerId);

				resolveEditor(true);
				// The watcher echo of this write must not re-trigger a full Wiki
				// rebuild on every autosave (#270). The saved file itself is
				// folded into the index here so a later rename sees the new links.
				if (isMarkdownPath(path)) {
					const vault = getVaultPath();
					if (vault) {
						try {
							await applyWikiPaths(vault, [path]);
							if (session.isActive()) bumpWikiIndexRevision();
						} catch {
							// The watcher recorded the path; rename re-reads it.
						}
					}
				}
				return true;
			} catch (e) {
				notifyError(errorText(e));
				return false;
			} finally {
				resolveEditor(false);
			}
		});
	persistQueues.set(normalizedPath, attempt);
	// Drop the queue entry once this attempt settles and is still the tail.
	const settle = () => {
		if (persistQueues.get(normalizedPath) === attempt)
			persistQueues.delete(normalizedPath);
	};
	void attempt.then(settle, settle);
	return editorResult;
}

/**
 * Persist a specific file's Markdown to disk. The MarkdownEditor calls this
 * with its own fixed path (debounced autosave, ⌘S, and unmount flush), so
 * writes always target the correct file even when switching files quickly.
 */
export function persistFile(
	path: string,
	md: string,
	lastSaved: string,
	tabId: string,
	onConflict?: () => void,
	popout?: DocTab,
): Promise<boolean> {
	return persistTextLike(
		"markdown",
		path,
		md,
		lastSaved,
		tabId,
		onConflict,
		popout,
	);
}

/**
 * Persist a plain-text editor file to disk. The CodeMirror TextEditor calls
 * this with its own fixed path (debounced autosave and unmount flush).
 */
export function persistTextFile(
	path: string,
	content: string,
	lastSaved: string,
	writerId?: string,
): Promise<boolean> {
	return persistTextLike("text", path, content, lastSaved, writerId);
}
