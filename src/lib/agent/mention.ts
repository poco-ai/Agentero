/**
 * Composer `@` mention candidates: Vault directories (incl. papers) and files.
 * Empty query surfaces recent paths and shallow tree hints; typed query filters by path.
 */

import { plainTriggerSuffix } from "@/lib/agent/composer-inline-tokens";
import type { ComposerStateStorage } from "@/lib/agent/composer-state";
import { normalizeContextPath } from "@/lib/agent/context-path-icon";
import { isPlazaMentionPath } from "@/lib/agent/plaza-mention";
import { basenameOf, dirnameOf } from "@/lib/core/path";
import { readJsonStorage, writeJsonStorage } from "@/lib/platform/storage";
import { STORAGE_KEYS } from "@/lib/platform/storage-registry";

const RECENT_PREFIX = STORAGE_KEYS.agentRecentMentionsPrefix;
const RECENT_LIMIT = 12;
const DEFAULT_MENU_LIMIT = 8;

export type { ComposerStateStorage };

function normPath(path: string): string {
	return normalizeContextPath(path);
}

/** Path segment depth (`papers/a/b` → 3). */
export function mentionPathDepth(path: string): number {
	const n = normPath(path);
	if (!n) return 0;
	return n.split("/").filter(Boolean).length;
}

export function isUnderPaperPath(
	path: string,
	paperPaths: ReadonlySet<string> | Iterable<string>,
): boolean {
	const n = normPath(path);
	if (!n) return false;
	const set =
		paperPaths instanceof Set
			? paperPaths
			: new Set([...paperPaths].map(normPath).filter(Boolean));
	// Walk the path's ancestors instead of scanning every paper per file.
	for (let parent = n; parent; parent = dirnameOf(parent)) {
		if (set.has(parent)) return true;
	}
	return false;
}

/**
 * Build unique Vault-relative mention targets:
 * - paper folders (preferred unit under papers/)
 * - other directories (org folders, notes/, …)
 * - files outside paper folders, plus paper-root files other than
 *   NOTES.md / PAPER.md (e.g. explainer.html); files inside paper
 *   subdirectories (source/, translations/, …) stay excluded
 */
export function buildMentionCandidatePaths(options: {
	filePaths?: readonly string[] | null;
	directoryPaths?: readonly string[] | null;
	paperPaths?: readonly string[] | null;
}): string[] {
	const papers = new Set(
		(options.paperPaths ?? []).map(normPath).filter(Boolean),
	);
	const out: string[] = [];
	const seen = new Set<string>();

	const push = (raw: string) => {
		const p = normPath(raw);
		if (!p || seen.has(p)) return;
		seen.add(p);
		out.push(p);
	};

	for (const p of papers) push(p);

	for (const raw of options.directoryPaths ?? []) {
		const p = normPath(raw);
		if (!p) continue;
		// Skip dirs nested inside a paper (source/, assets/, …)
		if (isUnderPaperPath(p, papers) && !papers.has(p)) continue;
		push(p);
	}

	for (const raw of options.filePaths ?? []) {
		const p = normPath(raw);
		if (!p) continue;
		if (isUnderPaperPath(p, papers)) {
			const paper = paperOwnerOf(p, papers);
			// Paper subdirectories are internal resources (source/, translations/,
			// images/, …): keep both the folders and their files out of @.
			if (!paper || p.slice(paper.length + 1).includes("/")) continue;
			const base = basenameOf(p).toLowerCase();
			// Prefer attaching the paper unit over its canonical notes.
			if (base === "notes.md" || base === "paper.md") continue;
		}
		push(p);
	}

	return out;
}

function paperOwnerOf(
	path: string,
	papers: ReadonlySet<string>,
): string | null {
	for (let parent = dirnameOf(path); parent; parent = dirnameOf(parent)) {
		if (papers.has(parent)) return parent;
	}
	return null;
}

/** Display label for a mention candidate: paper folders keep paper labels, other files/dirs show their basename. */
export function mentionCandidateLabel(
	path: string,
	paperPaths: ReadonlySet<string> | null | undefined,
	labelForPath: (path: string) => string,
): string {
	const norm = normPath(path);
	if (norm && paperPaths?.has(norm)) {
		return labelForPath(path).trim() || norm;
	}
	return basenameOf(norm) || labelForPath(path).trim() || path;
}

/**
 * PDF basenames keyed by their paper folder.
 *
 * `@` still attaches the paper directory; the PDF name is only a search
 * alias, so users can find `papers/…/attention.pdf` by its local filename.
 * PDFs nested in `source/` or `assets/` are not paper documents.
 */
export function paperPdfSearchAliases(options: {
	paperPaths?: readonly string[] | null;
	pdfPaths?: readonly string[] | null;
}): Map<string, string> {
	const papers = new Set(
		(options.paperPaths ?? []).map(normPath).filter(Boolean),
	);
	const namesByPaper = new Map<string, string[]>();
	for (const raw of options.pdfPaths ?? []) {
		const pdf = normPath(raw);
		if (!pdf) continue;
		const paper = dirnameOf(pdf);
		if (!papers.has(paper)) continue;
		const name = basenameOf(pdf);
		if (!name) continue;
		const names = namesByPaper.get(paper) ?? [];
		if (!names.includes(name)) names.push(name);
		namesByPaper.set(paper, names);
	}
	const aliases = new Map<string, string>();
	for (const [paper, names] of namesByPaper) {
		if (names.length) aliases.set(paper, names.join(" "));
	}
	return aliases;
}

function pathMatchesQuery(path: string, query: string): boolean {
	if (!query) return true;
	const p = normPath(path).toLocaleLowerCase();
	const q = query.replace(/\\/g, "/").toLocaleLowerCase().replace(/^\/+/, "");
	if (!q) return true;
	if (p.includes(q)) return true;
	const base = p.split("/").pop() ?? p;
	return base.includes(q);
}

/** Parent vault-relative path (`papers/org/a` → `papers/org`; `papers` → null). */
export function mentionParentPath(
	path: string | null | undefined,
): string | null {
	const n = normPath(path ?? "");
	if (!n) return null;
	const idx = n.lastIndexOf("/");
	if (idx <= 0) return null;
	return n.slice(0, idx) || null;
}

/**
 * Direct children of `parent` among candidates (and intermediate segments).
 * `parent` null/empty → vault root (first path segment only).
 */
export function listMentionChildren(
	parent: string | null | undefined,
	candidates: readonly string[],
): string[] {
	const root = parent ? normPath(parent) : "";
	const prefix = root ? `${root}/` : "";
	const seen = new Set<string>();
	const out: string[] = [];

	for (const raw of candidates) {
		const p = normPath(raw);
		if (!p) continue;
		if (root) {
			if (p === root || !p.startsWith(prefix)) continue;
			const rest = p.slice(prefix.length);
			const slash = rest.indexOf("/");
			const childRel = slash === -1 ? rest : rest.slice(0, slash);
			if (!childRel) continue;
			const child = `${root}/${childRel}`;
			if (seen.has(child)) continue;
			seen.add(child);
			out.push(child);
		} else {
			const first = p.split("/").filter(Boolean)[0];
			if (!first || seen.has(first)) continue;
			seen.add(first);
			out.push(first);
		}
	}

	return out.sort((a, b) =>
		a.localeCompare(b, undefined, { sensitivity: "base" }),
	);
}

/** A directory may not have loaded its children yet. Papers remain atomic. */
export function isMentionFolder(
	path: string,
	directories: ReadonlySet<string>,
	papers: ReadonlySet<string>,
): boolean {
	return directories.has(path) && !papers.has(path);
}

export type MentionTrigger = {
	start: number;
	end: number;
	browseRoot: string | null;
	query: string;
};

/** Find the trigger immediately before a collapsed, serialized editor caret. */
export function findMentionTrigger(
	text: string,
	caret: number | null,
	directories: ReadonlySet<string>,
	papers: ReadonlySet<string>,
): MentionTrigger | null {
	if (caret == null || caret < 1 || caret > text.length) return null;
	const prefix = plainTriggerSuffix(text.slice(0, caret));
	// An inline chip is a boundary just like whitespace or the start of the draft.
	const match = prefix.match(/(?:^|\s|\uFFFC)@([^@＠\r\n\uFFFC]*)$/u);
	if (!match) return null;
	const raw = match[1].replace(/\\/g, "/");
	const slash = raw.lastIndexOf("/");
	const parent = raw.slice(0, slash);
	const browseRoot =
		slash > 0 && isMentionFolder(parent, directories, papers) ? parent : null;
	// A completed directory can contain spaces. Ordinary prose after the
	// query must still end completion.
	const query = browseRoot ? raw.slice(slash + 1) : raw;
	if (/\s/.test(query)) return null;
	return { start: caret - raw.length - 1, end: caret, browseRoot, query };
}

export function replaceMentionTrigger(
	text: string,
	trigger: MentionTrigger,
	replacement: string,
) {
	return {
		text: text.slice(0, trigger.start) + replacement + text.slice(trigger.end),
		caret: trigger.start + replacement.length,
	};
}

/**
 * Rank and slice mention candidates for the composer menu.
 * Empty query → recents first, then shallow tree (depth ≤ 2), then the rest.
 * Non-empty query → path substring match; recents boosted.
 * When `browseRoot` is set → list that folder's **direct children** (drill-down).
 */
export function filterMentionOptions(options: {
	candidates: readonly string[];
	query: string;
	exclude?: readonly string[];
	recent?: readonly string[];
	/** Extra searchable labels keyed by path (paper titles, …). */
	labelsByPath?: ReadonlyMap<string, string> | null;
	/**
	 * When set, show only direct children of this directory (in-folder browse).
	 * Ignores shallow/recent ranking.
	 */
	browseRoot?: string | null;
	/** Paths always eligible (even with an empty query), e.g. collections. */
	pinned?: readonly string[] | null;
	limit?: number;
}): string[] {
	const limit = options.limit ?? DEFAULT_MENU_LIMIT;
	const exclude = new Set(
		(options.exclude ?? []).map(normPath).filter(Boolean),
	);
	const recent = (options.recent ?? []).map(normPath).filter(Boolean);
	const recentRank = new Map(recent.map((p, i) => [p, i]));
	const pinned = new Set((options.pinned ?? []).map(normPath).filter(Boolean));
	const query = (options.query ?? "").trim();
	const labels = options.labelsByPath;
	const browseRoot = options.browseRoot ? normPath(options.browseRoot) : null;

	const matchesExtra = (path: string): boolean => {
		if (!query || !labels) return false;
		const label = labels.get(path)?.toLocaleLowerCase();
		if (!label) return false;
		return label.includes(query.toLocaleLowerCase());
	};

	// Drill-down: list children of the browsed folder only.
	if (browseRoot) {
		const children = listMentionChildren(browseRoot, options.candidates)
			.filter((p) => !exclude.has(p))
			.filter(
				(p) =>
					!query || pathMatchesQuery(basenameOf(p), query) || matchesExtra(p),
			);
		return children;
	}

	const pool = options.candidates
		.map(normPath)
		.filter((p) => p && !exclude.has(p))
		.filter((p) => {
			if (!isPlazaMentionPath(p)) return true;
			// Plaza entries are title-search targets: surface on typed queries
			// (label match below) or as recents, never in the empty-query
			// shallow tree or folder drill-downs. Pinned collections (the
			// whole arXiv Daily list) stay visible even at an empty query.
			return Boolean(query) || recentRank.has(p) || pinned.has(p);
		})
		.filter((p) => !query || pathMatchesQuery(p, query) || matchesExtra(p));

	if (pool.length === 0) return [];

	const score = (path: string): number => {
		const r = recentRank.get(path);
		const recentBoost =
			r !== undefined ? (query ? RECENT_LIMIT : 1_000_000) - r : 0;
		if (!query) {
			const depth = mentionPathDepth(path);
			// Prefer recents, then shallow tree, then deeper paths
			const depthScore =
				depth <= 2 ? 10_000 - depth : 100 - Math.min(depth, 50);
			return recentBoost + depthScore;
		}
		const p = path.toLocaleLowerCase();
		const q = query.toLocaleLowerCase();
		const base = p.split("/").pop() ?? p;
		let matchScore = 0;
		if (base === q) matchScore += 700;
		else if (base.startsWith(q)) matchScore += 500;
		else if (base.includes(q)) matchScore += 300;
		else if (p.includes(q)) matchScore += 100;
		if (matchesExtra(path)) matchScore += 200;
		return recentBoost + matchScore;
	};

	const ranked = pool.sort((a, b) => {
		const d = score(b) - score(a);
		if (d !== 0) return d;
		return a.localeCompare(b, undefined, { sensitivity: "base" });
	});
	// The unfiltered menu doubles as a folder browser. Keep root items
	// reachable even when the first page is filled by recent references.
	if (!query && options.limit == null) {
		return ranked.filter(
			(path, index) => index < limit || !path.includes("/") || pinned.has(path),
		);
	}
	return ranked.slice(0, limit);
}

function recentStorageKey(vaultPath: string): string {
	return `${RECENT_PREFIX}:${encodeURIComponent(vaultPath)}`;
}

export function loadRecentMentionPaths(
	storage: ComposerStateStorage | null | undefined,
	vaultPath: string | null,
): string[] {
	if (!storage || !vaultPath) return [];
	const parsed = readJsonStorage<unknown>(
		recentStorageKey(vaultPath),
		null,
		storage,
	);
	if (!Array.isArray(parsed)) return [];
	return [
		...new Set(
			parsed
				.filter((item): item is string => typeof item === "string")
				.map(normPath)
				.filter(Boolean),
		),
	].slice(0, RECENT_LIMIT);
}

export function pushRecentMentionPath(
	storage: ComposerStateStorage | null | undefined,
	vaultPath: string | null,
	path: string,
): string[] {
	if (!storage || !vaultPath) return [];
	const next = normPath(path);
	if (!next) return loadRecentMentionPaths(storage, vaultPath);
	const prev = loadRecentMentionPaths(storage, vaultPath).filter(
		(p) => p !== next,
	);
	const updated = [next, ...prev].slice(0, RECENT_LIMIT);
	// best-effort
	writeJsonStorage(recentStorageKey(vaultPath), updated, storage);
	return updated;
}
