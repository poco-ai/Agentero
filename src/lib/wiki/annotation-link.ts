import { paperDirFromPath } from "@/lib/vault/paper-folders";
import { joinVaultPath } from "@/lib/vault/path";
import { formatWikiLinkBody } from "@/lib/wiki/api";

/**
 * Resolvable wiki target for a paper unit — never the display title alone.
 *
 * Prefer vault-relative `…/NOTES` (indexed Markdown). Fallbacks: paper folder
 * basename (stem match against NOTES/PDF) or a PDF path when known.
 */
export function wikiTargetForPaper(
	paperAbsPath: string,
	paperRelPath?: string | null,
): string {
	const rel = (paperRelPath ?? paperAbsPath)
		.replace(/\\/g, "/")
		.replace(/\/+$/, "");
	const parts = rel.split("/").filter(Boolean);
	const last = parts[parts.length - 1] ?? rel;
	if (last.toLowerCase() === "notes.md") {
		// papers/foo/NOTES.md → papers/foo/NOTES (extension optional for resolve)
		const without = rel.replace(/\/NOTES\.md$/i, "/NOTES");
		return without.replace(/^\//, "");
	}
	if (/\.pdf$/i.test(last)) {
		return rel.replace(/^\//, "");
	}
	// Paper folder vault-rel → NOTES target (most stable across renames of PDF name)
	if (parts[0]?.toLowerCase() === "papers" || rel.includes("/papers/")) {
		return `${rel.replace(/^\//, "")}/NOTES`;
	}
	return last.replace(/\.(md|mdx|markdown|pdf)$/i, "") || last;
}

/**
 * Prefer a target that wiki resolve can open; optional alias is display-only
 * (paper title). Same-note form is `[[@id]]` when `sameNote` is true.
 */
export function annotationWikilinkMarkdown(input: {
	target: string;
	id: string;
	embed?: boolean;
	alias?: string;
	/** When true, omit target → `[[@id]]` (current NOTES / paper). */
	sameNote?: boolean;
}): string {
	const body = formatWikiLinkBody(
		input.sameNote ? "" : input.target,
		{ kind: "annotation", id: input.id },
		input.alias,
	);
	return `${input.embed ? "!" : ""}[[${body}]]`;
}

/**
 * Derive paper absolute dir from a resolved vault-relative wiki target path.
 * Marks live in the paper folder, so any document inside it owns the same
 * marks — NOTES.md, PAPER.md, a draft, or a nested note. `paperFolders` from the
 * tree is authoritative for nested paths; the filename heuristics cover the rest.
 * Preserves the vault root's separator style (Windows backslash roots stay
 * native so subsequent fs opens do not hit ERROR_INVALID_NAME).
 */
export function paperAbsFromWikiTarget(
	vaultPath: string,
	targetPath: string,
	paperFolders?: string[] | null,
): string {
	const rel = targetPath.replace(/\\/g, "/").replace(/^\/+/, "");
	const full = joinVaultPath(vaultPath, rel);
	const useBackslash = full.includes("\\");
	const asPosix = full.replace(/\\/g, "/");
	let paperPosix = asPosix;
	if (/\/NOTES\.md$/i.test(asPosix)) {
		paperPosix = asPosix.replace(/\/NOTES\.md$/i, "");
	} else if (/\/NOTES$/i.test(asPosix)) {
		// Stem-only NOTES resolve target: papers/foo/NOTES
		paperPosix = asPosix.replace(/\/NOTES$/i, "");
	} else if (/\.pdf$/i.test(asPosix)) {
		const idx = asPosix.lastIndexOf("/");
		paperPosix = idx >= 0 ? asPosix.slice(0, idx) : asPosix;
	} else {
		// A bare `@id` resolves to the note being edited, which is only the
		// paper's NOTES.md by convention. Any other document inside the paper
		// folder owns the same marks. PDF targets keep their own directory:
		// layout sidecars are read per PDF, not per paper.
		const trimmed = asPosix.replace(/\/+$/, "");
		paperPosix = paperDirFromPath(trimmed, paperFolders) ?? trimmed;
	}
	return useBackslash ? paperPosix.replace(/\//g, "\\") : paperPosix;
}

/** Absolute paper dir from the NOTES/markdown source file being edited. */
export function paperAbsFromSourceFile(
	sourceAbsPath: string | null | undefined,
	paperFolders?: string[] | null,
): string | null {
	if (!sourceAbsPath) return null;
	const path = sourceAbsPath.replace(/\\/g, "/");
	if (/\/NOTES\.md$/i.test(path)) {
		return path.replace(/\/NOTES\.md$/i, "");
	}
	return paperDirFromPath(path, paperFolders);
}
