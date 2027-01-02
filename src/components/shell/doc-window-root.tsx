/**
 * Lightweight root for `?window=doc&path=…` document popouts.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { registerPopoutVaultResets } from "@/app/bootstrap/popout-vault-reset";
import { TrafficLightSpacer } from "@/components/shell/traffic-light-spacer";
import { WikiNavProvider } from "@/components/shell/wiki-nav-provider";
import { WindowControls } from "@/components/shell/window-controls";
import { WindowHeader } from "@/components/shell/window-header";
import {
	DocView,
	type DocViewEditorProps,
	type DocViewLibraryProps,
	type DocViewPdfProps,
	type DocViewTextProps,
} from "@/components/workspace/doc-view";
import { useSettings, useVaultStore } from "@/hooks/use-app-stores";
import { useExternalFileDrop } from "@/hooks/use-external-file-drop";
import { useInteractiveTasks } from "@/hooks/use-interactive-tasks";
import { useNativeSelectAllGuard } from "@/hooks/use-native-select-all-guard";
import { useAnyModalOverlayOpen } from "@/hooks/use-overlay-registration";
import { useSaveOnWindowClose } from "@/hooks/use-save-on-window-close";
import { useVaultFileEvents } from "@/hooks/use-vault-file-events";
import {
	useWindowVaultHold,
	vaultPathsMatch,
} from "@/hooks/use-window-vault-hold";
import { useWorkspaceCli } from "@/hooks/use-workspace-cli";
import { initLifecycleBridge } from "@/lib/lifecycle";
import { isLibraryVirtualPath, isTrashVirtualPath } from "@/lib/paper/api";
import { refreshLibrary } from "@/lib/paper/library-store";
import { isMacOS, isTauri } from "@/lib/platform/tauri";
import { resolveFontFamilyCss } from "@/lib/settings";
import { closeCurrentWindow } from "@/lib/shell/close-window";
import {
	openDocWindow,
	readDocWindowParams,
	startDocMoveTarget,
} from "@/lib/shell/doc-window";
import { openSettingsWindow } from "@/lib/shell/settings-window";
import { resolveShortcutId } from "@/lib/shell/shortcuts";
import { joinVaultPath } from "@/lib/vault/path";
import {
	getVaultPath,
	refreshTree,
	vaultLoadGeneration,
	vaultStore,
} from "@/lib/vault/store";
import { normalizeVaultRel, type WikiNavTarget } from "@/lib/wiki";
import { shouldIgnoreInternalRenameEvent } from "@/lib/wiki/store";
import {
	applyDiskChange,
	compileTexOnManualSave,
	persistFile,
	persistTextFile,
} from "@/lib/workspace/actions";
import { startDocTrashTarget } from "@/lib/workspace/resource-change";
import {
	applyMarkdownConflictChoice,
	createPlaceholderTab,
	type DocTab,
	loadTabResources,
	normalizeTabPath,
	patchFromTabResources,
	revokeTabMediaSources,
	syncTabSeedsForPath,
	tabIsPaperNotes,
} from "@/lib/workspace/tabs";
import { attachWindowToVault } from "@/lib/workspace/vault-actions";
import { isCenterViewMode, preferredModeForPath } from "@/lib/workspace/viewer";
import { markdownEditorFor } from "@/lib/workspace/viewer/markdown-editor-registry";
import { registerPdfHandle } from "@/lib/workspace/viewer/pdf-viewer-registry";

// A document popout has no dock. Keep the source open when following a link.
function navigateInPopout(nav: WikiNavTarget) {
	const vault = getVaultPath();
	if (!vault || nav.status !== "resolved" || !nav.path) return;
	const relative = normalizeVaultRel(nav.path);
	if (!relative || relative.split("/").includes("..")) return;
	const path = joinVaultPath(vault, relative);
	void openDocWindow(path, preferredModeForPath(path));
}

// DocView's memo compares domain objects by identity; the popout never shows
// Library / PDF-chrome surfaces, so constant no-op stubs keep it that way.
const LIBRARY_STUB: DocViewLibraryProps = {
	papers: [],
	loading: false,
	query: "",
	onQueryChange: () => {},
	scopePath: null,
	columns: [],
	onColumnsChange: () => {},
	rescanning: false,
	onOpenPaper: () => {},
	onRescan: () => {},
};
const PDF_STUB: DocViewPdfProps = {
	onOpenSettings: () => openSettingsWindow("general"),
	registerHandle: registerPdfHandle,
	onHighlightsChange: () => {},
	onAsksChange: () => {},
	onVisualTracesChange: () => {},
};
const NOOP_TRASH_CHANGED = () => {};

/** Target refuses a move when this window already holds an unsaved draft. */
function tabHasUnsavedDraft(tab: DocTab | null): boolean {
	if (!tab) return false;
	return (
		tab.markdownDirty ||
		tab.notesDirty ||
		tab.textDirty ||
		tab.markdownConflict === true ||
		markdownEditorFor(tab.id)?.hasPendingSource() === true
	);
}

export function DocWindowRoot() {
	useInteractiveTasks();
	const { t } = useTranslation(["app"]);
	const isMac = useMemo(() => isMacOS(), []);
	const params = useMemo(() => readDocWindowParams(), []);
	const [tab, setTab] = useState<DocTab | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [ready, setReady] = useState(false);
	const tabRef = useRef<DocTab | null>(null);
	const readyRef = useRef(false);
	const errorRef = useRef<string | null>(null);
	tabRef.current = tab;
	useWorkspaceCli(tabRef);
	readyRef.current = ready;
	errorRef.current = error;
	useNativeSelectAllGuard();
	useSaveOnWindowClose();
	const modalOverlayOpen = useAnyModalOverlayOpen();

	const vaultPath = useVaultStore((s) => s.vaultPath);
	const fontSize = useSettings((s) => s.editorFontSize);
	const textFontFamily = useSettings((s) => s.textFontFamily);
	const lineHeight = useSettings((s) => s.editorLineHeight);
	const showToolbar = useSettings((s) => s.showEditorToolbar);
	const fontFamily = resolveFontFamilyCss(textFontFamily, "text");
	useExternalFileDrop({ allowImport: false });
	const vaultHold = useWindowVaultHold();

	useEffect(registerPopoutVaultResets, []);

	useEffect(() => {
		if (!isTauri()) return;
		return initLifecycleBridge();
	}, []);

	useEffect(() => {
		return () => {
			revokeTabMediaSources(tabRef.current);
		};
	}, []);

	useEffect(() => {
		const ticket = vaultHold.claim();
		let cancelled = false;
		void (async () => {
			const path = params.path;
			if (!path) {
				setError(t("windows.docMissingPath"));
				setReady(true);
				return;
			}
			if (isLibraryVirtualPath(path) || isTrashVirtualPath(path)) {
				setError(t("windows.docUnsupported"));
				setReady(true);
				return;
			}
			const vault = params.vaultPath;
			if (vault) {
				await vaultHold.enqueue(ticket, async () => {
					await attachWindowToVault(vault);
					if (ticket !== vaultHold.current()) return;
					if (vaultPathsMatch(getVaultPath(), vault)) {
						await vaultHold.adopt(vault, ticket);
					}
					if (ticket !== vaultHold.current()) return;
					await refreshTree(vault);
					await refreshLibrary();
				});
			}
			if (cancelled || ticket !== vaultHold.current()) return;

			const replaceTab = (nextTab: DocTab) => {
				const prev = tabRef.current;
				tabRef.current = nextTab;
				setTab(nextTab);
				if (prev) {
					if (prev.pdfUrl && prev.pdfUrl !== nextTab.pdfUrl) {
						revokeTabMediaSources({ pdfUrl: prev.pdfUrl, imageUrl: null });
					}
					if (prev.imageUrl && prev.imageUrl !== nextTab.imageUrl) {
						revokeTabMediaSources({ pdfUrl: null, imageUrl: prev.imageUrl });
					}
				}
			};

			// Unregistered URL modes are ignored (viewerModeSpec throws otherwise).
			const preferMode = isCenterViewMode(params.mode)
				? params.mode
				: undefined;
			const placeholder = createPlaceholderTab(path, preferMode);
			replaceTab(placeholder);

			const generation = vaultLoadGeneration();
			const vs = vaultStore.getState();
			const res = await loadTabResources(
				path,
				vs.vaultPath,
				vs.tree,
				vs.paperFolders,
			);
			if (cancelled || vaultLoadGeneration() !== generation) {
				revokeTabMediaSources(res);
				return;
			}
			if (res.error) setError(res.error);

			// The placeholder carries the URL-param mode: a PDF popout must not
			// flip to a Markdown editor on a single failed local-PDF probe.
			const next: DocTab = {
				...placeholder,
				...patchFromTabResources(res, placeholder),
			};
			replaceTab(next);
			setReady(true);
			if (typeof document !== "undefined" && res.title) {
				document.title = res.title;
			}
		})();
		return () => {
			cancelled = true;
			vaultHold.invalidate(ticket);
		};
	}, [params.path, params.mode, params.vaultPath, t, vaultHold]);

	useEffect(() => {
		if (!isTauri()) return;
		return startDocTrashTarget(
			() => {
				const current = tabRef.current;
				if (!readyRef.current || !current) return null;
				return {
					id: current.id,
					path: current.path,
					notesPath: current.notesPath,
					dirty: tabHasUnsavedDraft(current),
				};
			},
			(clean) => {
				// A removed paper no longer permits first-save creation of NOTES.
				// A draft typed during deletion can still be recovered or saved as a copy.
				const current = tabRef.current;
				if (current?.notesMissing) {
					tabRef.current = { ...current, notesMissing: false };
					setTab((previous) =>
						previous?.id === current.id
							? { ...previous, notesMissing: false }
							: previous,
					);
				}
				if (clean) closeCurrentWindow();
			},
		);
	}, []);

	// Accept a move only after this window's own load settles. A path that is
	// not this window's URL is ignored. An already-loaded document accepts
	// as-is; nothing here changes its mode.
	useEffect(() => {
		const path = params.path;
		if (!path) return;
		return startDocMoveTarget(path, () => ({
			unsaved: tabHasUnsavedDraft(tabRef.current),
			ready: readyRef.current,
			loaded: Boolean(tabRef.current?.loaded && tabRef.current.path === path),
			failed: errorRef.current != null,
		}));
	}, [params.path]);

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (
				event.defaultPrevented ||
				document.querySelector("[data-shortcut-recording]")
			)
				return;
			const source =
				!modalOverlayOpen &&
				resolveShortcutId(event, { settingsOpen: false }) ===
					"toggleMarkdownSource";
			if (source) {
				const editor = markdownEditorFor(tabRef.current?.id);
				// No Markdown editor in this window (a .tex / .bib tab): ⌘/ belongs
				// to the focused CodeMirror editor's own toggle-comment command, so
				// leave the event alone.
				if (!editor) return;
				event.preventDefault();
				event.stopPropagation();
				if (!event.repeat) editor.toggleSource();
				return;
			}
			const id = resolveShortcutId(event, { settingsOpen: true });
			if (id === "closeSheet" || id === "closeTab") {
				event.preventDefault();
				closeCurrentWindow();
			}
		};
		window.addEventListener("keydown", onKeyDown, true);
		return () => window.removeEventListener("keydown", onKeyDown, true);
	}, [modalOverlayOpen]);

	const onTabPatch = useCallback((id: string, patch: Partial<DocTab>) => {
		setTab((prev) => (prev && prev.id === id ? { ...prev, ...patch } : prev));
	}, []);

	const diskChangeSink = useMemo(
		() => ({
			getTabs: () => (tabRef.current ? [tabRef.current] : []),
			// Single-tab window: run the shared tab-list transforms over the
			// local React tab and keep the patched tab.
			updateTabs: (update: (prev: DocTab[]) => DocTab[]) => {
				setTab((prev) => (prev ? (update([prev])[0] ?? prev) : prev));
			},
		}),
		[],
	);

	const textProps = useMemo<DocViewTextProps>(
		() => ({
			async onPersistFile(path, content, lastSaved, writerId) {
				const ok = await persistTextFile(path, content, lastSaved, writerId);
				if (ok) onTabPatch(writerId, { textSeed: content });
				return ok;
			},
			// ⌘S in a popout window compiles the same way as the main dock.
			onManualSave: (path: string) => void compileTexOnManualSave(path),
			onTabPatch: onTabPatch,
		}),
		[onTabPatch],
	);

	const onDiskChange = useCallback(
		(absPath: string) => {
			void applyDiskChange(absPath, diskChangeSink);
		},
		[diskChangeSink],
	);

	const onStructuralChange = useCallback(() => {
		if (vaultPath) void refreshTree(vaultPath);
	}, [vaultPath]);

	// Per-window watcher: Agent / external edits must reseed this popout's
	// local tab (main-window applyDiskChange cannot see it).
	useVaultFileEvents({
		vaultPath,
		onDiskChange,
		onStructuralChange,
		shouldIgnoreEvent: shouldIgnoreInternalRenameEvent,
	});

	const onPersistFile = useCallback(
		async (path: string, md: string, lastSaved: string, tabId: string) => {
			const ok = await persistFile(
				path,
				md,
				lastSaved,
				tabId,
				() => {
					// The popout owns its tab outside the main workspace store.
					setTab((prev) => {
						if (!prev || prev.id !== tabId) return prev;
						const file = (tabIsPaperNotes(prev) && prev.notesPath) || prev.path;
						return normalizeTabPath(file) === normalizeTabPath(path)
							? { ...prev, markdownConflict: true }
							: prev;
					});
				},
				tabRef.current ?? undefined,
			);
			if (ok) {
				// Popout tabs live in local state. Refresh this pane the same way
				// the main window refreshes its siblings.
				setTab((prev) => {
					if (!prev) return prev;
					return syncTabSeedsForPath([prev], path, md, tabId)[0] ?? prev;
				});
			}
			return ok;
		},
		[],
	);

	const onResolveMarkdownConflict = useCallback(
		(tabId: string, action: "keep" | "load" | "hold", disk: string) => {
			setTab((prev) => {
				if (!prev) return prev;
				return (
					applyMarkdownConflictChoice([prev], tabId, action, disk)[0] ?? prev
				);
			});
		},
		[],
	);

	const editorProps = useMemo<DocViewEditorProps>(
		() => ({
			fontSize,
			fontFamily,
			lineHeight,
			showToolbar,
			notesPlaceholder: t("editor.notesPlaceholder"),
			markdownPlaceholder: t("editor.markdownPlaceholder"),
			onPersistFile,
			onResolveMarkdownConflict,
			onAssetsChanged: () => {
				if (vaultPath) void refreshTree(vaultPath);
			},
			onTabPatch,
		}),
		[
			fontSize,
			fontFamily,
			lineHeight,
			showToolbar,
			t,
			vaultPath,
			onTabPatch,
			onPersistFile,
			onResolveMarkdownConflict,
		],
	);

	const title = tab?.title ?? t("tabs.strip");

	return (
		<div className="flex h-screen w-screen flex-col overflow-hidden bg-background">
			<WindowHeader>
				{isMac ? (
					<TrafficLightSpacer />
				) : (
					<div className="w-2 shrink-0 self-stretch" data-tauri-drag-region />
				)}
				<div
					className="min-w-0 flex-1 truncate px-2 text-sm font-medium text-muted-foreground"
					data-tauri-drag-region
				>
					{title}
				</div>
				<WindowControls />
			</WindowHeader>

			<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
				{!ready || !tab ? (
					<div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
						{error ?? t("windows.loading")}
					</div>
				) : (
					<WikiNavProvider onWikiNavigate={navigateInPopout}>
						<DocView
							tab={tab}
							active
							keepMounted
							vaultPath={vaultPath}
							library={LIBRARY_STUB}
							editor={editorProps}
							pdf={PDF_STUB}
							text={textProps}
							onTrashChanged={NOOP_TRASH_CHANGED}
						/>
					</WikiNavProvider>
				)}
			</div>
		</div>
	);
}
