import type { AnnotationTransferItem } from "@embedpdf/plugin-annotation";
import { marked } from "marked";
import type { ImportedReadingRecord_Serialize } from "@/generated/bindings";
import { splitFrontmatter } from "@/lib/markdown/frontmatter";
import { reviveAnnotationDates } from "@/lib/pdf/highlight/annotation-items";

export type AlphaXivNotesSummary = {
	added: number;
	existing: number;
	excerpts: number;
};

const SECTION = "AlphaXiv";

function appendAlphaXivNotes(current: string, blocks: string[]): string {
	if (!blocks.length) return current;
	const { frontmatter, body } = splitFrontmatter(current);
	const normalized = body.replace(/\r\n?/g, "\n");
	let offset = 0;
	let section = false;
	for (const token of marked.lexer(normalized)) {
		if (token.type === "heading" && token.depth <= 2) {
			if (section) break;
			section = token.depth === 2 && token.text === SECTION;
		}
		offset += token.raw.length;
	}
	const insertAt = section ? diskOffsetForMarkdown(body, offset) : body.length;
	const prefix = body.slice(0, insertAt);
	const suffix = body.slice(insertAt);
	const newline = current.includes("\r\n") ? "\r\n" : "\n";
	const gap =
		!prefix || /\n[ \t\r]*\n$/.test(prefix)
			? ""
			: prefix.endsWith("\n")
				? newline
				: newline.repeat(2);
	const added = `${section ? "" : `## ${SECTION}\n\n`}${blocks.join("\n\n")}\n${suffix ? "\n" : ""}`;
	const frontmatterGap =
		frontmatter && !frontmatter.endsWith("\n") ? newline : "";
	return `${frontmatter}${frontmatterGap}${prefix}${gap}${added.replace(/\r?\n/g, newline)}${suffix}`;
}

function diskOffsetForMarkdown(body: string, offset: number): number {
	let diskOffset = offset;
	for (const match of body.matchAll(/\r\n/g)) {
		if (match.index >= diskOffset) break;
		diskOffset += 1;
	}
	return diskOffset;
}

function annotationsFor(
	record: ImportedReadingRecord_Serialize,
): AnnotationTransferItem[] {
	return record.annotations.map((item) =>
		reviveAnnotationDates(item as unknown as AnnotationTransferItem),
	);
}

export function annotationSourceIds(
	items: AnnotationTransferItem[],
): Set<string> {
	return new Set(
		items.flatMap(({ annotation }) =>
			annotation.id?.startsWith("alphaxiv-")
				? [annotation.id.replace(/-\d+$/, "")]
				: [],
		),
	);
}

/** Resolve duplicates against both the latest notes text and saved PDF annotations. */
export function planAlphaXivNotes(
	current: string,
	records: readonly ImportedReadingRecord_Serialize[],
	arxivId: string,
	sourceIds: ReadonlySet<string>,
) {
	const summary: AlphaXivNotesSummary = { added: 0, existing: 0, excerpts: 0 };
	const incoming = new Map<string, AnnotationTransferItem[]>();
	const sourceUrl = `https://www.alphaxiv.org/abs/${arxivId}`;
	const blockIds = new Set(
		Array.from(
			current.matchAll(/\^(alphaxiv-[\da-z-]+)[ \t]*\r?$/gim),
			(match) => match[1],
		),
	);
	const blocks: string[] = [];
	for (const record of records) {
		if (blockIds.has(record.sourceId) || sourceIds.has(record.sourceId)) {
			summary.existing += 1;
			continue;
		}
		if (record.markdown !== null) {
			blockIds.add(record.sourceId);
			blocks.push(
				`${record.markdown.trim()}\n\n[AlphaXiv](${sourceUrl}) ^${record.sourceId}`,
			);
			if (record.excerpt) summary.excerpts += 1;
			else summary.added += 1;
		} else {
			const items = annotationsFor(record);
			incoming.set(record.sourceId, items);
		}
	}

	return { markdown: appendAlphaXivNotes(current, blocks), incoming, summary };
}
