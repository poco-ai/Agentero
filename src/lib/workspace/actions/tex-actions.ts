/**
 * TeX compile/PDF split actions and generic pane splitting (⌘\, ⇧⌘D).
 */

import { commands } from "@/generated/bindings";
import i18n from "@/i18n";
import { errorText } from "@/lib/core/error";
import { normalizePath } from "@/lib/core/path";
import { localFileToArrayBuffer } from "@/lib/paper";
import { isLibraryVirtualPath } from "@/lib/paper/api";
import { callCommandResult } from "@/lib/platform/ipc";
import { notifyError } from "@/lib/platform/notify";
import { isTauri } from "@/lib/platform/tauri";
import { setLayoutMode, uiStore } from "@/lib/shell/ui-store";
import {
	cancelScheduledTexAutoBuild,
	onTexFileSaved,
	registerTexAutoBuildRunner,
} from "@/lib/tex/auto-build";
import { queueTexBuild } from "@/lib/tex/build-queue";
import {
	compileTexFile,
	ensureTexEngines,
	notifyMissingLatexEngine,
	resolveTexPdfPath,
	resolveTexRoot,
	texCompileStore,
} from "@/lib/tex/compile-store";
import { getTexProjectSettings } from "@/lib/tex/config";
import { isTexLiveRootActive } from "@/lib/tex-live/session";
import { ensureLocalFsScope } from "@/lib/vault";
import { getVaultPath, vaultStore } from "@/lib/vault/store";
import {
	cacheActiveTabBeforeDock,
	dockHandle,
} from "@/lib/workspace/dock-registry";
import {
	cloneTabForSplit,
	closeTab,
	createPaperNotesPane,
	openTab,
	openWritingFile,
} from "@/lib/workspace/navigation";
import {
	getActiveTabId,
	getTabs,
	setTabs,
	updateTab,
} from "@/lib/workspace/store";
import {
	basenameOf,
	createPlaceholderTab,
	type DocTab,
	findCanonicalTab,
	findNotesPaneForPaper,
	findPaperBodyForNotes,
	insertPlaceholderTab,
	isCanonicalView,
	type SplitDirection,
	tabIsPaperNoteDocument,
	tabNotesEligible,
} from "@/lib/workspace/tabs";
import { syncTexAfterBuild } from "@/lib/workspace/tex/synctex";
import { flushAllTextEditors } from "@/lib/workspace/text-editor-flush";
import { isPdfPath, isTexPath } from "@/lib/workspace/viewer";
import {
	isWritingPath,
	resolveWritingTarget,
} from "@/lib/writing/project-target";

function canonicalTabId(path: string): string | null {
	return findCanonicalTab(getTabs(), path)?.id ?? null;
}

function texPdfPaneId(pdfPath: string): string | null {
	const key = normalizePath(pdfPath);
	const matches = getTabs().filter(
		(tab) =>
			tab.mode === "pdf" &&
			tab.pane !== "translation" &&
			normalizePath(tab.path) === key,
	);
	return (
		matches.find((tab) => tab.id === getActiveTabId())?.id ??
		matches.find((tab) => isCanonicalView(tab))?.id ??
		matches[0]?.id ??
		null
	);
}

function editorPanelId(path: string): string | null {
	const key = normalizePath(path);
	const matches = getTabs().filter(
		(tab) => tab.pane !== "translation" && normalizePath(tab.path) === key,
	);
	return (
		matches.find((tab) => isCanonicalView(tab))?.id ?? matches[0]?.id ?? null
	);
}

function updateTexPdfPanes(pdfPath: string, patch: Partial<DocTab>): void {
	for (const tab of getTabs()) {
		if (
			(tab.mode === "pdf" || tab.mode === "translation") &&
			normalizePath(tab.path) === normalizePath(pdfPath)
		)
			updateTab(tab.id, patch);
	}
}

/**
 * Open (or refresh) the compiled PDF of a .tex file as a right split of its
 * editor pane — the TeX analogue of the paper→NOTES right split. The PDF is
 * the project ROOT's output (magic comment → self indicator → vault
 * \input/\include reverse scan → the file itself), so triggering this from a
 * child file still builds and shows the root's PDF. When the PDF is missing
 * on disk (or `forceCompile` is requested), the pane opens
 * immediately with a shimmer placeholder while the compile runs, then fills
 * in. Existing PDF tabs are refreshed in place (new bytes identity reloads
 * EmbedPDF) and activated.
 */
export async function openTexPdf(
	texPath: string,
	opts?: {
		referencePanelId?: string | null;
		forceCompile?: boolean;
		buildMode?: "normal" | "force" | "clean";
		/** Compile and View PDF leave live preview. Pass false to keep it (⌘\\). */
		exitLive?: boolean;
	},
): Promise<void> {
	if (!isTexPath(texPath)) return;
	try {
		// Writing projects own their preview inside the panel (TexProjectView):
		// never add a dock PDF panel for them, so opening TeX does not change
		// how surrounding panels are split or moved.
		const vault = getVaultPath();
		if (vault && isWritingPath(vault, texPath)) {
			const project = await resolveWritingTarget(vault, texPath).catch(
				() => null,
			);
			if (project) {
				openWritingFile(texPath, project.root);
				return;
			}
		}
		const root = await resolveTexRoot(texPath);
		await queueTexBuild(
			root,
			() => openTexPdfNow(texPath, opts),
			opts?.buildMode ? 3 : 2,
		);
	} catch (error) {
		notifyError(errorText(error));
	}
}

async function openTexPdfNow(
	texPath: string,
	opts?: {
		referencePanelId?: string | null;
		forceCompile?: boolean;
		buildMode?: "normal" | "force" | "clean";
		exitLive?: boolean;
	},
): Promise<void> {
	const keepLive = opts?.exitLive === false;
	// One in-flight compile at a time (mirrors compileTexFile's guard).
	if (texCompileStore.getState().compilingPath) return;

	// Locate the reference editor panel (including a split copy); open the
	// editor first when it is not on screen so the PDF lands beside it.
	let referencePanelId = opts?.referencePanelId ?? editorPanelId(texPath);
	if (!referencePanelId) {
		// openTab creates the dockview panel synchronously, so the id below
		// resolves immediately.
		openTab(texPath, { preferMode: "text" });
		referencePanelId = canonicalTabId(texPath);
	}

	// Flush every mounted editor's debounced autosave first (a root compile
	// must read the latest bytes of all its sections — the saveAll
	// equivalent), then resolve the root from that fresh disk state so a
	// just-typed magic comment or \input already counts. Both before the
	// fast path: the pane id must follow the root either way.
	await flushAllTextEditors();
	const rootPath = await resolveTexRoot(texPath);
	cancelScheduledTexAutoBuild(rootPath);
	const pdfPath = await resolveTexPdfPath(rootPath);
	if (!keepLive) {
		for (const tab of getTabs())
			if (
				tab.texLive &&
				normalizePath(tab.texRoot ?? "") === normalizePath(rootPath)
			)
				updateTab(tab.id, { texLive: false });
	}
	const pdfId = texPdfPaneId(pdfPath);
	await ensureLocalFsScope(vaultStore.getState().vaultPath);

	if (!opts?.forceCompile) {
		// Fast path: the PDF is already on disk → open/refresh, no shimmer.
		const bytes = await localFileToArrayBuffer(pdfPath);
		if (bytes) {
			if (pdfId && getTabs().some((t) => t.id === pdfId)) {
				updateTexPdfPanes(pdfPath, {
					pdfBytes: bytes,
					loaded: true,
					texCompiling: false,
					texRoot: rootPath,
					...(keepLive ? {} : { texLive: false }),
					title: basenameOf(pdfPath),
				});
				cacheActiveTabBeforeDock(pdfId);
				dockHandle()?.activatePanel(pdfId);
			} else {
				openTab(pdfPath, {
					preferMode: "pdf",
					placement: { direction: "right", referencePanelId },
				});
				updateTexPdfPanes(pdfPath, { texRoot: rootPath });
			}
			return;
		}
	}

	// Show the PDF pane immediately as a shimmer placeholder, then fill it
	// once the compile lands.
	const paneAlreadyOpen = Boolean(
		pdfId && getTabs().some((t) => t.id === pdfId),
	);
	let createdId: string | null = null;
	if (paneAlreadyOpen && pdfId) {
		updateTexPdfPanes(pdfPath, {
			texCompiling: true,
			texLive: false,
			texRoot: rootPath,
		});
		cacheActiveTabBeforeDock(pdfId);
		dockHandle()?.activatePanel(pdfId);
	} else {
		// Hand-rolled openTab prefix (placeholder + dock placement) without
		// the async resource load — the PDF does not exist yet, so
		// loadTabResources would only surface a cannotPreview error.
		const beforeTabs = getTabs();
		const { tabs: nextTabs, id: insertedId } = insertPlaceholderTab(
			beforeTabs,
			pdfPath,
			"pdf",
		);
		createdId = insertedId;
		const placeholder =
			nextTabs.find((t) => t.id === insertedId) ??
			createPlaceholderTab(pdfPath, "pdf", insertedId);
		setTabs(nextTabs);
		cacheActiveTabBeforeDock(insertedId);
		dockHandle()?.openPanel(placeholder, {
			direction: "right",
			referencePanelId,
		});
		updateTab(insertedId, { texCompiling: true, texRoot: rootPath });
	}

	const compiled = await compileTexFile(rootPath, {
		triggerPath: texPath,
		...(opts?.buildMode ? { mode: opts.buildMode } : {}),
	});
	const bytes = compiled ? await localFileToArrayBuffer(compiled) : null;
	if (!compiled || !bytes) {
		// Failure already notified. Drop a pane we just created (it would sit
		// on a shimmer forever); just un-flag a pre-existing one so it shows
		// its previous content again.
		if (paneAlreadyOpen) updateTexPdfPanes(pdfPath, { texCompiling: false });
		else if (createdId) closeTab(createdId, { remember: false });
		if (compiled) {
			// The compile itself succeeded but its output could not be read
			// back (fs scope / file vanished). Say so — a silent revert behind
			// the success toast reads as "the PDF did not update".
			notifyError(
				i18n.t("app:errors.pdfReadFailed", { name: basenameOf(pdfPath) }),
			);
		}
		return;
	}
	updateTexPdfPanes(pdfPath, {
		pdfBytes: bytes,
		loaded: true,
		texCompiling: false,
		texRoot: rootPath,
		...(keepLive ? {} : { texLive: false }),
		title: basenameOf(pdfPath),
	});
	void syncTexAfterBuild(
		rootPath,
		compiled,
		getTexProjectSettings(rootPath).syncAfterBuild,
	);
}

/**
 * Leave live preview and show the PDF already on disk. Does not run latexmk.
 * With no PDF yet, the pane stays on the empty preview state.
 */
export async function closeTexLive(texPath: string): Promise<void> {
	if (!isTexPath(texPath)) return;
	const rootPath = await resolveTexRoot(texPath);
	for (const tab of getTabs()) {
		if (
			!tab.texLive ||
			normalizePath(tab.texRoot ?? "") !== normalizePath(rootPath)
		)
			continue;
		const bytes =
			tab.pdfBytes ??
			(tab.kind === "file" && isPdfPath(tab.path)
				? await localFileToArrayBuffer(tab.path)
				: null);
		updateTab(tab.id, {
			texLive: false,
			texCompiling: false,
			...(bytes ? { pdfBytes: bytes, loaded: true } : {}),
		});
	}
}

/**
 * Open the real-time rtex preview for a .tex project. The pane reuses the
 * compiled PDF tab identity (root output path) and flips `texLive`, so the
 * editor + live preview split behaves exactly like the existing PDF split.
 * The session itself starts inside the viewer, which also feeds the editor
 * buffers into it (`set_document`).
 */
export async function openTexLive(texPath: string): Promise<void> {
	if (!isTexPath(texPath) || !isTauri()) return;
	const status = await callCommandResult(() => commands.rtexStatus());
	if (status.status === "error" || !status.data.available) {
		notifyError(
			(status.status === "error" ? status.error.message : status.data.error) ??
				i18n.t("sidebar:fileTree.livePreviewUnavailable"),
		);
		return;
	}

	// The live session reads disk once, then the viewer syncs every mounted
	// editor buffer over it; flushing first keeps the very first layout close
	// to what the user sees.
	await flushAllTextEditors();
	const rootPath = await resolveTexRoot(texPath);
	const vaultPath = vaultStore.getState().vaultPath;
	if (!vaultPath) return;

	const pdfPath = await resolveTexPdfPath(rootPath);
	let referencePanelId = editorPanelId(texPath);
	if (!referencePanelId) {
		openTab(texPath, { preferMode: "text" });
		referencePanelId = editorPanelId(texPath);
	}

	const existing = findCanonicalTab(
		getTabs().filter((tab) => tab.mode === "pdf"),
		pdfPath,
	);
	if (existing) {
		updateTab(existing.id, {
			texLive: true,
			texRoot: rootPath,
			loaded: true,
			texCompiling: false,
		});
		cacheActiveTabBeforeDock(existing.id);
		dockHandle()?.activatePanel(existing.id);
		return;
	}

	// Hand-rolled placeholder: the live pane does not need a PDF read, and a
	// missing first PDF must not surface as "cannot preview".
	const { tabs: nextTabs, id } = insertPlaceholderTab(
		getTabs(),
		pdfPath,
		"pdf",
	);
	const placeholder =
		nextTabs.find((t) => t.id === id) ??
		createPlaceholderTab(pdfPath, "pdf", id);
	setTabs(nextTabs);
	cacheActiveTabBeforeDock(id);
	dockHandle()?.openPanel(placeholder, {
		direction: "right",
		referencePanelId,
	});
	updateTab(id, {
		texLive: true,
		texRoot: rootPath,
		loaded: true,
		texCompiling: false,
		title: basenameOf(pdfPath),
	});
}

/**
 * Quiet TeX compile + in-place refresh of the open PDF pane. Called after
 * a manual ⌘S save lands (`compileTexOnManualSave`). The build target is the
 * project ROOT (saving a child recompiles the root and refreshes the root's
 * PDF pane), resolved after flushing every mounted editor — ⌘S only guaranteed
 * the triggered file on disk. The pane's shimmer (`texCompiling`) stays up
 * while latexmk runs so partial watcher writes never flash through; triggers
 * landing mid-compile queue a single trailing run with the latest path
 * (re-resolving the root against the then-current disk state).
 */
export async function compileTexOnSave(texPath: string): Promise<void> {
	try {
		const root = await resolveTexRoot(texPath);
		await queueTexBuild(root, () => compileTexAndRefreshNow(texPath));
	} catch (error) {
		notifyError(errorText(error));
	}
}

/** Explicit build refreshes existing previews without changing the active file or pane. */
export async function compileTexProject(
	texPath: string,
	mode: "normal" | "force" | "clean" = "normal",
): Promise<void> {
	if (!isTexPath(texPath)) return;
	try {
		const root = await resolveTexRoot(texPath);
		await queueTexBuild(
			root,
			() => compileTexAndRefreshNow(texPath, { explicit: true, mode }),
			3,
		);
	} catch (error) {
		notifyError(errorText(error));
	}
}

async function compileTexAndRefreshNow(
	texPath: string,
	options?: { explicit: boolean; mode: "normal" | "force" | "clean" },
): Promise<void> {
	// Right after a window reload the detection scan may still be in flight:
	// wait for it instead of silently dropping this trigger.
	await ensureTexEngines();
	const { engines, selectedEngine, compilingPath } = texCompileStore.getState();
	if (compilingPath) return;
	await flushAllTextEditors();
	const rootPath = await resolveTexRoot(texPath);
	// Recipes belong to the resolved project, including saves from child files.
	if (
		!selectedEngine &&
		engines.length === 0 &&
		!getTexProjectSettings(rootPath).recipe
	) {
		if (options?.explicit) notifyMissingLatexEngine();
		return;
	}
	cancelScheduledTexAutoBuild(rootPath);
	const pdfPath = await resolveTexPdfPath(rootPath);
	const pdfId = texPdfPaneId(pdfPath);
	// Save-triggered builds leave live preview alone. An explicit build exits
	// live mode and refreshes the compiled bytes in place, without activation.
	if (
		!options?.explicit &&
		(isTexLiveRootActive(rootPath) ||
			getTabs().find((t) => t.id === pdfId)?.texLive)
	)
		return;
	if (options?.explicit) {
		for (const tab of getTabs()) {
			if (
				tab.texLive &&
				normalizePath(tab.texRoot ?? "") === normalizePath(rootPath)
			)
				updateTab(tab.id, { texLive: false });
		}
	}
	const paneOpen = getTabs().some((t) => t.id === pdfId);
	if (paneOpen)
		updateTexPdfPanes(pdfPath, {
			texCompiling: true,
			texLive: false,
			texRoot: rootPath,
		});
	try {
		const compiled = await compileTexFile(rootPath, {
			...(!options?.explicit ? { quietSuccess: true } : {}),
			triggerPath: texPath,
			...(options ? { mode: options.mode } : {}),
		});
		const bytes = compiled ? await localFileToArrayBuffer(compiled) : null;
		if (!compiled || !bytes) {
			// Drop the shimmer on the previous content; compileTexFile has reported
			// the failure (a toast, or the focused project's problems button).
			if (paneOpen) updateTexPdfPanes(pdfPath, { texCompiling: false });
			if (compiled) {
				notifyError(
					i18n.t("app:errors.pdfReadFailed", { name: basenameOf(pdfPath) }),
				);
			}
			return;
		}
		updateTexPdfPanes(pdfPath, {
			pdfBytes: bytes,
			loaded: true,
			texCompiling: false,
			texLive: false,
			texRoot: rootPath,
			title: basenameOf(pdfPath),
		});
		void syncTexAfterBuild(
			rootPath,
			compiled,
			getTexProjectSettings(rootPath).syncAfterBuild,
		);
	} finally {
		if (paneOpen) updateTexPdfPanes(pdfPath, { texCompiling: false });
	}
}

/**
 * ⌘S manual-save trigger for text tabs: compile the .tex once its save landed
 * (the editor flushes before calling this). Unlike the quiet path this
 * surfaces a missing engine — the user explicitly asked to build. Saves of a
 * project input without a TeX editor of its own (.bib/.sty/.cls) build the
 * roots that track it instead.
 */
export async function compileTexOnManualSave(path: string): Promise<void> {
	if (!isTexPath(path)) {
		onTexFileSaved(path);
		return;
	}
	await ensureTexEngines();
	const { engines, selectedEngine } = texCompileStore.getState();
	const root = await resolveTexRoot(path);
	if (
		!selectedEngine &&
		engines.length === 0 &&
		!getTexProjectSettings(root).recipe
	) {
		notifyMissingLatexEngine();
		return;
	}
	await compileTexOnSave(path);
}

registerTexAutoBuildRunner(compileTexOnSave);

/**
 * Obsidian-style Split pane (⌘\).
 *
 * Paper bodies route to their NOTES companion instead of duplicating the
 * body: open NOTES to the right when it is closed, or retract (close) the
 * open NOTES pane so ⌘\ toggles the split. On a NOTES pane the shortcut
 * returns to the paper body, so the same editable notes buffer never ends up
 * in two panes. Other documents still get a real duplicate split.
 */
export function splitActivePane(placement?: {
	source: string;
	beside: string;
	direction: SplitDirection;
}): void {
	const id = placement?.source ?? getActiveTabId();
	if (!id) return;
	const tabs = getTabs();
	const active = tabs.find((t) => t.id === id);
	if (!active) return;
	// An Agent conversation is one mounted surface per scope; a split would
	// mount the same session store twice.
	if (active.kind === "agent") return;
	// Library is the resident singleton — never clone it into a second pane.
	if (isLibraryVirtualPath(active.path)) return;
	if (placement) {
		if (
			active.writingRoot ||
			tabIsPaperNoteDocument(active) ||
			active.kind === "trash" ||
			active.kind === "zen" ||
			active.kind === "plaza"
		)
			return;
		const pane = cloneTabForSplit(active, tabs);
		setTabs((prev) => [...prev, pane]);
		cacheActiveTabBeforeDock(pane.id);
		dockHandle()?.openPanel(pane, {
			direction: placement.direction,
			referencePanelId: placement.beside,
		});
		return;
	}

	// ⌘\ toggles the paper/NOTES split: an open NOTES companion is retracted
	// (closed) before touching the maximize state, so collapsing notes does not
	// also drop the reading layout.
	if (tabNotesEligible(active) && active.notesPath) {
		const notesId = findNotesPaneForPaper(tabs, active.notesPath)?.id;
		if (
			notesId &&
			tabs.some((t) => t.id === notesId) &&
			dockHandle()?.canActivatePanel(notesId) === true
		) {
			dockHandle()?.rememberNotesSplitWidth(active.id, notesId);
			closeTab(notesId, { remember: false });
			cacheActiveTabBeforeDock(active.id);
			dockHandle()?.activatePanel(active.id);
			return;
		}
	}

	// A split under a maximized group would land in a hidden group (the new
	// pane's always-rendered content then paints over the visible one). Leave
	// the immersive maximize and split in the normal grid instead.
	exitMaximizeForSplit();

	// NOTES (or an extra note inside a paper folder) → back to the body.
	const paperBody = findPaperBodyForNotes(tabs, active);
	if (paperBody && dockHandle()?.canActivatePanel(paperBody.id)) {
		cacheActiveTabBeforeDock(paperBody.id);
		dockHandle()?.activatePanel(paperBody.id);
		return;
	}
	// Orphaned notes pane (body closed): never clone the editable buffer.
	if (tabIsPaperNoteDocument(active)) return;

	// TeX editor ⌘\ → open/refresh its compiled PDF as the right split.
	// Writing projects already render that PDF inside their own panel
	// (TexProjectView), so a dock-level copy would duplicate the preview and
	// feed a bogus "paper | notes" column pair to the reading placement. A
	// cloned writing tab would also duplicate the project panel, whatever
	// asset its source pane currently shows (md / image / material PDF).
	if (active.writingRoot) return;
	if (isTexPath(active.path)) {
		void openTexPdf(active.path, {
			referencePanelId: active.id,
			exitLive: false,
		});
		return;
	}

	if (tabNotesEligible(active) && active.notesPath) {
		const notesId = findNotesPaneForPaper(getTabs(), active.notesPath)?.id;
		// A restored layout can keep a notes tab in state without a dock panel;
		// drop it so the split below registers a real, visible panel.
		if (notesId) setTabs((prev) => prev.filter((t) => t.id !== notesId));
		const notesPane = createPaperNotesPane(active);
		if (!notesPane) return;
		setTabs((prev) =>
			prev.some((t) => t.id === notesPane.id) ? prev : [...prev, notesPane],
		);
		cacheActiveTabBeforeDock(notesPane.id);
		dockHandle()?.splitPanelRight(notesPane, active.id);
		dockHandle()?.restoreNotesSplitWidth(active.id, notesPane.id);
		return;
	}

	const splitPane = cloneTabForSplit(active, tabs);
	setTabs((prev) => [...prev, splitPane]);
	cacheActiveTabBeforeDock(splitPane.id);
	dockHandle()?.splitPanelRight(splitPane, active.id);
}

/**
 * Whether the active tab may be duplicated into a second pane. Agent sessions,
 * the resident Library, the editable NOTES buffer and writing projects all own
 * per-scope state that must not be mounted twice.
 */
function tabSupportsSecondPane(tab: DocTab): boolean {
	if (tab.kind === "agent") return false;
	if (isLibraryVirtualPath(tab.path)) return false;
	if (tab.writingRoot || tabIsPaperNoteDocument(tab)) return false;
	return tab.kind !== "trash" && tab.kind !== "zen" && tab.kind !== "plaza";
}

/**
 * A split under a maximized group would land in a hidden group (the new
 * pane's always-rendered content then paints over the visible one). Leave the
 * immersive maximize and the reading layout before splitting in the normal
 * grid instead; reading mode re-maximizes on the next layout sync otherwise.
 */
function exitMaximizeForSplit(): void {
	if (!dockHandle()?.isMaximizedPanel?.()) return;
	dockHandle()?.exitMaximizedPanel?.();
	if (uiStore.getState().layoutMode === "reading") {
		setLayoutMode("custom");
	}
}

/**
 * ⇧⌘D — split the active view downward, showing the same document in a second
 * pane (the Otty / iTerm2 / Ghostty ⇧⌘D gesture). Unlike ⌘\ this never rearranges
 * paper companions: the whole point is the current view twice, so the active
 * tab is cloned and placed below its own panel.
 */
export function splitActivePaneDown(): void {
	const id = getActiveTabId();
	if (!id) return;
	const tabs = getTabs();
	const active = tabs.find((tab) => tab.id === id);
	if (!active || !tabSupportsSecondPane(active)) return;

	exitMaximizeForSplit();

	const splitPane = cloneTabForSplit(active, tabs);
	setTabs((prev) => [...prev, splitPane]);
	dockHandle()?.openPanel(splitPane, {
		direction: "below",
		referencePanelId: active.id,
	});
}
