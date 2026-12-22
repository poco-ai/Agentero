import type { PaperTreeLabelMode } from "@/lib/settings/paper-tree-modes";
/** Compact author list for tree rows (1–2 names, else first + et al.). */
export function formatAuthorsShort(
	authors: string[] | undefined | null,
): string {
	if (!authors?.length) return "";
	const clean = authors.map((a) => a.trim()).filter(Boolean);
	if (clean.length === 0) return "";
	if (clean.length === 1) return clean[0] ?? "";
	if (clean.length === 2) return `${clean[0]}, ${clean[1]}`;
	return `${clean[0]} et al.`;
}

/**
 * Display label for a paper folder in the file tree.
 * Falls back to `folderName` when catalog metadata / title is missing.
 */
export function formatPaperTreeLabel(
	mode: PaperTreeLabelMode,
	meta:
		| { title?: string; authors?: string[]; year?: number | null }
		| null
		| undefined,
	folderName: string,
): string {
	const folder = folderName.trim() || folderName;
	if (mode === "folder" || !meta) return folder;

	const title = (meta.title ?? "").trim();
	const authors = formatAuthorsShort(meta.authors);
	const year =
		typeof meta.year === "number" && Number.isFinite(meta.year)
			? String(meta.year)
			: "";

	if (mode === "title") {
		return title || folder;
	}

	if (mode === "title-author") {
		if (title && authors) return `${title} · ${authors}`;
		return title || authors || folder;
	}

	// author-year-title — e.g. "Vaswani et al. (2017) · Attention Is All You Need"
	const headParts: string[] = [];
	if (authors) headParts.push(authors);
	if (year) headParts.push(`(${year})`);
	const head = headParts.join(" ");
	if (head && title) return `${head} · ${title}`;
	return head || title || folder;
}
