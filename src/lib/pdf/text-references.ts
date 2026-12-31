/** Local text fallback for publishers without usable citation link annotations. */
import type { Rect } from "@embedpdf/models";
import { normalizeArxivId } from "@/lib/bibtex/scholar-url";
import type { Citation } from "@/lib/paper/refs";
import {
	type CrossrefLabel,
	extractCrossrefLabel,
} from "@/lib/pdf/crossref-resolve";
import {
	groupLineSegments,
	type LineSegment,
	type PageTextRect,
} from "@/lib/pdf/link-text";

export type AuthorYearRef = {
	author: string;
	year: string;
	secondAuthor?: string;
	authorForm?: "single" | "pair" | "etAl";
};

export type TextReference = {
	text: string;
	rect: Rect;
	numbers?: number[];
	authorYears?: AuthorYearRef[];
	label?: CrossrefLabel;
};

const DASH = "[-‐‑‒–—−]";
const NUMBER_GROUP = new RegExp(
	`^\\s*\\d+(?:\\s*${DASH}\\s*\\d+)?(?:\\s*,\\s*\\d+(?:\\s*${DASH}\\s*\\d+)?)*\\s*$`,
);
const YEAR = /\b(?:18|19|20)\d{2}[a-z]?\b/gu;

export function citationNumbers(text: string): number[] {
	const body = text.replace(/^[[［]|[\]］]$/g, "");
	if (!NUMBER_GROUP.test(body)) return [];
	const result = new Set<number>();
	for (const part of body.split(",")) {
		const bounds = part
			.trim()
			.split(new RegExp(`\\s*${DASH}\\s*`))
			.map(Number);
		const first = bounds[0],
			last = bounds[1] ?? first;
		if (!first || first > last || last - first > 30 || last > 9999) return [];
		for (let n = first; n <= last; n++) result.add(n);
	}
	return [...result];
}

function normalize(text: string): string {
	return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

const SURNAME_SOURCE =
	"[\\p{L}][\\p{L}'’‐–-]*(?:\\s+(?:de|van|von|der)\\s+[\\p{L}'’‐–-]+)?";
const FIRST_AUTHOR_RE = new RegExp(`^(${SURNAME_SOURCE})`, "u");
const SECOND_AUTHOR_RE = new RegExp(
	`(?:\\band\\b|&)\\s*(${SURNAME_SOURCE})`,
	"iu",
);

export function citationAuthors(text: string): AuthorYearRef[] {
	const result: AuthorYearRef[] = [];
	for (const part of text.replace(/^[（(]|[）)]$/g, "").split(";")) {
		const year = [...part.matchAll(YEAR)][0];
		if (!year) continue;
		const before = part.slice(0, year.index).trim();
		const first = before.match(FIRST_AUTHOR_RE);
		const author = first?.[1];
		if (!author) continue;
		const rest = before.slice(author.length).trim();
		if (/\bet\s+al\.?/i.test(rest)) {
			result.push({ author, year: year[0], authorForm: "etAl" });
			continue;
		}
		const second = rest.match(SECOND_AUTHOR_RE)?.[1];
		if (second) {
			result.push({
				author,
				secondAuthor: second,
				year: year[0],
				authorForm: "pair",
			});
			continue;
		}
		if (/^[,.\s]*$/.test(rest)) {
			result.push({ author, year: year[0], authorForm: "single" });
			continue;
		}
		result.push({ author, year: year[0] });
	}
	return result;
}

function surnameTokens(name: string): string[] {
	return normalize(name)
		.split(/[^\p{L}'’-]+/u)
		.filter(Boolean);
}

function matchesSurname(name: string | undefined, target: string): boolean {
	if (!name) return false;
	const tokens = surnameTokens(name);
	const expected = surnameTokens(target);
	if (!expected.length) return false;
	if (expected.length === 1) return tokens.includes(expected[0]);
	for (let i = 0; i <= tokens.length - expected.length; i++) {
		if (expected.every((tok, idx) => tokens[i + idx] === tok)) return true;
	}
	return false;
}

function inferAuthorCount(citation: Citation): number | null {
	const structuredCount = citation.metadata.authors?.length ?? 0;
	const raw = citation.raw ?? "";
	const stripped = raw.replace(/^\s*(?:\[\d+\]|\d+\.)\s*/, "");
	const yearMatch = [...stripped.matchAll(YEAR)][0];
	const authorSeg =
		yearMatch?.index != null
			? stripped.slice(0, yearMatch.index).trim()
			: (stripped.split(/[.(]/)[0]?.trim() ?? "");

	if (authorSeg) {
		if (/\bet\s+al\.?/i.test(authorSeg) || /\band\b|&/i.test(authorSeg)) {
			return Math.max(structuredCount, 2);
		}
		const commaCount = (authorSeg.match(/,/g) ?? []).length;
		// `Last, First.` has one comma; two or more commas indicate multiple authors.
		if (commaCount >= 2) return Math.max(structuredCount, 2);
	}
	if (structuredCount > 0) return structuredCount;
	if (authorSeg) return 1;
	return null;
}

/** Every candidate is retained when author/year alone cannot disambiguate. */
export function matchTextReference(
	reference: TextReference,
	citations: readonly Citation[],
): Citation[] {
	if (reference.numbers)
		return reference.numbers.flatMap((n) =>
			citations.filter(
				(c) =>
					c.display?.trim() === `[${n}]` ||
					c.id === `ref-${n}` ||
					c.id === `ref${n}`,
			),
		);
	return (reference.authorYears ?? []).flatMap(
		({ author, secondAuthor, authorForm, year }) =>
			citations.filter((c) => {
				const raw = c.raw ?? "";
				const years = [...raw.matchAll(YEAR)].map((m) => m[0]);
				if (
					String(c.metadata.year) !== year.replace(/[a-z]$/, "") &&
					!years.includes(year)
				)
					return false;
				if (/[a-z]$/.test(year) && years.length && !years.includes(year))
					return false;
				// Enrichment can prepend a consortium / organization to the authors.
				// The original bibliography's first author remains a valid identity;
				// arbitrary later coauthors do not establish an author-year citation.
				const names = [
					c.metadata.authors?.[0],
					raw.replace(/^\s*(?:\[\d+\]|\d+\.)\s*/, "").split(/[,.(]/)[0],
				];
				if (!names.some((name) => matchesSurname(name, author))) return false;
				const authorCount = inferAuthorCount(c);
				if (authorForm === "single" && authorCount != null && authorCount > 1)
					return false;
				if (
					(authorForm === "etAl" || authorForm === "pair") &&
					authorCount != null &&
					authorCount < 2
				)
					return false;
				if (authorForm === "pair" && secondAuthor) {
					const secondCandidate =
						c.metadata.authors?.[1] ??
						raw
							.replace(/^\s*(?:\[\d+\]|\d+\.)\s*/, "")
							.split(/\b(?:18|19|20)\d{2}\b/)[0];
					if (secondCandidate && !matchesSurname(secondCandidate, secondAuthor))
						return false;
				}
				return true;
			}),
	);
}

/** Column-local order; never concatenate the ends of neighbouring columns. */
export function referenceLines(rects: readonly PageTextRect[]): LineSegment[] {
	// PDFium may include a linked number in both the preceding text run and
	// its own shorter run. Keep the latter's actual hit geometry, trimming only
	// repeated suffixes whose boxes overlap on the same baseline.
	const unique = rects.map((run) => {
		const { origin, size } = run.rect;
		const right = origin.x + size.width;
		const duplicate = rects.find((other) => {
			const suffix = other.content.trim();
			const b = other.rect;
			const overlap =
				Math.min(origin.y + size.height, b.origin.y + b.size.height) -
				Math.max(origin.y, b.origin.y);
			return (
				other !== run &&
				suffix.length > 0 &&
				suffix.length <= 16 &&
				run.content.trimEnd().length > suffix.length &&
				run.content.trimEnd().endsWith(suffix) &&
				b.origin.x > origin.x &&
				b.origin.x <= right &&
				b.origin.x + b.size.width >= right &&
				b.origin.x >= right - b.size.width - 1 &&
				overlap >= Math.min(size.height, b.size.height) * 0.7 &&
				((b.origin.x < right &&
					(/^\s/u.test(other.content) ||
						right - b.origin.x >= b.size.width * 0.5)) ||
					(b.size.height < size.height * 0.9 &&
						run.content.endsWith(other.content)))
			);
		});
		if (!duplicate) return run;
		return {
			...run,
			content: run.content.trimEnd().slice(0, -duplicate.content.trim().length),
			rect: {
				origin,
				size: { ...size, width: duplicate.rect.origin.x - origin.x },
			},
		};
	});
	const lines = groupLineSegments(unique);
	const min = Math.min(...lines.map((l) => l.left)),
		max = Math.max(...lines.map((l) => l.right));
	const middle = (min + max) / 2;
	const twoColumns =
		lines.some((l) => l.left > middle) && lines.some((l) => l.right < middle);
	return lines.sort(
		(a, b) =>
			(twoColumns ? Number(a.left > middle) - Number(b.left > middle) : 0) ||
			a.coreTop - b.coreTop ||
			a.left - b.left,
	);
}

function lineText(line: LineSegment): string {
	return line.glyphs.map((g) => g.ch).join("");
}

function splitDelimitedSpans(
	raw: string,
	offset: number,
	delimiter: string,
	stripOuter: RegExp,
): { text: string; start: number; end: number }[] {
	const leadMatch = stripOuter.exec(raw);
	const bodyStart = leadMatch ? leadMatch[0].length : 0;
	let bodyEnd = raw.length;
	while (bodyEnd > bodyStart && /^[\s\]］)）]$/.test(raw[bodyEnd - 1] ?? "")) {
		bodyEnd--;
	}
	const body = raw.slice(bodyStart, bodyEnd);
	const parts: { text: string; start: number; end: number }[] = [];
	let cursor = 0;
	while (cursor <= body.length) {
		const sep = body.indexOf(delimiter, cursor);
		const segEnd = sep < 0 ? body.length : sep;
		let s = cursor;
		let e = segEnd;
		while (s < e && /\s/.test(body[s] ?? "")) s++;
		while (e > s && /\s/.test(body[e - 1] ?? "")) e--;
		if (e > s) {
			parts.push({
				text: body.slice(s, e),
				start: offset + bodyStart + s,
				end: offset + bodyStart + e,
			});
		}
		if (sep < 0) break;
		cursor = sep + 1;
	}
	return parts;
}

function pushSpanRefs(
	output: TextReference[],
	spans: readonly { line: LineSegment; start: number; end: number }[],
	fromIndex: number,
	toIndex: number,
	payload: Omit<TextReference, "rect">,
): void {
	for (const { line, start, end } of spans) {
		const from = Math.max(fromIndex, start);
		const to = Math.min(toIndex, end);
		if (from >= to) continue;
		const glyphs = line.glyphs.slice(from - start, to - start);
		const first = glyphs[0];
		const last = glyphs.at(-1);
		if (!first || !last) continue;
		output.push({
			...payload,
			rect: {
				origin: { x: first.x0, y: line.coreTop },
				size: {
					width: last.x1 - first.x0,
					height: line.height,
				},
			},
		});
	}
}

/**
 * Emit per-item hit rectangles so multi-citation groups split at `,` / `;`;
 * only contiguous numeric ranges like `1-4` stay grouped (#1536).
 */
export function detectTextReferences(
	rects: readonly PageTextRect[],
): TextReference[] {
	const lines = referenceLines(rects);
	const blocks: LineSegment[][] = [];
	for (const line of lines) {
		const block = blocks.at(-1),
			previous = block?.at(-1);
		if (
			previous &&
			line.coreTop > previous.coreTop &&
			line.coreTop - previous.coreTop < 2.5 * previous.height &&
			Math.min(line.right, previous.right) > Math.max(line.left, previous.left)
		)
			block?.push(line);
		else blocks.push([line]);
	}
	const output: TextReference[] = [];
	for (const block of blocks) {
		let text = "";
		const spans = block.map((line) => {
			const start = text.length;
			text += `${lineText(line)}\n`;
			return { line, start, end: text.length - 1 };
		});
		// Include eLife "Figure N—figure supplement M" and medical/biology
		// standalone forms so they reach extractCrossrefLabel before a bare
		// "Figure N" truncates the phrase.
		const pattern =
			/[[［][\d\s,‐‑‒–—−-]+[\]］]|[（(][^()（）]{0,600}?(?:18|19|20)\d{2}[^()（）]{0,300}?[）)]|\bSupplementa(?:ry|l)\s+(?:Fig(?:ure)?s?\.?)\s*\d+|\b(?:Fig(?:ure)?s?\.?)\s*S\d+\b|\bS\d+\s*(?:Fig(?:ure)?s?\.?)\b|\b(?:Fig(?:ure)?s?\.?)\s*\d+\s*(?:[—–‐‑-]\s*)?(?:Figure\s+)?Supplement\s*\d+|\b(?:Fig(?:ure)?s?\.?|Tables?|Tbl\.?)\s*\d+[a-z]?(?:\s*[,–-]\s*[a-z](?![\p{L}\p{N}]))*/giu;
		for (const match of text.matchAll(pattern)) {
			const numbers = citationNumbers(match[0]);
			if (numbers.length) {
				const items = splitDelimitedSpans(
					match[0],
					match.index,
					",",
					/^[[［\s]*/,
				);
				for (const item of items) {
					const itemNumbers = citationNumbers(item.text);
					if (!itemNumbers.length) continue;
					pushSpanRefs(output, spans, item.start, item.end, {
						text: item.text,
						numbers: itemNumbers,
					});
				}
				continue;
			}
			const authorYears = citationAuthors(match[0]);
			if (authorYears.length) {
				const items = splitDelimitedSpans(
					match[0],
					match.index,
					";",
					/^[（(\s]*/,
				);
				for (const item of items) {
					const itemAuthors = citationAuthors(item.text);
					if (!itemAuthors.length) continue;
					pushSpanRefs(output, spans, item.start, item.end, {
						text: item.text,
						authorYears: itemAuthors,
					});
				}
				continue;
			}
			const label = extractCrossrefLabel(match[0]);
			if (!label) continue;
			pushSpanRefs(output, spans, match.index, match.index + match[0].length, {
				text: match[0],
				label,
			});
		}
	}
	// Raised numeric runs: require a larger body run immediately to their left.
	// This excludes ordinary years, numbered lists, dimensions and page numbers.
	const numericLines = groupLineSegments(
		rects.filter((r) => /^[\d\s,‐‑‒–—−-]+$/.test(r.content)),
	);
	for (const line of numericLines) {
		const content = lineText(line);
		const runRect = {
			origin: { x: line.left, y: line.coreTop },
			size: { width: line.right - line.left, height: line.height },
		};
		const numbers = citationNumbers(content);
		if (
			!numbers.length ||
			output.some((r) => referenceRectsOverlap(r.rect, runRect))
		)
			continue;
		const { origin: p, size: s } = runRect;
		const raised = rects.some(
			({ rect: b, content: word }) =>
				/\p{L}/u.test(word) &&
				s.height < b.size.height * 0.86 &&
				p.x >= b.origin.x + b.size.width - 1 &&
				p.x - b.origin.x - b.size.width < b.size.height &&
				p.y + s.height < b.origin.y + b.size.height * 0.9 &&
				p.y > b.origin.y - b.size.height * 0.5,
		);
		if (!raised) continue;
		const span = [{ line, start: 0, end: content.length }];
		for (const item of splitDelimitedSpans(content, 0, ",", /^\s*/)) {
			const itemNumbers = citationNumbers(item.text);
			if (!itemNumbers.length) continue;
			pushSpanRefs(output, span, item.start, item.end, {
				text: item.text,
				numbers: itemNumbers,
			});
		}
	}
	return output;
}

export function referenceRectsOverlap(a: Rect, b: Rect): boolean {
	return (
		Math.min(a.origin.x + a.size.width, b.origin.x + b.size.width) >
			Math.max(a.origin.x, b.origin.x) &&
		Math.min(a.origin.y + a.size.height, b.origin.y + b.size.height) >
			Math.max(a.origin.y, b.origin.y)
	);
}

export const REFERENCE_HEADING =
	/^\s*(?:\d+\.?\s*)?(?:references|bibliography|literature cited)\s*$/i;
export type BibliographyEntry = {
	citation: Citation;
	pageIndex: number;
	rect: Rect;
};

function bibliographyArxivId(raw: string): string | null {
	const markers =
		/(?:^|[\s([{])(?:https?:\/\/arxiv\.org\/(?:abs|pdf|html)\/|arxiv:|CoRR,\s*abs\/)\s*([^\s<>\])}?#]+)/gi;
	for (const match of raw.matchAll(markers)) {
		const id = normalizeArxivId(match[1].replace(/[.,;:]+$/, ""));
		if (id) return id;
	}
	return null;
}

/** Read only the bibliography, after a References heading has been located. */
export function bibliographyEntries(
	pages: readonly { pageIndex: number; rects: readonly PageTextRect[] }[],
): BibliographyEntry[] {
	const entries: BibliographyEntry[] = [];
	let active = false,
		current: BibliographyEntry | null = null;
	for (const { pageIndex, rects } of pages)
		for (const line of referenceLines(rects)) {
			const text = lineText(line).trim();
			if (REFERENCE_HEADING.test(text)) {
				active = true;
				continue;
			}
			if (!active) continue;
			if (
				/^(?:appendix|supporting information|supplementary materials?)\b/i.test(
					text,
				)
			) {
				active = false;
				current = null;
				continue;
			}
			const number = text.match(/^\s*(?:\[\s*(\d+)\s*\]|(\d+)\s*\.(?:\s|$))/);
			// A continued author list can start with another surname and initial.
			// In a hanging bibliography it is indented from the entry's first line;
			// keep it with that entry rather than moving its year to a new citation.
			const indent = current ? line.left - current.rect.origin.x : 0;
			const continuation =
				indent > line.height * 0.5 && indent < line.height * 4;
			const author =
				!continuation &&
				/^[\p{Lu}][\p{L}'’‐-]+,\s*[\p{Lu}](?:\.|\b)/u.test(text);
			if (number || author) {
				const n = number?.[1] ?? number?.[2];
				current = {
					pageIndex,
					rect: {
						origin: { x: line.left, y: line.coreTop },
						size: { width: line.right - line.left, height: line.height },
					},
					citation: {
						id: n ? `ref-${n}` : `pdf-ref-${entries.length}`,
						display: n ? `[${n}]` : undefined,
						raw: text,
						metadata: {},
						source: "pdf-text",
						status: "unresolved",
					},
				};
				entries.push(current);
			} else if (current && text.length > 3) {
				const raw = current.citation.raw ?? "";
				// PDFium represents discretionary line-end hyphens as U+0002 in
				// some fonts. DOI suffixes also wrap after a literal slash or hyphen.
				const softHyphen = raw.endsWith("\u0002") || raw.endsWith("\u00ad");
				const joined =
					softHyphen ||
					/\b10\.\d{4,9}\/\S*[-/]$/.test(raw) ||
					/https?:\/\/$/.test(raw);
				current.citation.raw =
					(softHyphen ? raw.slice(0, -1) : raw) + (joined ? "" : " ") + text;
			}
		}
	for (const { citation } of entries) {
		const raw = citation.raw ?? "";
		// Numbered journal references can mention a study period in the title.
		// Prefer the publication's year;volume form over such earlier dates.
		const year =
			raw.match(/\b((?:18|19|20)\d{2})\s*;\s*\d/)?.[1] ??
			[...raw.matchAll(YEAR)][0]?.[0];
		const doi = raw
			.match(/\b10\.\d{4,9}\/[^\s<>]+/i)?.[0]
			.replace(/[.,;]+$/, "");
		const arxivId = bibliographyArxivId(raw);
		citation.metadata = {
			...(year ? { year: Number.parseInt(year, 10) } : {}),
			...(doi ? { doi } : {}),
			...(arxivId ? { arxivId } : {}),
		};
	}
	return entries;
}
