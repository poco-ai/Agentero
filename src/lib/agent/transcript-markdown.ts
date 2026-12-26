/**
 * Unified Markdown serializer & Vault note saver for Agent transcripts,
 * including selected message batches.
 */

import {
	agentReasoningFromParts,
	agentTextFromParts,
	type ChatLine,
} from "@/lib/agent/chat-state";
import { toVaultRelative } from "@/lib/core/path";
import { compareNaturalName } from "@/lib/core/sort";
import { joinVaultPath } from "@/lib/vault";
import { createVaultFile, readVaultFile, writeVaultFile } from "@/lib/vault/fs";
import { refreshTree } from "@/lib/vault/store";

export type TranscriptMarkdownOptions = {
	title?: string;
	agentName?: string;
	modelId?: string | null;
	paperTitle?: string | null;
	paperRelPath?: string | null;
	includeReasoning?: boolean;
	includeFrontmatter?: boolean;
	selectedIds?: ReadonlySet<string> | null;
};

/** Format a single chat line into clean Markdown. */
export function formatChatLineMarkdown(
	line: ChatLine,
	opts?: { includeReasoning?: boolean },
): string {
	if (line.kind === "user") {
		const text = line.text.trim();
		return text ? `### User\n\n${text}` : "";
	}
	if (line.kind === "agent") {
		const sections: string[] = [];
		const reasoning = opts?.includeReasoning
			? agentReasoningFromParts(line.parts).trim()
			: "";
		if (reasoning) {
			sections.push(
				`<details>\n<summary>Reasoning</summary>\n\n${reasoning}\n\n</details>`,
			);
		}
		const body = agentTextFromParts(line.parts).trim();
		if (body) sections.push(body);
		if (line.sources?.length) {
			sections.push(
				`> Sources: ${line.sources.map((src) => `\`${src}\``).join(", ")}`,
			);
		}
		if (!sections.length) return "";
		return `### Assistant\n\n${sections.join("\n\n")}`;
	}
	return "";
}

/** Format a conversation (or selected subset) as a clean Markdown document. */
export function formatTranscriptAsMarkdown(
	lines: ChatLine[],
	opts: TranscriptMarkdownOptions = {},
): string {
	const filtered = opts.selectedIds
		? lines.filter((line) => opts.selectedIds?.has(line.id))
		: lines;
	const blocks = filtered
		.map((line) =>
			formatChatLineMarkdown(line, {
				includeReasoning: opts.includeReasoning,
			}),
		)
		.filter(Boolean);

	const out: string[] = [];
	const nowIso = new Date().toISOString();
	const title = opts.title?.trim() || "Agent Conversation";

	if (opts.includeFrontmatter) {
		const fm: string[] = ["---"];
		fm.push(`title: "${title.replace(/"/g, '\\"')}"`);
		fm.push(`date: ${nowIso.slice(0, 10)}`);
		fm.push("source: agentero-agent");
		if (opts.agentName) {
			fm.push(`agent: "${opts.agentName.replace(/"/g, '\\"')}"`);
		}
		if (opts.modelId) {
			fm.push(`model: "${opts.modelId.replace(/"/g, '\\"')}"`);
		}
		if (opts.paperTitle) {
			fm.push(`paper: "${opts.paperTitle.replace(/"/g, '\\"')}"`);
		}
		fm.push("---");
		out.push(fm.join("\n"));
	}

	out.push(`# ${title}`);

	const metaParts: string[] = [nowIso.slice(0, 16).replace("T", " ")];
	if (opts.agentName) metaParts.push(opts.agentName);
	if (opts.modelId) metaParts.push(opts.modelId);
	if (opts.paperRelPath) {
		const target = opts.paperRelPath.replace(/\.md$/i, "");
		metaParts.push(
			opts.paperTitle ? `[[${target}|${opts.paperTitle}]]` : `[[${target}]]`,
		);
	} else if (opts.paperTitle) {
		metaParts.push(opts.paperTitle);
	}
	out.push(`> ${metaParts.join(" · ")}`);

	if (blocks.length > 0) {
		out.push(blocks.join("\n\n---\n\n"));
	}

	return `${out.join("\n\n")}\n`;
}

const PAPER_INTERNAL_NON_NOTE_DIR_RE =
	/^papers\/.+\/(?:source|assets|marks|translations)(?:\/|$)/i;
const PAPER_BODY_MD_RE = /^papers\/.+\/paper\.md$/i;
const FRONTMATTER_BLOCK_RE = /^---\r?\n[\s\S]*?\r?\n---\r?\n+/;
const LEADING_H1_RE = /^# +[^\r\n]+(?:\r?\n+|$)/;

function normalizeRelPath(relPath: string): string {
	return relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

function formatLocalDate(now: Date): string {
	const year = String(now.getFullYear());
	const month = String(now.getMonth() + 1).padStart(2, "0");
	const day = String(now.getDate()).padStart(2, "0");
	return `${year}-${month}-${day}`;
}

/** True for dotfiles/dot-directories (e.g. `.agents/`) or derived paper internals. */
export function isHiddenOrInternalVaultPath(relPath: string): boolean {
	const rel = normalizeRelPath(relPath);
	if (!rel) return false;
	if (rel.split("/").some((segment) => segment.startsWith("."))) return true;
	return PAPER_INTERNAL_NON_NOTE_DIR_RE.test(rel);
}

/** Sanitize a title into a filesystem-safe Markdown filename using local date. */
export function buildNoteFileName(title: string, now = new Date()): string {
	const datePrefix = formatLocalDate(now);
	const clean = title
		.trim()
		.replace(/[\\/:*?"<>|#^[\]]+/g, " ")
		.replace(/\s+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 64);
	const base = clean || "agent-note";
	return `${datePrefix}-${base}.md`;
}

/**
 * Normalize a user-entered note filename to end with `.md`.
 * Returns `null` when empty, only separators/dots, or a bare `.md` extension.
 */
export function normalizeNoteFileName(raw: string): string | null {
	const cleaned = raw
		.trim()
		.replace(/[\\/]+/g, "-")
		.trim();
	if (!cleaned || cleaned === "." || cleaned === "..") return null;
	const withoutExt = cleaned.replace(/\.(?:md|mdx|markdown)$/i, "").trim();
	if (!withoutExt || withoutExt === "." || withoutExt === "..") return null;
	if (/^[-.\s]+$/.test(withoutExt)) return null;
	return /\.(?:md|mdx|markdown)$/i.test(cleaned) ? cleaned : `${cleaned}.md`;
}

/** Preview vault-relative path for a new note, or `null` when the filename is invalid. */
export function resolveNewNoteRelPath(
	folderRelPath: string,
	fileName: string,
): string | null {
	const normalizedName = normalizeNoteFileName(fileName);
	if (!normalizedName) return null;
	const folder = normalizeRelPath(folderRelPath);
	return folder ? `${folder}/${normalizedName}` : normalizedName;
}

function noteSortRank(rel: string): number {
	const lower = rel.toLowerCase();
	if (lower.startsWith("notes/")) return 0;
	if (lower.startsWith("papers/")) return 2;
	return 1;
}

/**
 * Keep only user-writable notes for "Append to note":
 * drops dot-directories (`.agents/`, `.agentero/`, ...), root `AGENTS.md`,
 * paper internal buckets (`source/`, `assets/`, `marks/`, `translations/`),
 * and derived `papers/.../PAPER.md`.
 */
export function filterAppendableNotes(mdFiles: readonly string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of mdFiles) {
		const rel = normalizeRelPath(raw);
		if (!rel || seen.has(rel)) continue;
		if (isHiddenOrInternalVaultPath(rel)) continue;
		if (rel.toLowerCase() === "agents.md") continue;
		if (PAPER_BODY_MD_RE.test(rel)) continue;
		seen.add(rel);
		out.push(rel);
	}
	return out.sort((a, b) => {
		const rankDiff = noteSortRank(a) - noteSortRank(b);
		return rankDiff !== 0 ? rankDiff : compareNaturalName(a, b);
	});
}

/** Filter and rank appendable notes by filename, optional paper title, and path. */
export function filterAndRankNotes(
	notes: readonly string[],
	query: string,
	paperTitlesByDir?: ReadonlyMap<string, string>,
): string[] {
	const q = query.trim().toLowerCase();
	if (!q) return [...notes];
	const scored: { rel: string; score: number; index: number }[] = [];
	for (let i = 0; i < notes.length; i += 1) {
		const rel = notes[i];
		const lowerRel = rel.toLowerCase();
		const slash = lowerRel.lastIndexOf("/");
		const base = slash >= 0 ? lowerRel.slice(slash + 1) : lowerRel;
		const stem = base.replace(/\.(?:md|mdx|markdown)$/i, "");
		const paperDir =
			slash >= 0 && base === "notes.md" && lowerRel.startsWith("papers/")
				? rel.slice(0, slash)
				: null;
		const paperTitle = paperDir
			? paperTitlesByDir?.get(paperDir)?.toLowerCase()
			: undefined;

		let score = -1;
		if (stem === q || base === q) score = 0;
		else if (stem.startsWith(q)) score = 1;
		else if (stem.includes(q)) score = 2;
		else if (paperTitle?.includes(q)) score = 3;
		else if (lowerRel.includes(q)) score = 4;

		if (score >= 0) scored.push({ rel, score, index: i });
	}
	scored.sort((a, b) => a.score - b.score || a.index - b.index);
	return scored.map((entry) => entry.rel);
}

function folderSortRank(rel: string): number {
	const lower = rel.toLowerCase();
	if (lower === "notes") return 0;
	if (lower.startsWith("notes/")) return 1;
	if (lower === "") return 2;
	if (lower.startsWith("papers/")) return 4;
	return 3;
}

/**
 * Valid save target folders for "New note":
 * always includes `notes` and vault root `""`, excludes dot-directories,
 * derived paper internals, and the bare `papers` container folder.
 */
export function filterNoteFolders(dirPaths: readonly string[]): string[] {
	const seen = new Set<string>(["notes", ""]);
	for (const raw of dirPaths) {
		const rel = normalizeRelPath(raw);
		if (!rel || seen.has(rel)) continue;
		if (isHiddenOrInternalVaultPath(rel)) continue;
		if (rel.toLowerCase() === "papers") continue;
		seen.add(rel);
	}
	return [...seen].sort((a, b) => {
		const rankDiff = folderSortRank(a) - folderSortRank(b);
		return rankDiff !== 0 ? rankDiff : compareNaturalName(a, b);
	});
}

/** Default target folder for new notes (`notes` whenever available). */
export function defaultNoteFolder(folders: readonly string[]): string {
	if (folders.includes("notes")) return "notes";
	const userFolder = folders.find(
		(dir) =>
			dir &&
			!isHiddenOrInternalVaultPath(dir) &&
			dir.toLowerCase() !== "papers" &&
			!dir.toLowerCase().startsWith("papers/"),
	);
	return userFolder ?? "notes";
}

/** Prepare Markdown body for appending under an optional `## heading`. */
export function prepareAppendBody(
	content: string,
	appendHeading?: string,
): string {
	let body = content.replace(FRONTMATTER_BLOCK_RE, "").trim();
	if (appendHeading?.trim() && LEADING_H1_RE.test(body)) {
		body = body.replace(LEADING_H1_RE, "").trim();
	}
	return body;
}

export type SaveNoteParams = {
	vaultPath: string;
	mode: "new" | "append";
	/** Relative folder inside the Vault (default `"notes"`). */
	folderRelPath?: string;
	/** File name for `mode === "new"` (ensures `.md`). */
	fileName?: string;
	/** Vault-relative `.md` path for `mode === "append"`. */
	existingRelPath?: string;
	/** Markdown body to write or append. */
	content: string;
	/** Optional section heading when appending to an existing note. */
	appendHeading?: string;
};

export type SaveNoteResult = {
	absPath: string;
	relPath: string;
};

/** Persist Markdown as a new Vault note or append to an existing note. */
export async function saveMarkdownToVaultNote(
	params: SaveNoteParams,
): Promise<SaveNoteResult> {
	const { vaultPath, mode, content } = params;
	if (mode === "append") {
		const relPath = params.existingRelPath
			? normalizeRelPath(params.existingRelPath)
			: "";
		if (!relPath) {
			throw new Error("Missing target note path");
		}
		const absPath = joinVaultPath(vaultPath, relPath);
		let existing = "";
		try {
			existing = await readVaultFile(absPath);
		} catch {
			existing = "";
		}
		const separator = existing.trim().length > 0 ? "\n\n---\n\n" : "";
		const trimmedHeading = params.appendHeading?.trim() ?? "";
		const heading = trimmedHeading ? `## ${trimmedHeading}\n\n` : "";
		const body = prepareAppendBody(content, trimmedHeading);
		const next = `${existing.trimEnd()}${separator}${heading}${body}\n`;
		await writeVaultFile(absPath, next);
		void refreshTree(vaultPath);
		return { absPath, relPath };
	}

	const folder = normalizeRelPath(params.folderRelPath ?? "notes");
	const baseName =
		normalizeNoteFileName(params.fileName ?? "") ??
		buildNoteFileName("agent-note");
	const stem = baseName.replace(/\.(?:md|mdx|markdown)$/i, "");
	const extMatch = baseName.match(/\.(?:md|mdx|markdown)$/i);
	const ext = extMatch ? extMatch[0] : ".md";

	let candidateRel = folder ? `${folder}/${baseName}` : baseName;
	let candidateAbs = joinVaultPath(vaultPath, candidateRel);
	let created = await createVaultFile(candidateAbs, content);
	for (let suffix = 2; !created && suffix <= 50; suffix += 1) {
		const nextName = `${stem}-${suffix}${ext}`;
		candidateRel = folder ? `${folder}/${nextName}` : nextName;
		candidateAbs = joinVaultPath(vaultPath, candidateRel);
		created = await createVaultFile(candidateAbs, content);
	}
	if (!created) {
		throw new Error(`A note named "${baseName}" already exists`);
	}
	void refreshTree(vaultPath);
	const relPath = toVaultRelative(vaultPath, candidateAbs) || candidateRel;
	return { absPath: candidateAbs, relPath };
}
