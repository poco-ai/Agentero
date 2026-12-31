import { useEffect, useRef } from "react";
import { useNativeSelectAllGuard } from "@/hooks/use-native-select-all-guard";
import {
	isLauncherShortcut,
	type LauncherShortcutId,
	resolveShortcutId,
	type ShortcutId,
	shortcutAnchorAvailable,
	shortcutBelongsToTextField,
} from "@/lib/shell/shortcuts";
import { activeMarkdownEditorId } from "@/lib/workspace/markdown-source-toggle";

/** One handler per global keyboard shortcut. */
export type ShortcutHandlers = Record<
	Exclude<ShortcutId, LauncherShortcutId>,
	() => void
>;

/**
 * Shortcuts that act on the vault file tree and make no sense anywhere else.
 * They fire only while the tree is the surface the user last touched, so the
 * keystroke can fall through to native clipboard actions on other surfaces.
 */
const TREE_SURFACE_SHORTCUTS: ReadonlySet<ShortcutId> = new Set([
	"deleteTreeItem",
	"collapseTreeCurrent",
	"collapseTreeDefault",
	"copyTreeItem",
	"cutTreeItem",
	"pasteTreeItem",
]);

/**
 * Bind the global keyboard shortcuts once and dispatch each to its handler.
 * Handlers are read from a ref so the listener never needs to re-bind.
 *
 * @param modalOverlayOpen - a modal app overlay/sheet is open (settings, dialogs, palette…).
 *   Gates `whenSettingsOpen` / `whenSettingsClosed` shortcut rules. Docked, non-modal
 *   surfaces such as the Agent ask-user form do not gate shortcuts.
 */
export function useAppShortcuts(
	modalOverlayOpen: boolean,
	handlers: ShortcutHandlers,
): void {
	useNativeSelectAllGuard();

	const modalOverlayOpenRef = useRef(modalOverlayOpen);
	modalOverlayOpenRef.current = modalOverlayOpen;
	const handlersRef = useRef(handlers);
	handlersRef.current = handlers;

	// Whether the vault file tree was the surface the user last interacted
	// with. Its clipboard shortcuts (⌘C / ⌘X / ⌘V) may only claim the keystroke on
	// its own surface: everywhere else the event must fall through so the
	// platform emits the native cut/paste — canvases and other viewers paste
	// clipboard content only from a real `paste` event, and preventing the
	// keydown suppresses it. WebKit does not focus <button> rows on click, so
	// the keydown target / activeElement is unreliable; track pointer + focus
	// instead.
	const treeSurfaceActiveRef = useRef(false);
	useEffect(() => {
		const withinTree = (target: EventTarget | null) =>
			target instanceof Element &&
			target.closest("[data-file-tree]") != null &&
			// A reference opens a paper without selecting a file. Never apply
			// file shortcuts to the previous selection while the link has focus.
			!target.closest("[data-tree-reference]");
		const onPointerDown = (event: PointerEvent) => {
			treeSurfaceActiveRef.current = withinTree(event.target);
		};
		const onFocusIn = (event: FocusEvent) => {
			treeSurfaceActiveRef.current = withinTree(event.target);
		};
		document.addEventListener("pointerdown", onPointerDown, true);
		document.addEventListener("focusin", onFocusIn, true);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown, true);
			document.removeEventListener("focusin", onFocusIn, true);
		};
	}, []);

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (document.querySelector("[data-shortcut-recording]")) return;
			if (
				event.target instanceof Element &&
				event.target.closest("[data-shortcut-search]")
			) {
				return;
			}
			const id = resolveShortcutId(event, {
				settingsOpen: modalOverlayOpenRef.current,
			});
			if (!id) return;

			// A focused terminal owns its chords: Ctrl+W deletes a shell word,
			// Ctrl+K kills to end of line, etc. Keep only tab close, which users
			// still expect to close the rail tab (and its shell).
			if (
				id !== "closeTab" &&
				event.target instanceof Element &&
				event.target.closest("[data-terminal]")
			) {
				return;
			}

			// Text fields keep their editor-native combos — ⌘⌫ delete-to-line,
			// ⌘← / ⇧⌘← line jumps, ⌘C/⌘X/⌘V native clipboard, ⌥A composed chars,
			// ⌘B bold. The shared helper owns that id/target decision.
			if (shortcutBelongsToTextField(id, event)) return;

			// The active launcher's buttons own their actions and availability.
			// Leave the chord alone when its card isn't offered.
			if (isLauncherShortcut(id)) {
				const button = document.querySelector<HTMLButtonElement>(
					`button[data-shortcut="${id}"]`,
				);
				if (!button || !shortcutAnchorAvailable(button)) return;
				event.preventDefault();
				if (!event.repeat) button.click();
				return;
			}

			// File-tree shortcuts only apply on the tree's own surface. Elsewhere
			// the event must reach the platform so the focused viewer still gets
			// native cut/paste — paste consumers only react to a real `paste`
			// event, and preventDefault on the keydown suppresses it.
			if (TREE_SURFACE_SHORTCUTS.has(id) && !treeSurfaceActiveRef.current) {
				return;
			}

			// ⌘/ toggles the Markdown source view, but a focused TeX / BibTeX /
			// Python CodeMirror editor owns the chord for its own toggle-comment
			// command (`%` / `#`). The Markdown source view is CodeMirror too, so
			// it stays a toggle target through its `data-markdown-source` wrapper.
			if (id === "toggleMarkdownSource") {
				const target = event.target instanceof Element ? event.target : null;
				const typingInCode =
					target?.closest(".cm-editor") != null &&
					target.closest("[data-markdown-source]") == null;
				if (typingInCode || !activeMarkdownEditorId()) return;
			}

			event.preventDefault();
			// A PDF with a selection also listens for ⌘C on window in the bubble phase.
			if (id === "toggleMarkdownSource" || id === "copyTreeItem") {
				event.stopPropagation();
				if (event.repeat) return;
			}
			handlersRef.current[id]();
		};
		window.addEventListener("keydown", onKeyDown, true);
		return () => window.removeEventListener("keydown", onKeyDown, true);
	}, []);
}
