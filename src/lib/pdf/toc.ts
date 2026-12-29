/**
 * Pure table-of-contents parsing shared by layout sentence splitting, bulk
 * translation masking, and PDF reflow layout.
 *
 * Keeps TOC dot leaders and page numbers out of sentence cuts and MT payloads,
 * merges wrapped multi-line TOC titles, and avoids misreading word initials
 * (e.g. `Technology`, `References`, `Nonlinear`) as section numbers.
 */

const CJK_LOOKAHEAD =
	"[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}]";

const TOC_HEADING_RE =
	/^(?:(?:\d{1,4}|[ivxlcdm]{1,7})\s+)?(?:contents|table of contents|list of figures|list of tables|目\s*录|图\s*目\s*录|表\s*目\s*录)(?:\s+(?:\d{1,4}|[ivxlcdm]{1,7}))?$/iu;

const ROMAN_PAGE_RE = /^(?:l?x{0,3}(?:ix|iv|v?i{0,3})|xl(?:ix|iv|v?i{0,3}))$/i;

/** Strict dot leader (4+ ASCII dots, 3+ middle dots, or 2+ ellipses). */
const STRICT_LEADER_PATTERN =
	"(?:(?:\\.\\s*){4,}|(?:[·․⋯]\\s*){3,}|(?:…\\s*){2,})";

/** Relaxed dot leader (3+ ASCII dots) allowed on confirmed TOC lines/blocks. */
const RELAXED_LEADER_PATTERN =
	"(?:(?:\\.\\s*){3,}|(?:[·․⋯]\\s*){3,}|(?:…\\s*){2,})";

const PAGE_TOKEN_PATTERN = "(\\d{1,4}|[ivxlcdm]{1,7})";

const STRICT_FLAT_LEADER_PAGE_RE = new RegExp(
	`(?:\\s*${STRICT_LEADER_PATTERN})\\s*${PAGE_TOKEN_PATTERN}(?=\\s|$)`,
	"giu",
);

const RELAXED_FLAT_LEADER_PAGE_RE = new RegExp(
	`(?:\\s*${RELAXED_LEADER_PATTERN})\\s*${PAGE_TOKEN_PATTERN}(?=\\s|$)`,
	"giu",
);

const RELAXED_LINE_LEADER_TAIL_RE = new RegExp(
	`^(.*?)(\\s*${RELAXED_LEADER_PATTERN})\\s*${PAGE_TOKEN_PATTERN}\\s*$`,
	"iu",
);

const BARE_PAGE_TAIL_RE = /^(.*?)\s+(\d{1,4})\s*$/u;

const TOC_NUMBER_RE = new RegExp(
	`^((?:\\d+(?:\\.\\d+)*|[A-Z](?:\\.\\d+)+|[A-Z]\\.)\\.?)(?:\\s+|(?=${CJK_LOOKAHEAD}))(.*)$`,
	"u",
);

const BARE_LETTER_NUMBER_RE = /^([A-Z])\s+(\S.*)$/u;

const LEADING_TOC_HEADING_RE =
	/^((?:(?:\d{1,4}|[ivxlcdm]{1,7})\s+)?(?:contents|table of contents|list of figures|list of tables|目\s*录|图\s*目\s*录|表\s*目\s*录)(?:\s+(?:\d{1,4}|[ivxlcdm]{1,7}))?)\s+(.+)$/iu;

const DOTLESS_LEADING_ENTRY_RE = new RegExp(
	`^(\\d+(?:\\.\\d+)*\\.?\\s+\\S.+?\\s+\\d{1,4})\\s+((?:\\d+(?:\\.\\d+)*|[A-Z](?:\\.\\d+)+|[A-Z]\\.)\\.?(?:\\s+|(?=${CJK_LOOKAHEAD})).+)$`,
	"u",
);

const REFLOW_TOKEN_RE = /⟪(?:F|\/?S)\d+⟫/gu;

export type TocSourceLineInput = {
	text: string;
	bold?: boolean;
	/** True when character boxes show a wide TOC tab gap before a trailing page number. */
	hasPageGap?: boolean;
};

export type ParsedTocSourceEntry = {
	raw: string;
	number: string;
	title: string;
	page: string;
	level: number;
	hasLeader: boolean;
	hasPageGap?: boolean;
	bold?: boolean;
};

export type TocTranslationParts = {
	prefix: string;
	title: string;
	suffix: string;
	sourceTitleHadTerminalStop: boolean;
};

export function isTocHeadingText(text: string): boolean {
	return TOC_HEADING_RE.test(text.trim());
}

export function isValidTocPageToken(
	token: string,
	allowRoman: boolean,
): boolean {
	if (/^\d{1,4}$/.test(token)) return true;
	if (!allowRoman || !token) return false;
	const sameCase =
		token === token.toLowerCase() || token === token.toUpperCase();
	return sameCase && ROMAN_PAGE_RE.test(token);
}

/** True when a line ends with a 1-4 digit number separated by a wide TOC column gap. */
export function lineHasTrailingPageGap(
	chars: readonly { text: string; box: { x: number; w: number } }[],
	emSize: number,
): boolean {
	const visible = chars.filter((c) => c.text.trim().length > 0);
	if (visible.length < 2) return false;
	let digitStart = visible.length;
	while (digitStart > 0 && /^\d$/.test(visible[digitStart - 1]?.text ?? "")) {
		digitStart -= 1;
	}
	const digitCount = visible.length - digitStart;
	if (digitCount < 1 || digitCount > 4 || digitStart === 0) return false;
	const before = visible[digitStart - 1];
	const firstDigit = visible[digitStart];
	if (!before || !firstDigit) return false;
	const gap = firstDigit.box.x - (before.box.x + before.box.w);
	return gap > Math.max(emSize * 1.2, 6);
}

/**
 * Extract a leading TOC section/chapter number.
 * Never splits the leading capital letter off an ordinary word (such as
 * `Technology`, `References`, `Nonlinear`, `Appendix`).
 */
export function parseTocNumber(
	text: string,
	allowedBareLetters?: ReadonlySet<string>,
): { number: string; rest: string } | null {
	const trimmed = text.trimStart();
	const match = TOC_NUMBER_RE.exec(trimmed);
	if (match) {
		const rest = match[2]?.trim() ?? "";
		if (rest) return { number: match[1] ?? "", rest };
	}
	if (allowedBareLetters && allowedBareLetters.size > 0) {
		const letter = BARE_LETTER_NUMBER_RE.exec(trimmed);
		const prefix = letter?.[1] ?? "";
		if (letter && allowedBareLetters.has(prefix)) {
			const rest = letter[2]?.trim() ?? "";
			if (rest) return { number: prefix, rest };
		}
	}
	return null;
}

export function tocNumberLevel(number: string): number {
	if (!number) return 0;
	const normalized = number.replace(/\.$/u, "");
	return (normalized.match(/\./gu) ?? []).length;
}

export function parseTocLineTail(line: string): {
	body: string;
	page: string;
	hasLeader: boolean;
} | null {
	const leaderMatch = RELAXED_LINE_LEADER_TAIL_RE.exec(line);
	if (leaderMatch) {
		const body = (leaderMatch[1] ?? "").trim();
		const page = leaderMatch[3] ?? "";
		if (body && /\p{L}/u.test(body) && isValidTocPageToken(page, true)) {
			return { body, page, hasLeader: true };
		}
	}
	const bareMatch = BARE_PAGE_TAIL_RE.exec(line);
	if (bareMatch) {
		const body = (bareMatch[1] ?? "").trim();
		const page = bareMatch[2] ?? "";
		if (body && /\p{L}/u.test(body)) {
			return { body, page, hasLeader: false };
		}
	}
	return null;
}

function joinWrappedTocLine(head: string, tail: string): string {
	const left = head.trimEnd();
	const right = tail.trimStart();
	if (/[-\u00ad]$/u.test(left) && /^\p{Ll}/u.test(right)) {
		return `${left.slice(0, -1)}${right}`;
	}
	return `${left} ${right}`;
}

/**
 * Parse visual TOC lines into logical entries, merging wrapped continuation
 * lines (e.g. `1.1.3 ... Photonic` + `Technology ... 3`) and preserving
 * unnumbered entries (e.g. `References ... 21`).
 */
export function parseTocSourceLines(
	lines: readonly TocSourceLineInput[],
): ParsedTocSourceEntry[] {
	const allowedBareLetters = new Set<string>();
	for (const line of lines) {
		const match = /^([A-Z])\.\d+(?:\.\d+)*\.?(?:\s|$)/u.exec(line.text.trim());
		if (match?.[1]) allowedBareLetters.add(match[1]);
	}
	type PendingLine = { text: string; bold?: boolean; hasPageGap?: boolean };
	const merged: PendingLine[] = [];
	let pending: PendingLine | null = null;

	const emitOrHold = (
		candidate: PendingLine,
		nextLine: TocSourceLineInput | undefined,
		fromPending: boolean,
	): PendingLine | null => {
		const tail = parseTocLineTail(candidate.text);
		if (!tail) return candidate;
		if (tail.hasLeader) {
			merged.push(candidate);
			return null;
		}
		const numbered = parseTocNumber(tail.body, allowedBareLetters) !== null;
		const nextContinuesWithLeader =
			nextLine != null &&
			!isTocHeadingText(nextLine.text) &&
			parseTocNumber(nextLine.text, allowedBareLetters) === null &&
			parseTocLineTail(nextLine.text)?.hasLeader === true;
		if (!numbered && !fromPending && nextContinuesWithLeader) {
			return candidate;
		}
		merged.push(candidate);
		return null;
	};

	for (let index = 0; index < lines.length; index++) {
		const line = lines[index];
		const text = line?.text.trim() ?? "";
		if (!text) continue;
		const nextLine = lines[index + 1];
		if (isTocHeadingText(text)) {
			pending = null;
			continue;
		}
		if (pending) {
			if (parseTocNumber(text, allowedBareLetters) !== null) {
				pending = emitOrHold(
					{ text, bold: line?.bold, hasPageGap: line?.hasPageGap },
					nextLine,
					false,
				);
			} else {
				const combined: PendingLine = {
					text: joinWrappedTocLine(pending.text, text),
					bold: pending.bold,
					hasPageGap: line?.hasPageGap,
				};
				pending = emitOrHold(combined, nextLine, true);
			}
			continue;
		}
		pending = emitOrHold(
			{ text, bold: line?.bold, hasPageGap: line?.hasPageGap },
			nextLine,
			false,
		);
	}

	const entries: ParsedTocSourceEntry[] = [];
	for (const item of merged) {
		const tail = parseTocLineTail(item.text);
		if (!tail) continue;
		const numbered = parseTocNumber(tail.body, allowedBareLetters);
		const number = numbered?.number ?? "";
		const title = (numbered?.rest ?? tail.body).trim();
		if (!title || !/\p{L}/u.test(title)) continue;
		entries.push({
			raw: item.text,
			number,
			title,
			page: tail.page,
			level: tocNumberLevel(number),
			hasLeader: tail.hasLeader,
			hasPageGap: item.hasPageGap,
			bold: item.bold,
		});
	}
	return entries;
}

function findFlatLeaderEnds(text: string, relaxed: boolean): number[] {
	const pattern = relaxed
		? RELAXED_FLAT_LEADER_PAGE_RE
		: STRICT_FLAT_LEADER_PAGE_RE;
	const re = new RegExp(pattern.source, pattern.flags);
	const ends: number[] = [];
	let match = re.exec(text);
	while (match !== null) {
		const page = match[1] ?? "";
		const end = match.index + match[0].length;
		const isArabic = /^\d{1,4}$/.test(page);
		const valid = isArabic
			? true
			: isValidTocPageToken(page, true) &&
				(end >= text.length ||
					/^\s+(?:[\d\p{Lu}\p{Script=Han}]|$)/u.test(text.slice(end)));
		if (valid) ends.push(end);
		match = re.exec(text);
	}
	return ends;
}

function splitLeadingDotlessEntries(slice: string): string[] {
	const out: string[] = [];
	let rest = slice.trim();
	const heading = LEADING_TOC_HEADING_RE.exec(rest);
	if (heading) {
		const after = heading[2]?.trim() ?? "";
		if (parseTocNumber(after) !== null || parseTocLineTail(after)?.hasLeader) {
			out.push(heading[1]?.trim() ?? "");
			rest = after;
		}
	}
	while (rest) {
		const match = DOTLESS_LEADING_ENTRY_RE.exec(rest);
		if (!match) break;
		const head = match[1]?.trim() ?? "";
		const tail = match[2]?.trim() ?? "";
		if (!head || !tail || /(?:\.\s*){3,}/u.test(head) || !/\p{L}/u.test(head)) {
			break;
		}
		out.push(head);
		rest = tail;
	}
	if (rest) out.push(rest);
	return out;
}

/**
 * Split a flat space-collapsed TOC block into one quote per TOC entry so
 * dot leaders never shatter into hundreds of single-period sentences.
 * Returns null for ordinary non-TOC prose.
 */
export function splitTocQuotes(text: string): string[] | null {
	const strictEnds = findFlatLeaderEnds(text, false);
	const relaxedEnds =
		strictEnds.length > 0 ? findFlatLeaderEnds(text, true) : [];
	const ends =
		relaxedEnds.length >= strictEnds.length && relaxedEnds.length > 0
			? relaxedEnds
			: strictEnds;
	if (ends.length === 0) return null;
	// A lone 3-dot ellipsis followed by a number is not enough unless strict 4+ dots matched.
	if (strictEnds.length === 0 && ends.length < 2) return null;

	const quotes: string[] = [];
	let start = 0;
	for (const end of ends) {
		const slice = text.slice(start, end).trim();
		if (slice) {
			for (const part of splitLeadingDotlessEntries(slice)) {
				if (part) quotes.push(part);
			}
		}
		start = end;
		while (start < text.length && /\s/u.test(text[start] ?? "")) start += 1;
	}
	const tail = text.slice(start).trim();
	if (tail) quotes.push(tail);
	return quotes.length > 0 ? quotes : null;
}

function hasBalancedStyleTags(text: string): boolean {
	let active: string | undefined;
	const opened = new Set<string>();
	const closed = new Set<string>();
	for (const match of text.matchAll(/⟪(\/?)S(\d+)⟫/gu)) {
		const closing = Boolean(match[1]);
		const id = match[2] ?? "";
		if (closing) {
			if (active !== id || closed.has(id)) return false;
			active = undefined;
			closed.add(id);
		} else {
			if (active || opened.has(id)) return false;
			active = id;
			opened.add(id);
		}
	}
	return active === undefined;
}

function extractReflowTokens(text: string): string[] {
	return [...text.matchAll(REFLOW_TOKEN_RE)].map((match) => match[0]);
}

function sameTokens(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((token, index) => token === b[index]);
}

function collapseLeaderDots(rawLeader: string): string {
	return rawLeader
		.replace(/(?:\.\s*){3,}|(?:[·․⋯]\s*){3,}|(?:…\s*){2,}/gu, " ... ")
		.replace(/\s+/gu, " ");
}

/**
 * Decompose one TOC entry into `{ prefix, title, suffix }` so only the title
 * goes to MT while section numbers, dot leaders, page numbers, and reflow tags
 * stay structurally intact.
 */
export function splitTocTranslationParts(
	source: string,
	options?: { allowDotless?: boolean },
): TocTranslationParts | null {
	const trimmed = source.trim();
	if (!trimmed) return null;

	const leadingTagMatch = /^(?:⟪S\d+⟫\s*)+/u.exec(trimmed);
	const leadingTags = leadingTagMatch?.[0] ?? "";
	const withoutLeading = trimmed.slice(leadingTags.length);

	const trailingTagMatch = /(?:\s*⟪\/S\d+⟫)+$/u.exec(withoutLeading);
	const trailingTags = trailingTagMatch?.[0] ?? "";
	const core = withoutLeading.slice(
		0,
		withoutLeading.length - trailingTags.length,
	);

	const leaderPattern = options?.allowDotless
		? RELAXED_LEADER_PATTERN
		: STRICT_LEADER_PATTERN;
	const leaderTailRe = new RegExp(
		`^(.*?)((?:\\s*⟪\\/?S\\d+⟫)*\\s*${leaderPattern}\\s*(?:⟪\\/?S\\d+⟫\\s*)*)${PAGE_TOKEN_PATTERN}\\s*$`,
		"iu",
	);
	let beforeTail: string | undefined;
	let suffix: string | undefined;

	const leaderMatch = leaderTailRe.exec(core);
	if (leaderMatch) {
		const page = leaderMatch[3] ?? "";
		if (isValidTocPageToken(page, true)) {
			beforeTail = leaderMatch[1] ?? "";
			const collapsed = collapseLeaderDots(leaderMatch[2] ?? "");
			const normalizedLeader = collapsed.endsWith(" ")
				? collapsed
				: `${collapsed} `;
			const prefixedLeader =
				normalizedLeader.startsWith(" ") || normalizedLeader.startsWith("⟪")
					? normalizedLeader
					: ` ${normalizedLeader}`;
			suffix = `${prefixedLeader}${page}${trailingTags}`;
		}
	} else if (options?.allowDotless) {
		const bareMatch = /^(.*?)((?:\s*⟪\/?S\d+⟫)*\s+)(\d{1,4})\s*$/u.exec(core);
		if (bareMatch) {
			beforeTail = bareMatch[1] ?? "";
			const sep = (bareMatch[2] ?? " ").replace(/\s+/gu, " ");
			const page = bareMatch[3] ?? "";
			suffix = `${sep}${page}${trailingTags}`;
		}
	}

	if (beforeTail === undefined || suffix === undefined) return null;

	const numMatch = new RegExp(
		`^((?:\\d+(?:\\.\\d+)*|[A-Z](?:\\.\\d+)+|[A-Z]\\.)\\.?)(?:((?:\\s*⟪\\/?S\\d+⟫)*\\s+)|(?=${CJK_LOOKAHEAD}))(.*)$`,
		"u",
	).exec(beforeTail.trimStart());

	let prefix: string;
	let title: string;
	if (numMatch) {
		prefix = `${leadingTags}${numMatch[1] ?? ""}${numMatch[2] ?? ""}`;
		title = (numMatch[3] ?? "").trim();
	} else {
		prefix = leadingTags;
		title = beforeTail.trim();
	}

	if (!title || !hasBalancedStyleTags(title)) return null;
	const plainTitle = title.replace(REFLOW_TOKEN_RE, "").trim();
	if (!plainTitle || !/\p{L}/u.test(plainTitle)) return null;

	// Never drop, duplicate, or reorder any reflow formula/style token.
	if (
		!sameTokens(
			extractReflowTokens(trimmed),
			extractReflowTokens(`${prefix}${title}${suffix}`),
		)
	) {
		return null;
	}

	return {
		prefix,
		title,
		suffix,
		sourceTitleHadTerminalStop: /[.!?。！？]\s*$/u.test(plainTitle),
	};
}

/** Reassemble a translated TOC title back into its protected entry frame. */
export function reassembleTocTranslation(
	parts: TocTranslationParts,
	translatedTitle: string,
): string {
	let cleaned = translatedTitle.replace(/[\r\n]+/gu, " ").trim();
	if (!parts.sourceTitleHadTerminalStop) {
		const stripped = cleaned.replace(/[。.．]+(?=(?:\s*⟪\/S\d+⟫)*$)/u, "");
		if (stripped.trim()) cleaned = stripped.trim();
	}
	return `${parts.prefix}${cleaned}${parts.suffix}`;
}
