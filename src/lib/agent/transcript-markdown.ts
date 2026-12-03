/**
 * Unified Markdown serializer & Vault note saver for Agent transcripts,
 * selected message batches, and floating AskPopover threads.
 */

import {
	agentReasoningFromParts,
	agentTextFromParts,
	type ChatLine,
} from "@/lib/agent/chat-state";
import { toVaultRelative } from "@/lib/core/path";
import type { PdfAskThread } from "@/lib/pdf/ask/types";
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

/** Format a floating AskPopover thread (PDF/selection quick chat) as Markdown. */
export function formatAskThreadAsMarkdown(
	thread: PdfAskThread,
	opts: {
		title?: string;
		paperTitle?: string | null;
		paperLink?: string | null;
		paperRelPath?: string | null;
		includeFrontmatter?: boolean;
	} = {},
): string {
	const title =
		opts.title?.trim() ||
		thread.messages
			.find((m) => m.role === "user")
			?.content.trim()
			.slice(0, 60) ||
		"Quick Chat Note";
	const out: string[] = [];
	const nowIso = new Date().toISOString();

	if (opts.includeFrontmatter) {
		const fm = [
			"---",
			`title: "${title.replace(/"/g, '\\"')}"`,
			`date: ${nowIso.slice(0, 10)}`,
			"source: agentero-quick-chat",
		];
		if (opts.paperTitle) {
			fm.push(`paper: "${opts.paperTitle.replace(/"/g, '\\"')}"`);
		}
		if (thread.anchor.page > 0) {
			fm.push(`page: ${thread.anchor.page}`);
		}
		fm.push("---");
		out.push(fm.join("\n"));
	}

	out.push(`# ${title}`);

	const refParts: string[] = [];
	if (opts.paperRelPath) {
		const linkTarget = opts.paperRelPath.replace(/\.md$/i, "");
		refParts.push(
			opts.paperTitle
				? `[[${linkTarget}|${opts.paperTitle}]]`
				: `[[${linkTarget}]]`,
		);
	} else if (opts.paperTitle) {
		refParts.push(opts.paperTitle);
	}
	if (thread.anchor.page > 0) {
		refParts.push(`p.${thread.anchor.page}`);
	}
	if (opts.paperLink) {
		refParts.push(opts.paperLink);
	}
	if (refParts.length > 0) {
		out.push(`> Source: ${refParts.join(" · ")}`);
	}

	const quote = thread.anchor.quote?.trim();
	if (quote) {
		const quoted = quote
			.split("\n")
			.map((line) => `> ${line}`)
			.join("\n");
		out.push(quoted);
	}

	const turns = thread.messages
		.filter((m) => m.content.trim().length > 0)
		.map((m) =>
			m.role === "user"
				? `### Question\n\n${m.content.trim()}`
				: `### Answer\n\n${m.content.trim()}`,
		);
	if (turns.length > 0) {
		out.push(turns.join("\n\n"));
	}

	return `${out.join("\n\n")}\n`;
}

/** Build a compact transcript string for context-seeded fork or cross-agent handoff. */
export function formatResumeHandoffTranscript(
	lines: ChatLine[],
	maxChars = 24000,
): string {
	const chunks: string[] = [];
	for (const line of lines) {
		if (line.kind === "user" && line.text.trim()) {
			chunks.push(`User:\n${line.text.trim()}`);
		} else if (line.kind === "agent") {
			const text = agentTextFromParts(line.parts).trim();
			if (text) chunks.push(`Assistant:\n${text}`);
		}
	}
	const joined = chunks.join("\n\n---\n\n");
	if (joined.length <= maxChars) return joined;
	return `...(earlier turns truncated)...\n\n${joined.slice(joined.length - maxChars)}`;
}

/** Sanitize a title into a filesystem-safe Markdown filename. */
export function buildNoteFileName(title: string, now = new Date()): string {
	const datePrefix = now.toISOString().slice(0, 10);
	const clean = title
		.trim()
		.replace(/[\\/:*?"<>|#^[\]]+/g, " ")
		.replace(/\s+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 64);
	const base = clean || "agent-note";
	return `${datePrefix}-${base}.md`;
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
	if (mode === "append" && params.existingRelPath) {
		const absPath = joinVaultPath(vaultPath, params.existingRelPath);
		let existing = "";
		try {
			existing = await readVaultFile(absPath);
		} catch {
			existing = "";
		}
		const separator = existing.trim().length > 0 ? "\n\n---\n\n" : "";
		const heading = params.appendHeading?.trim()
			? `## ${params.appendHeading.trim()}\n\n`
			: "";
		const stripped = content.replace(/^---[\s\S]*?---\n+/, "").trim();
		const next = `${existing.trimEnd()}${separator}${heading}${stripped}\n`;
		await writeVaultFile(absPath, next);
		void refreshTree(vaultPath);
		return { absPath, relPath: params.existingRelPath };
	}

	const folder = (params.folderRelPath ?? "notes").replace(/^\/+|\/+$/g, "");
	const rawName = (
		params.fileName?.trim() || buildNoteFileName("agent-note")
	).replace(/[\\/]+/g, "-");
	const baseName = rawName.toLowerCase().endsWith(".md")
		? rawName
		: `${rawName}.md`;
	const stem = baseName.slice(0, -3);

	let candidateRel = folder ? `${folder}/${baseName}` : baseName;
	let candidateAbs = joinVaultPath(vaultPath, candidateRel);
	let created = await createVaultFile(candidateAbs, content);
	for (let suffix = 2; !created && suffix <= 50; suffix += 1) {
		const nextName = `${stem}-${suffix}.md`;
		candidateRel = folder ? `${folder}/${nextName}` : nextName;
		candidateAbs = joinVaultPath(vaultPath, candidateRel);
		created = await createVaultFile(candidateAbs, content);
	}
	if (!created) {
		await writeVaultFile(candidateAbs, content);
	}
	void refreshTree(vaultPath);
	const relPath = toVaultRelative(vaultPath, candidateAbs) || candidateRel;
	return { absPath: candidateAbs, relPath };
}
