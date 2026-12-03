import { dirnameOf, normalizeRelPath } from "@/lib/core/path";
import { tagName } from "@/lib/paper/tags";
import type { PaperMetadata } from "@/lib/paper/types";

export type LibraryFilters = {
	folder: string;
	tag: string;
	year: string;
	author: string;
	read: "" | "read" | "unread";
};

export const emptyLibraryFilters: LibraryFilters = {
	folder: "",
	tag: "",
	year: "",
	author: "",
	read: "",
};

// A paper's path names its own paper directory, not its library category.
function paperFolder(paper: PaperMetadata) {
	return dirnameOf(normalizeRelPath(paper.path || "")) || "papers";
}

export function libraryFilterOptions(papers: readonly PaperMetadata[]) {
	const folders = new Map<string, string>();
	const tags = new Set<string>();
	const years = new Set<number>();
	const authors = new Set<string>();
	for (const paper of papers) {
		const folder = paperFolder(paper);
		folders.set(folder.toLowerCase(), folder);
		for (const tag of paper.tags) {
			const name = tagName(tag);
			if (name) tags.add(name);
		}
		if (paper.year != null) years.add(paper.year);
		for (const author of paper.authors) {
			if (author) authors.add(author);
		}
	}
	const byName = (a: string, b: string) => a.localeCompare(b);
	return {
		folders: [...folders].sort((a, b) => byName(a[1], b[1])),
		tags: [...tags].sort(byName),
		years: [...years].sort((a, b) => b - a),
		authors: [...authors].sort(byName),
	};
}

export function filterLibraryPapers(
	papers: readonly PaperMetadata[],
	query: string,
	filters: LibraryFilters,
) {
	const search = query.trim().toLowerCase();
	return papers.filter(
		(paper) =>
			(!search ||
				`${paper.title} ${paper.authors.join(" ")}`
					.toLowerCase()
					.includes(search)) &&
			(!filters.folder ||
				paperFolder(paper).toLowerCase() === filters.folder) &&
			(!filters.tag ||
				paper.tags.some((tag) => tagName(tag) === filters.tag)) &&
			(!filters.year || String(paper.year) === filters.year) &&
			(!filters.author || paper.authors.includes(filters.author)) &&
			(!filters.read || (paper.is_read === true) === (filters.read === "read")),
	);
}
