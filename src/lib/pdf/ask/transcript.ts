import type { PdfAskThread } from "@/lib/pdf/ask/types";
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
