/**
 * Text that seeds a find bar when `⌘F` / `Ctrl+F` opens it.
 *
 * VS Code and browsers pre-fill the query with the live selection. The surfaces
 * without a native panel (Plate, EmbedPDF) share this rule so the length cutoff
 * and trimming stay identical; CodeMirror applies the same "single line, up to
 * 100 characters" rule in `openSearchPanel`.
 */

/** CodeMirror's own cutoff, kept here so hand-rolled bars match it. */
export const FIND_SEED_MAX_LENGTH = 100;

/** Single-line, trimmed selection text; null when it cannot seed a search. */
export function normalizeFindSeed(
	text: string | null | undefined,
): string | null {
	const seed = text?.trim();
	if (!seed || seed.length > FIND_SEED_MAX_LENGTH || /[\r\n]/.test(seed)) {
		return null;
	}
	return seed;
}

/** DOM selection (optionally limited to `host`) as a find seed. */
export function domSelectionSeed(host?: Element | null): string | null {
	if (typeof window === "undefined") return null;
	const selection = window.getSelection();
	if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
		return null;
	}
	const node = selection.getRangeAt(0).commonAncestorContainer;
	const element = node instanceof Element ? node : node.parentElement;
	if (host && (!element || !host.contains(element))) return null;
	return normalizeFindSeed(selection.toString());
}
