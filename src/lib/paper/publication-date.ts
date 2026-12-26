/**
 * Partial publication dates (`2017`, `2017-06`, `2017-06-12`).
 *
 * Sources hand us loose strings (Zotero translator, Crossref, catalog rows
 * written before dates were normalized), so parsing handles ISO, compact
 * `YYYYMMDD`, month-first (`06/2016`), named months (`16 March 2020`), CJK
 * (`2016年6月`), and standalone 4-digit year prose (`Spring 2017`) while
 * rejecting impossible calendar values. Kept in step with the Host's
 * `PublicationDate::parse`.
 */

export type PublicationDate = {
	year: number;
	month?: number;
	day?: number;
};

type PaperDateSource = {
	date?: string | null;
	year?: number | null;
};

const MIN_YEAR = 1000;
const MAX_YEAR = 2100;

type MatchOutcome =
	| { kind: "valid"; value: PublicationDate }
	| { kind: "invalid" }
	| { kind: "nomatch" };

const NO_MATCH: MatchOutcome = { kind: "nomatch" };
const INVALID: MatchOutcome = { kind: "invalid" };

const MONTH_WORDS: Record<string, number> = {
	jan: 1,
	january: 1,
	feb: 2,
	february: 2,
	mar: 3,
	march: 3,
	apr: 4,
	april: 4,
	may: 5,
	jun: 6,
	june: 6,
	jul: 7,
	july: 7,
	aug: 8,
	august: 8,
	sep: 9,
	sept: 9,
	september: 9,
	oct: 10,
	october: 10,
	nov: 11,
	november: 11,
	dec: 12,
	december: 12,
};

function makeDate(
	year: number,
	month?: number,
	day?: number,
): PublicationDate | null {
	if (!Number.isInteger(year) || year < MIN_YEAR || year > MAX_YEAR) {
		return null;
	}
	if (month == null) {
		return day == null ? { year } : null;
	}
	if (!Number.isInteger(month) || month < 1 || month > 12) {
		return null;
	}
	if (day == null) {
		return { year, month };
	}
	if (!Number.isInteger(day) || day < 1 || day > 31) {
		return null;
	}
	const probe = new Date(Date.UTC(year, month - 1, day));
	if (
		probe.getUTCFullYear() !== year ||
		probe.getUTCMonth() !== month - 1 ||
		probe.getUTCDate() !== day
	) {
		return null;
	}
	return { year, month, day };
}

function outcomeFrom(value: PublicationDate | null): MatchOutcome {
	return value ? { kind: "valid", value } : INVALID;
}

function isDigit(ch: string | undefined): boolean {
	return ch != null && ch >= "0" && ch <= "9";
}

function isAsciiLetter(ch: string | undefined): boolean {
	return ch != null && ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z"));
}

function isAsciiAlnum(ch: string | undefined): boolean {
	return isDigit(ch) || isAsciiLetter(ch);
}

function parseCjk(text: string): MatchOutcome {
	if (!text.includes("年")) return NO_MATCH;
	const re = /(?:^|\D)(\d{4})\s*年(?:\s*(\d+)\s*月(?:\s*(\d+)\s*[日号])?)?/g;
	for (const match of text.matchAll(re)) {
		const year = Number(match[1]);
		if (year < MIN_YEAR || year > MAX_YEAR) continue;
		const month = match[2] != null ? Number(match[2]) : undefined;
		const day = match[3] != null ? Number(match[3]) : undefined;
		return outcomeFrom(makeDate(year, month, day));
	}
	return NO_MATCH;
}

function parseCompactIso(text: string): MatchOutcome {
	const match = /^(\d{4})(\d{2})(\d{2})(?:$|[Tt\s])/.exec(text);
	if (!match) return NO_MATCH;
	const value = makeDate(Number(match[1]), Number(match[2]), Number(match[3]));
	return value ? { kind: "valid", value } : NO_MATCH;
}

type DateToken =
	| { kind: "year"; value: number }
	| { kind: "small"; value: number }
	| { kind: "month"; value: number }
	| { kind: "dayRange" }
	| { kind: "monthRange" }
	| { kind: "rangeSep" }
	| { kind: "comma" }
	| { kind: "other" };

function tokenizeNamed(text: string): DateToken[] {
	const tokens: DateToken[] = [];
	let i = 0;
	while (i < text.length) {
		const ch = text[i];
		if (/\s/.test(ch)) {
			i += 1;
			continue;
		}
		if (ch === ",") {
			tokens.push({ kind: "comma" });
			i += 1;
			continue;
		}
		if (ch === "-" || ch === "–" || ch === "—" || ch === "/") {
			tokens.push({ kind: "rangeSep" });
			i += 1;
			continue;
		}
		if (isDigit(ch)) {
			const start = i;
			while (i < text.length && isDigit(text[i])) i += 1;
			const digits = text.slice(start, i);
			if (text[i] === ":" && isDigit(text[i + 1])) {
				while (
					i < text.length &&
					(isDigit(text[i]) || text[i] === ":" || text[i] === ".")
				) {
					i += 1;
				}
				tokens.push({ kind: "other" });
				continue;
			}
			const suffix = text.slice(i, i + 2).toLowerCase();
			if (
				digits.length <= 2 &&
				(suffix === "st" ||
					suffix === "nd" ||
					suffix === "rd" ||
					suffix === "th") &&
				!isAsciiLetter(text[i + 2])
			) {
				tokens.push({ kind: "small", value: Number(digits) });
				i += 2;
				continue;
			}
			if (isAsciiLetter(text[i])) {
				while (i < text.length && isAsciiAlnum(text[i])) i += 1;
				tokens.push({ kind: "other" });
				continue;
			}
			if (digits.length === 4) {
				const year = Number(digits);
				tokens.push(
					year >= MIN_YEAR && year <= MAX_YEAR
						? { kind: "year", value: year }
						: { kind: "other" },
				);
			} else if (digits.length <= 2) {
				tokens.push({ kind: "small", value: Number(digits) });
				if (text[i] === "." && !isDigit(text[i + 1])) i += 1;
			} else {
				tokens.push({ kind: "other" });
			}
			continue;
		}
		if (isAsciiLetter(ch)) {
			const start = i;
			while (i < text.length && isAsciiLetter(text[i])) i += 1;
			const word = text.slice(start, i);
			if (text[i] === "." && isAsciiLetter(text[i + 1])) {
				while (i < text.length && (isAsciiLetter(text[i]) || text[i] === ".")) {
					i += 1;
				}
				tokens.push({ kind: "other" });
				continue;
			}
			if (text[i] === ".") i += 1;
			const month = MONTH_WORDS[word.toLowerCase()];
			tokens.push(month ? { kind: "month", value: month } : { kind: "other" });
			continue;
		}
		tokens.push({ kind: "other" });
		i += 1;
	}
	return tokens;
}

function parseNamedMonth(text: string): MatchOutcome {
	const raw = tokenizeNamed(text);
	if (!raw.some((t) => t.kind === "month")) return NO_MATCH;

	const tokens: DateToken[] = [];
	for (let i = 0; i < raw.length; ) {
		const a = raw[i];
		const b = raw[i + 1];
		const c = raw[i + 2];
		if (a.kind === "month" && b?.kind === "rangeSep" && c?.kind === "month") {
			tokens.push({ kind: "monthRange" });
			i += 3;
			continue;
		}
		if (a.kind === "small" && b?.kind === "rangeSep" && c?.kind === "small") {
			tokens.push({ kind: "dayRange" });
			i += 3;
			continue;
		}
		if (a.kind !== "rangeSep") tokens.push(a);
		i += 1;
	}

	for (let i = 0; i < tokens.length; i += 1) {
		const [t0, t1, t2, t3] = [
			tokens[i],
			tokens[i + 1],
			tokens[i + 2],
			tokens[i + 3],
		];
		if (
			t0?.kind === "small" &&
			t1?.kind === "month" &&
			t2?.kind === "comma" &&
			t3?.kind === "year"
		) {
			return outcomeFrom(makeDate(t3.value, t1.value, t0.value));
		}
		if (
			t0?.kind === "month" &&
			t1?.kind === "small" &&
			t2?.kind === "comma" &&
			t3?.kind === "year"
		) {
			return outcomeFrom(makeDate(t3.value, t0.value, t1.value));
		}
		if (
			t0?.kind === "year" &&
			t1?.kind === "comma" &&
			t2?.kind === "month" &&
			t3?.kind === "small"
		) {
			return outcomeFrom(makeDate(t0.value, t2.value, t3.value));
		}
		if (t0?.kind === "small" && t1?.kind === "month" && t2?.kind === "year") {
			return outcomeFrom(makeDate(t2.value, t1.value, t0.value));
		}
		if (t0?.kind === "month" && t1?.kind === "small" && t2?.kind === "year") {
			return outcomeFrom(makeDate(t2.value, t0.value, t1.value));
		}
		if (t0?.kind === "year" && t1?.kind === "month" && t2?.kind === "small") {
			return outcomeFrom(makeDate(t0.value, t1.value, t2.value));
		}
	}

	for (let i = 0; i < tokens.length; i += 1) {
		const [t0, t1, t2, t3] = [
			tokens[i],
			tokens[i + 1],
			tokens[i + 2],
			tokens[i + 3],
		];
		if (
			(t0?.kind === "dayRange" &&
				t1?.kind === "month" &&
				t2?.kind === "comma" &&
				t3?.kind === "year") ||
			(t0?.kind === "month" &&
				t1?.kind === "dayRange" &&
				t2?.kind === "comma" &&
				t3?.kind === "year")
		) {
			const m =
				t0.kind === "month" ? t0.value : (t1 as { value: number }).value;
			return outcomeFrom(makeDate(t3.value, m));
		}
		if (
			t0?.kind === "year" &&
			t1?.kind === "comma" &&
			t2?.kind === "month" &&
			t3?.kind === "dayRange"
		) {
			return outcomeFrom(makeDate(t0.value, t2.value));
		}
		if (
			(t0?.kind === "dayRange" &&
				t1?.kind === "month" &&
				t2?.kind === "year") ||
			(t0?.kind === "month" && t1?.kind === "dayRange" && t2?.kind === "year")
		) {
			const m =
				t0.kind === "month" ? t0.value : (t1 as { value: number }).value;
			return outcomeFrom(makeDate(t2.value, m));
		}
		if (
			t0?.kind === "year" &&
			t1?.kind === "month" &&
			t2?.kind === "dayRange"
		) {
			return outcomeFrom(makeDate(t0.value, t1.value));
		}
	}

	for (let i = 0; i < tokens.length; i += 1) {
		const [t0, t1, t2] = [tokens[i], tokens[i + 1], tokens[i + 2]];
		if (t0?.kind === "month" && t1?.kind === "comma" && t2?.kind === "year") {
			return outcomeFrom(makeDate(t2.value, t0.value));
		}
		if (t0?.kind === "year" && t1?.kind === "comma" && t2?.kind === "month") {
			return outcomeFrom(makeDate(t0.value, t2.value));
		}
		if (t0?.kind === "month" && t1?.kind === "year") {
			return outcomeFrom(makeDate(t1.value, t0.value));
		}
		if (t0?.kind === "year" && t1?.kind === "month") {
			return outcomeFrom(makeDate(t0.value, t1.value));
		}
	}

	for (let i = 0; i < tokens.length; i += 1) {
		const [t0, t1, t2] = [tokens[i], tokens[i + 1], tokens[i + 2]];
		if (
			t0?.kind === "monthRange" &&
			t1?.kind === "comma" &&
			t2?.kind === "year"
		) {
			return outcomeFrom(makeDate(t2.value));
		}
		if (
			t0?.kind === "year" &&
			t1?.kind === "comma" &&
			t2?.kind === "monthRange"
		) {
			return outcomeFrom(makeDate(t0.value));
		}
		if (t0?.kind === "monthRange" && t1?.kind === "year") {
			return outcomeFrom(makeDate(t1.value));
		}
		if (t0?.kind === "year" && t1?.kind === "monthRange") {
			return outcomeFrom(makeDate(t0.value));
		}
	}

	return NO_MATCH;
}

const YEAR_LAST_SEPS = new Set(["/", "-", "."]);
const YEAR_FIRST_SEPS = new Set(["-", "/", ".", " "]);

function readPrecedingPart(
	text: string,
	sepIdx: number,
): { value: number; start: number } | null {
	let start = sepIdx;
	while (start > 0 && isDigit(text[start - 1])) start -= 1;
	const len = sepIdx - start;
	if (len === 0 || len > 2) return null;
	if (start > 0 && text[start - 1] === ":") return null;
	return { value: Number(text.slice(start, sepIdx)), start };
}

function readTrailingPart(
	text: string,
	sepIdx: number,
	expectedSep: string | null,
	allowIsoT: boolean,
): { value: number; sep: string; end: number } | null {
	const sep = text[sepIdx];
	if (sep == null) return null;
	if (expectedSep != null) {
		if (sep !== expectedSep) return null;
	} else if (!YEAR_FIRST_SEPS.has(sep)) {
		return null;
	}
	const start = sepIdx + 1;
	let end = start;
	while (end < text.length && isDigit(text[end])) end += 1;
	const len = end - start;
	if (len === 0 || len > 2) return null;
	const after = text[end];
	if (after != null) {
		if (after === ":") return null;
		if (isAsciiLetter(after)) {
			const isoT =
				allowIsoT && (after === "T" || after === "t") && isDigit(text[end + 1]);
			if (!isoT) return null;
		}
	}
	return { value: Number(text.slice(start, end)), sep, end };
}

function parseYearLastBefore(
	text: string,
	year: number,
	yStart: number,
): MatchOutcome {
	if (yStart < 2) return NO_MATCH;
	const sep = text[yStart - 1];
	if (!YEAR_LAST_SEPS.has(sep)) return NO_MATCH;
	const second = readPrecedingPart(text, yStart - 1);
	if (!second) return NO_MATCH;

	if (second.start >= 2 && text[second.start - 1] === sep) {
		const first = readPrecedingPart(text, second.start - 1);
		if (first) {
			const cleanLeft =
				first.start === 0 ||
				(!isAsciiAlnum(text[first.start - 1]) && text[first.start - 1] !== sep);
			if (cleanLeft) {
				if (
					first.value === 0 ||
					second.value === 0 ||
					first.value > 31 ||
					second.value > 31 ||
					(first.value > 12 && second.value > 12)
				) {
					return INVALID;
				}
				if (first.value > 12) {
					return outcomeFrom(makeDate(year, second.value, first.value));
				}
				if (second.value > 12 || first.value === second.value) {
					return outcomeFrom(makeDate(year, first.value, second.value));
				}
				return outcomeFrom(makeDate(year));
			}
		}
	}

	const cleanLeft =
		second.start === 0 ||
		(!isAsciiAlnum(text[second.start - 1]) && text[second.start - 1] !== sep);
	if (!cleanLeft) return NO_MATCH;
	if (second.value < 1 || second.value > 12) return INVALID;
	return outcomeFrom(makeDate(year, second.value));
}

function parseNumericOrYear(text: string): MatchOutcome {
	let found: { year: number; start: number; end: number } | null = null;
	for (let i = 0; i + 4 <= text.length; i += 1) {
		if (
			!isDigit(text[i]) ||
			!isDigit(text[i + 1]) ||
			!isDigit(text[i + 2]) ||
			!isDigit(text[i + 3])
		) {
			continue;
		}
		if (i > 0 && isDigit(text[i - 1])) continue;
		if (isDigit(text[i + 4])) continue;
		const year = Number(text.slice(i, i + 4));
		if (year >= MIN_YEAR && year <= MAX_YEAR) {
			found = { year, start: i, end: i + 4 };
			break;
		}
	}
	if (!found) return NO_MATCH;

	const before = parseYearLastBefore(text, found.year, found.start);
	if (before.kind !== "nomatch") return before;

	const month = readTrailingPart(text, found.end, null, false);
	if (month) {
		if (month.value < 1 || month.value > 12) return INVALID;
		const day = readTrailingPart(text, month.end, month.sep, true);
		if (day) {
			return outcomeFrom(makeDate(found.year, month.value, day.value));
		}
		return outcomeFrom(makeDate(found.year, month.value));
	}

	return outcomeFrom(makeDate(found.year));
}

export function parsePublicationDate(
	text: string | null | undefined,
): PublicationDate | null {
	if (!text) return null;
	const trimmed = text.trim();
	if (!trimmed) return null;
	for (const outcome of [
		parseCjk(trimmed),
		parseCompactIso(trimmed),
		parseNamedMonth(trimmed),
		parseNumericOrYear(trimmed),
	]) {
		if (outcome.kind === "valid") return outcome.value;
		if (outcome.kind === "invalid") return null;
	}
	return null;
}

/** Zero-padded `YYYY` / `YYYY-MM` / `YYYY-MM-DD`. */
export function formatPublicationDate(date: PublicationDate): string {
	const year = String(date.year).padStart(4, "0");
	if (date.month == null) return year;
	const month = String(date.month).padStart(2, "0");
	if (date.day == null) return `${year}-${month}`;
	return `${year}-${month}-${String(date.day).padStart(2, "0")}`;
}

/**
 * Display / edit text: canonical date, else the stored year, else nothing.
 */
export function publicationDateText(paper: PaperDateSource): string {
	const parsed = parsePublicationDate(paper.date);
	if (parsed) return formatPublicationDate(parsed);
	if (paper.year != null) return String(paper.year);
	return paper.date?.trim() ?? "";
}

export function publicationDateTimeValue(
	paper: PaperDateSource,
): string | null {
	const parsed = parsePublicationDate(paper.date);
	if (parsed) return formatPublicationDate(parsed);
	if (
		paper.year != null &&
		Number.isInteger(paper.year) &&
		paper.year >= MIN_YEAR &&
		paper.year <= MAX_YEAR
	) {
		return String(paper.year).padStart(4, "0");
	}
	return null;
}

/**
 * Year-only display text: parsed 4-digit year, else stored year, else raw date.
 */
export function publicationYearText(paper: PaperDateSource): string {
	const parsed = parsePublicationDate(paper.date);
	if (parsed) return String(parsed.year).padStart(4, "0");
	if (paper.year != null) return String(paper.year);
	return paper.date?.trim() ?? "";
}

/** `YYYYMMDD` with undisclosed parts as `0` (start of period); null when unknown. */
export function publicationDateSortKey(paper: PaperDateSource): number | null {
	const parsed =
		parsePublicationDate(paper.date) ??
		(paper.year != null ? { year: paper.year } : null);
	if (!parsed) return null;
	return parsed.year * 10000 + (parsed.month ?? 0) * 100 + (parsed.day ?? 0);
}

/** Accepts `YYYY`, `YYYY-MM`, `YYYY-MM-DD`, and ISO timestamps of those. */
export function isPublicationDateInput(text: string): boolean {
	return !text.trim() || parsePublicationDate(text) !== null;
}
