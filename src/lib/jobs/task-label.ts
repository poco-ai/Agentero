/**
 * Background-task subject / detail helpers.
 *
 * Catalog title lookup is injected from the paper layer so `lib/core` stays a
 * leaf (see dependency-cruiser `core-stays-leaf`). Without a lookup, labels
 * fall back to the paper folder basename.
 */

import { normalizeRelPaperPath } from "@/lib/core/path";

/** Optional catalog title for a normalized `papers/…/<id>` relative path. */
export type PaperTitleLookup = (
	normalizedPaperRel: string,
) => string | undefined;

let paperTitleLookup: PaperTitleLookup | null = null;

/** Wire catalog titles from the paper layer (idempotent; last writer wins). */
export function registerPaperTitleLookup(lookup: PaperTitleLookup): void {
	paperTitleLookup = lookup;
}

/** Test / teardown helper — clears the injected lookup. */
export function clearPaperTitleLookup(): void {
	paperTitleLookup = null;
}

/**
 * Display label for a paper- or writing-scoped background task.
 * Returns `undefined` when there is no scoped target (vault-scope jobs).
 */
export function paperTaskLabel(
	paperPath: string | null | undefined,
): string | undefined {
	const norm = normalizeRelPaperPath(paperPath ?? "");
	if (!norm) return undefined;

	const parts = norm.split("/").filter(Boolean);
	if (parts.length === 0) return undefined;

	// Paper units live under `papers/…/<id>`; bare `papers` is not a paper.
	if (parts[0] === "papers") {
		if (parts.length < 2) return undefined;
		const folder = parts[parts.length - 1] ?? "";
		if (!folder) return undefined;
		const title = paperTitleLookup?.(norm)?.trim();
		if (title) return title.slice(0, 80);
		return folder.slice(0, 80);
	}

	// Writing projects live under `thesis/<project>/…` or `thesis/<file>`.
	if (parts[0]?.toLowerCase() === "thesis") {
		if (parts.length < 2) return undefined;
		return (parts[1] ?? "").slice(0, 80) || undefined;
	}

	// Standalone `.bib` / `.tex` files outside `thesis/` use their filename.
	const last = parts[parts.length - 1] ?? "";
	if (/\.(?:tex|ltx|bib)$/i.test(last)) {
		return last.slice(0, 80);
	}

	return undefined;
}

/** Join a stable paper subject with a transient status / progress line. */
export function joinTaskDetail(
	subject: string | undefined,
	status: string | undefined,
): string | undefined {
	const s = subject?.trim();
	const st = status?.trim();
	if (s && st && s !== st) {
		if (st.startsWith(s)) return st.slice(0, 120);
		return `${s} · ${st}`.slice(0, 120);
	}
	const out = s || st;
	return out ? out.slice(0, 120) : undefined;
}
