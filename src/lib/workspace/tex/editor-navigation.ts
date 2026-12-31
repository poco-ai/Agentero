import { EditorView } from "@codemirror/view";
import { normalizePath } from "@/lib/core/path";
import { joinVaultPath, vaultRelativePath } from "@/lib/vault/path";
import { vaultStore } from "@/lib/vault/store";
import {
	createBibFlashEffect,
	findBibEntrySpan,
	scheduleBibFlashClear,
} from "@/lib/workspace/tex/bib-entry-flash";
import { writingStore } from "@/lib/writing/store";

export type TexSourcePoint = { line: number; column: number };
export type TexEditorCursor = TexSourcePoint & { path: string };
export type TexNavigateOptions = {
	/** Active workspace panel hosting the source view; swapped in place when needed. */
	panelId?: string;
	/** Resolved root `.tex` file for keeping multi-file navigation inside the project. */
	projectRoot?: string;
	/** When jumping into a `.bib` file, flash the full entry matching this key. */
	flashBibKey?: string;
	/** Select only if the source still contains this excerpt at the jump. */
	selectText?: string;
};

type EditorRegistration = {
	path: string;
	view: EditorView;
	activate?: () => void;
	canonical: boolean;
	owner: "reading" | "writing";
	lastFocused: number;
};
type PendingJump = TexSourcePoint &
	Pick<TexNavigateOptions, "flashBibKey" | "selectText">;
const editors = new Map<string, Set<EditorRegistration>>();
const pending = new Map<string, PendingJump>();
let lastActiveEditor: EditorRegistration | null = null;
let focusOrder = 0;

function remember(editor: EditorRegistration): void {
	editor.lastFocused = ++focusOrder;
	if (/\.tex$/i.test(editor.path)) lastActiveEditor = editor;
}

function findMapEntryByPath<T>(
	map: Map<string, T>,
	path: string,
): [string, T] | undefined {
	const exact = normalizePath(path);
	const hit = map.get(exact);
	if (hit !== undefined) return [exact, hit];
	const lower = exact.toLowerCase();
	for (const entry of map) {
		if (entry[0].toLowerCase() === lower) return entry;
	}
	return undefined;
}

function editorForPath(path: string): EditorRegistration | undefined {
	const entries = candidates(path);
	const focused = entries.find((entry) => entry.view.hasFocus);
	if (focused) {
		remember(focused);
		return focused;
	}
	return (
		entries
			.filter((entry) => entry.lastFocused > 0)
			.sort((a, b) => b.lastFocused - a.lastFocused)[0] ??
		entries.find((entry) => entry.canonical) ??
		entries[0]
	);
}

function candidates(path: string): EditorRegistration[] {
	const matched = findMapEntryByPath(editors, path)?.[1];
	const entries = [...(matched ?? [])];
	const writing = writingStore.getState().surface === "writing";
	const preferred = entries.filter((entry) =>
		writing ? entry.owner === "writing" : entry.owner !== "writing",
	);
	if (writing) return preferred;
	return preferred.length > 0 ? preferred : entries;
}

export function markTexEditorActive(path: string, view?: EditorView): void {
	const editor = view
		? [...(findMapEntryByPath(editors, path)?.[1] ?? [])].find(
				(entry) => entry.view === view,
			)
		: editorForPath(path);
	if (editor) remember(editor);
}

function jump(
	editor: EditorRegistration,
	line: number,
	column: number,
	flashBibKey?: string,
	selectText?: string,
): void {
	const { view } = editor;
	editor.activate?.();
	const clampedLine = Math.min(Math.max(1, line), view.state.doc.lines);
	const isBib = Boolean(flashBibKey && /\.bib$/i.test(editor.path));
	const bibSpan = isBib
		? findBibEntrySpan(view.state.doc, clampedLine, flashBibKey)
		: null;
	const target = bibSpan
		? view.state.doc.lineAt(bibSpan.from)
		: view.state.doc.line(clampedLine);
	const pos = bibSpan
		? bibSpan.from
		: Math.min(target.to, target.from + Math.max(0, column - 1));
	const flashRange = isBib
		? (bibSpan ?? { from: target.from, to: target.to })
		: null;
	view.dispatch({
		selection: {
			anchor: pos,
			head:
				selectText &&
				view.state.doc.sliceString(pos, pos + selectText.length) === selectText
					? pos + selectText.length
					: pos,
		},
		effects: flashRange
			? [
					EditorView.scrollIntoView(pos, { y: "start", yMargin: 40 }),
					createBibFlashEffect(flashRange.from, flashRange.to),
				]
			: EditorView.scrollIntoView(pos, { y: "start", yMargin: 40 }),
	});
	if (flashRange) scheduleBibFlashClear(view);
	view.focus();
	remember(editor);
}

export function registerTexEditor(
	path: string,
	view: EditorView,
	options?: {
		activate?: () => void;
		canonical?: boolean;
		owner?: "reading" | "writing";
	},
): () => void {
	const key = normalizePath(path);
	const owner: EditorRegistration = {
		path,
		view,
		activate: options?.activate,
		canonical: options?.canonical !== false,
		owner: options?.owner ?? "reading",
		lastFocused: 0,
	};
	const entries = editors.get(key) ?? new Set<EditorRegistration>();
	entries.add(owner);
	editors.set(key, entries);
	if (view.hasFocus) remember(owner);
	let consumed: { key: string; request: PendingJump; live: boolean } | null =
		null;
	let frame = 0;
	const pendingEntry = findMapEntryByPath(pending, path);
	if (pendingEntry && owner.canonical) {
		const [pendingKey, request] = pendingEntry;
		pending.delete(pendingKey);
		consumed = { key: pendingKey, request, live: true };
		if (typeof requestAnimationFrame === "function") {
			frame = requestAnimationFrame(() => {
				if (consumed) consumed.live = false;
			});
		}
		jump(
			owner,
			request.line,
			request.column,
			request.flashBibKey,
			request.selectText,
		);
	}
	return () => {
		if (frame && typeof cancelAnimationFrame === "function") {
			cancelAnimationFrame(frame);
		}
		// React StrictMode destroys and remounts a freshly opened editor before
		// the first frame paints; restore the jump for the surviving instance.
		if (
			consumed?.live &&
			view.dom &&
			!view.dom.isConnected &&
			!findMapEntryByPath(pending, path)
		) {
			pending.set(consumed.key, consumed.request);
		}
		entries.delete(owner);
		if (!entries.size && editors.get(key) === entries) editors.delete(key);
		if (lastActiveEditor === owner) {
			lastActiveEditor =
				[...editors.values()]
					.flatMap((registered) => [...registered])
					.filter(
						(entry) => /\.tex$/i.test(entry.path) && entry.lastFocused > 0,
					)
					.sort((a, b) => b.lastFocused - a.lastFocused)[0] ?? null;
		}
	};
}

export function getTexEditorCursor(path?: string): TexEditorCursor | null {
	const focused = path
		? undefined
		: [...editors.values()]
				.flatMap((registered) => [...registered])
				.find((entry) => /\.tex$/i.test(entry.path) && entry.view.hasFocus);
	if (focused) remember(focused);
	const editor = path ? editorForPath(path) : (focused ?? lastActiveEditor);
	if (!editor) return null;
	const pos = editor.view.state.selection.main.head;
	const line = editor.view.state.doc.lineAt(pos);
	return {
		path: editor.path,
		line: line.number,
		column: pos - line.from + 1,
	};
}

export function getTexEditor(path: string): EditorView | null {
	return editorForPath(path)?.view ?? null;
}

/** Preview a passage in a visible editor without taking focus, moving
 * the selection or opening another file. Explicit jumps still select it. */
export function previewTexRange(path: string, from: number, text: string) {
	const view = getTexEditor(path);
	if (
		!view?.dom.getClientRects().length ||
		!text ||
		view.state.doc.sliceString(from, from + text.length) !== text
	)
		return;
	view.dispatch({
		effects: [
			EditorView.scrollIntoView(from, { y: "nearest", yMargin: 64 }),
			createBibFlashEffect(from, from + text.length),
		],
	});
	scheduleBibFlashClear(view);
}

/** Reuse the selected source pane; new opens wait specifically for its canonical view. */
export function navigateTexSource(
	path: string,
	line: number,
	column = 1,
	options?: TexNavigateOptions,
): void {
	const key = normalizePath(path);
	const editor = editorForPath(path);
	if (editor) {
		const stale = findMapEntryByPath(pending, path);
		if (stale) pending.delete(stale[0]);
		jump(editor, line, column, options?.flashBibKey, options?.selectText);
		return;
	}
	const stale = findMapEntryByPath(pending, path);
	if (stale) pending.delete(stale[0]);
	const request = {
		line,
		column,
		flashBibKey: options?.flashBibKey,
		selectText: options?.selectText,
	};
	pending.set(key, request);
	void import("@/lib/workspace/navigation").then((nav) => {
		if (pending.get(key) !== request) return;
		if (
			(options?.panelId || options?.projectRoot) &&
			nav.openWritingOutlineSource(path, options)
		) {
			return;
		}
		if (isThesisPath(path)) {
			// A writing project owns one panel: swap its source pane in place
			// and let the newly mounted editor consume the pending jump.
			void nav.openWritingSourceAt(path);
			return;
		}
		nav.openTab(path, { preferMode: "text" });
		const canonical = [...(findMapEntryByPath(editors, path)?.[1] ?? [])].find(
			(entry) => entry.canonical,
		);
		if (canonical && pending.get(key) === request) {
			pending.delete(key);
			jump(canonical, line, column, request.flashBibKey, request.selectText);
		}
	});
}

const WRITING_SOURCE = /\.(?:tex|bib|sty|cls|bst)$/i;

/** Vault-relative `thesis/` membership, separator-agnostic. */
function isThesisPath(path: string): boolean {
	const vaultPath = vaultStore.getState().vaultPath;
	if (!vaultPath) return false;
	const rel =
		vaultRelativePath(vaultPath, path) ??
		path.replace(/\\/g, "/").replace(/^\.\//, "");
	return rel.replace(/\\/g, "/").toLowerCase().startsWith("thesis/");
}

function fragmentLine(fragment: string): number | null {
	const match = fragment.match(/^(?:line=)?L?(\d+)$/i);
	if (!match) return null;
	const line = Number(match[1]);
	return Number.isFinite(line) && line > 0 ? line : null;
}

/**
 * Agent citations of a manuscript source open in the writing project panel.
 * Papers and PDFs keep the reading jump.
 */
export function tryOpenWritingSource(path: string, fragment: string): boolean {
	const vaultPath = vaultStore.getState().vaultPath;
	if (!vaultPath) return false;
	const rel =
		vaultRelativePath(vaultPath, path) ??
		path.replace(/\\/g, "/").replace(/^\.\//, "");
	if (!rel.replace(/\\/g, "/").toLowerCase().startsWith("thesis/"))
		return false;
	if (!WRITING_SOURCE.test(rel) || rel.split("/").includes("..")) return false;
	const full = joinVaultPath(vaultPath, rel);
	const line = fragmentLine(fragment);
	if (line) {
		navigateTexSource(full, line);
		return true;
	}
	void import("@/lib/workspace/navigation").then(({ openWritingSourceAt }) => {
		void openWritingSourceAt(full);
	});
	return true;
}
