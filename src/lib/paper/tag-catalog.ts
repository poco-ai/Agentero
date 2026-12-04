/**
 * Shared library-wide tag catalog, filtering, and toggle helpers.
 *
 * Used by both the library row/card tag picker submenu and the sidebar
 * Paper Info tag editor so candidate collection, color resolution, matching,
 * and hidden-tag preservation follow one consistent set of rules.
 */
import {
	coercePaperTags,
	editablePaperTags,
	isEditablePaperTag,
	normalizePaperTags,
	type PaperTag,
	type PaperTagInput,
} from "@/lib/paper/tags";
import type { PaperMetadata } from "@/lib/paper/types";
import type { TagColorId } from "@/lib/ui/tag-colors";

export type TagSuggestionResult = {
	matches: PaperTag[];
	exactMatch: PaperTag | null;
	canCreate: boolean;
	trimmedQuery: string;
};

type TagAggregate = {
	name: string;
	colorCounts: Map<TagColorId, number>;
};

function resolveCanonicalColor(
	counts: ReadonlyMap<TagColorId, number>,
): TagColorId | undefined {
	let bestColor: TagColorId | undefined;
	let bestCount = 0;
	for (const [color, count] of counts) {
		// Strictly greater preserves first-seen order on ties.
		if (count > bestCount) {
			bestColor = color;
			bestCount = count;
		}
	}
	return bestColor;
}

/**
 * Collect all editable tags across the entire library.
 *
 * Deduplicates case-insensitively (first-seen casing wins), picks the most
 * frequently used non-empty color for each tag (ties broken by first seen),
 * and sorts alphabetically by name.
 */
export function collectLibraryTags(
	papers: readonly Pick<PaperMetadata, "tags">[],
): PaperTag[] {
	const aggregates = new Map<string, TagAggregate>();
	for (const paper of papers) {
		for (const tag of editablePaperTags(coercePaperTags(paper.tags))) {
			const key = tag.name.toLocaleLowerCase();
			let entry = aggregates.get(key);
			if (!entry) {
				entry = { name: tag.name, colorCounts: new Map() };
				aggregates.set(key, entry);
			}
			if (tag.color) {
				entry.colorCounts.set(
					tag.color,
					(entry.colorCounts.get(tag.color) ?? 0) + 1,
				);
			}
		}
	}
	const out: PaperTag[] = [];
	for (const entry of aggregates.values()) {
		const color = resolveCanonicalColor(entry.colorCounts);
		out.push(color ? { name: entry.name, color } : { name: entry.name });
	}
	return out.sort((a, b) =>
		a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
	);
}

/**
 * Filter library tags for a search query, optionally excluding tags already
 * assigned to the current paper.
 */
export function filterTagSuggestions(
	catalogTags: readonly PaperTag[],
	query: string,
	options?: { exclude?: readonly PaperTagInput[] },
): TagSuggestionResult {
	const trimmedQuery = query.trim();
	const lower = trimmedQuery.toLocaleLowerCase();
	const excludedKeys = new Set(
		options?.exclude
			? editablePaperTags(options.exclude).map((t) =>
					t.name.toLocaleLowerCase(),
				)
			: [],
	);
	const exactMatch = lower
		? (catalogTags.find((tag) => tag.name.toLocaleLowerCase() === lower) ??
			null)
		: null;
	const matches = catalogTags.filter((tag) => {
		const key = tag.name.toLocaleLowerCase();
		if (excludedKeys.has(key)) return false;
		if (!lower) return true;
		return key.includes(lower);
	});
	const canCreate =
		Boolean(trimmedQuery) &&
		isEditablePaperTag({ name: trimmedQuery }) &&
		!exactMatch &&
		!excludedKeys.has(lower);
	return { matches, exactMatch, canCreate, trimmedQuery };
}

/** Whether the paper currently has an editable tag matching `name` (case-insensitive). */
export function paperHasTag(
	tags: readonly PaperTagInput[] | unknown,
	name: string,
): boolean {
	const lower = name.trim().toLocaleLowerCase();
	if (!lower) return false;
	return editablePaperTags(coercePaperTags(tags)).some(
		(tag) => tag.name.toLocaleLowerCase() === lower,
	);
}

/**
 * Resolve a typed tag name against the library catalog.
 *
 * When a case-insensitive match exists in `catalogTags`, returns that existing
 * tag (preserving original casing and library color). Otherwise builds a new
 * editable tag using `fallbackColor`.
 */
export function resolveTagForPaper(
	catalogTags: readonly PaperTag[],
	rawName: string,
	fallbackColor?: TagColorId | null,
): PaperTag | null {
	const trimmed = rawName.trim();
	if (!trimmed || !isEditablePaperTag({ name: trimmed })) return null;
	const lower = trimmed.toLocaleLowerCase();
	const existing = catalogTags.find(
		(tag) => tag.name.toLocaleLowerCase() === lower,
	);
	if (existing) {
		return existing.color
			? { name: existing.name, color: existing.color }
			: { name: existing.name };
	}
	return fallbackColor
		? { name: trimmed, color: fallbackColor }
		: { name: trimmed };
}

/**
 * Toggle a single editable tag on a paper while keeping all hidden /
 * non-editable tags untouched.
 */
export function togglePaperTag(
	currentTags: readonly PaperTagInput[] | unknown,
	tag: PaperTag,
): { nextTags: PaperTag[]; added: boolean } {
	const allTags = coercePaperTags(currentTags);
	const hidden = allTags.filter((entry) => !isEditablePaperTag(entry));
	const editable = allTags.filter((entry) => isEditablePaperTag(entry));
	const lower = tag.name.trim().toLocaleLowerCase();
	if (!lower || !isEditablePaperTag(tag)) {
		return { nextTags: allTags, added: false };
	}
	const exists = editable.some(
		(entry) => entry.name.toLocaleLowerCase() === lower,
	);
	if (exists) {
		const remaining = editable.filter(
			(entry) => entry.name.toLocaleLowerCase() !== lower,
		);
		return {
			nextTags: normalizePaperTags([...hidden, ...remaining]),
			added: false,
		};
	}
	const addedTag: PaperTag = tag.color
		? { name: tag.name.trim(), color: tag.color }
		: { name: tag.name.trim() };
	return {
		nextTags: normalizePaperTags([...hidden, ...editable, addedTag]),
		added: true,
	};
}
