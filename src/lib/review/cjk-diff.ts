/**
 * Two-level CJK-friendly diff engine (pure, zero DOM).
 *
 * Level 1 aligns lines (Unified Git Diff with hunks, line numbers, collapsed
 * context, and exact per-hunk accept/revert patching) or Markdown paragraphs
 * (Prose/Reading Diff).
 * Level 2 refines paired modified lines/paragraphs by splitting on CJK/Latin
 * sentence & clause boundaries first (`。！？；，、：.!?;,`), then running
 * CJK-character / Latin-word inline diff inside modified clauses so editing one
 * Chinese clause never turns an entire paragraph red.
 */

export type InlineSegmentKind = "equal" | "insert" | "delete";

export type InlineSegment = {
	kind: InlineSegmentKind;
	text: string;
};

export type DiffLineKind = "context" | "insert" | "delete";

export type DiffLine = {
	kind: DiffLineKind;
	oldLineNo: number | null;
	newLineNo: number | null;
	text: string;
	/** Fine-grained CJK-aware inline segments for paired modified lines. */
	segments?: InlineSegment[];
};

export type DiffHunkRange = {
	/** 0-based line indices of the raw changed span (excluding context) for patching. */
	rawOldStart: number;
	rawOldEnd: number;
	rawNewStart: number;
	rawNewEnd: number;
};

/**
 * One independent contiguous run of changed lines (separated from other changes
 * by at least one unchanged line). Each group can be accepted or reverted
 * independently and serves as a single jump target.
 */
export type DiffChangeGroup = DiffHunkRange & {
	index: number;
	oldStart: number;
	oldCount: number;
	newStart: number;
	newCount: number;
	beforeLines: DiffLine[];
	afterLines: DiffLine[];
	lines: DiffLine[];
};

export type DiffHunk = DiffChangeGroup;

export type UnifiedDiffItem =
	| { kind: "hunk"; hunk: DiffHunk }
	| {
			kind: "context";
			id: string;
			lines: DiffLine[];
	  }
	| {
			kind: "collapsed";
			id: string;
			oldStart: number;
			newStart: number;
			lines: DiffLine[];
	  };

export type UnifiedDiffResult = {
	items: UnifiedDiffItem[];
	/** Independent contiguous change groups (same order as rendered hunks). */
	hunks: DiffHunk[];
	changes: DiffChangeGroup[];
	addedLines: number;
	removedLines: number;
	addedWords: number;
	removedWords: number;
	hasChanges: boolean;
};

export type ProseDiffBlockKind = "unchanged" | "added" | "deleted" | "modified";

export type MarkdownBlockType =
	| "paragraph"
	| "heading"
	| "blockquote"
	| "listItem"
	| "table"
	| "code"
	| "hr";

export type ProseDiffBlock = {
	id: string;
	kind: ProseDiffBlockKind;
	blockType: MarkdownBlockType;
	headingLevel?: number;
	listMarker?: string;
	listIndent?: number;
	codeLang?: string;
	/** Raw Markdown block source (including heading/list/quote/fence syntax) for MarkdownSurface. */
	rawBeforeMarkdown: string;
	rawAfterMarkdown: string;
	beforeText: string;
	afterText: string;
	segments: InlineSegment[];
	/** True for fenced code blocks rendered verbatim. */
	isCodeBlock?: boolean;
};

export type ProseDiffResult = {
	blocks: ProseDiffBlock[];
	changedCount: number;
	totalCount: number;
	addedLines: number;
	removedLines: number;
	addedWords: number;
	removedWords: number;
};

/**
 * Matches Agentero's canonical `countWords` in `src/lib/markdown/stats.ts` and
 * Rust `tokenize_words` in `src-tauri/src/features/vault/review/mod.rs`:
 * - Each CJK (Han) character is 1 word token.
 * - Each contiguous non-Han letter/number run is 1 word token.
 */
const WORD_TOKEN_RE = /\p{Script=Han}|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu;

export function tokenizeWords(text: string): string[] {
	return text.match(WORD_TOKEN_RE) ?? [];
}

function lcsLenBounded(a: readonly string[], b: readonly string[]): number {
	if (a.length === 0 || b.length === 0) return 0;
	if (a.length * b.length <= MAX_LCS_CELLS) {
		const m = b.length;
		let prev = new Int32Array(m + 1);
		let curr = new Int32Array(m + 1);
		for (let i = 0; i < a.length; i++) {
			curr[0] = 0;
			const ai = a[i];
			for (let j = 0; j < m; j++) {
				curr[j + 1] =
					ai === b[j]
						? prev[j] + 1
						: prev[j + 1] >= curr[j]
							? prev[j + 1]
							: curr[j];
			}
			const tmp = prev;
			prev = curr;
			curr = tmp;
		}
		return prev[m];
	}
	const counts = new Map<string, number>();
	for (const item of a) {
		counts.set(item, (counts.get(item) ?? 0) + 1);
	}
	let common = 0;
	for (const item of b) {
		const left = counts.get(item) ?? 0;
		if (left > 0) {
			counts.set(item, left - 1);
			common++;
		}
	}
	return common;
}

function diffTokenCounts(
	oldTokens: readonly string[],
	newTokens: readonly string[],
): { addedWords: number; removedWords: number } {
	let prefix = 0;
	const minLen = Math.min(oldTokens.length, newTokens.length);
	while (prefix < minLen && oldTokens[prefix] === newTokens[prefix]) {
		prefix++;
	}
	let oldEnd = oldTokens.length;
	let newEnd = newTokens.length;
	while (
		oldEnd > prefix &&
		newEnd > prefix &&
		oldTokens[oldEnd - 1] === newTokens[newEnd - 1]
	) {
		oldEnd--;
		newEnd--;
	}
	const oldMid = oldTokens.slice(prefix, oldEnd);
	const newMid = newTokens.slice(prefix, newEnd);
	if (oldMid.length === 0) {
		return { addedWords: newMid.length, removedWords: 0 };
	}
	if (newMid.length === 0) {
		return { addedWords: 0, removedWords: oldMid.length };
	}
	const lcs = lcsLenBounded(oldMid, newMid);
	return {
		addedWords: Math.max(0, newMid.length - lcs),
		removedWords: Math.max(0, oldMid.length - lcs),
	};
}

/**
 * Compute fine-grained `{ addedWords, removedWords }` between `beforeText` and
 * `afterText`, matching Rust `compute_text_change_stats` and `src/lib/markdown/stats.ts`.
 */
export function computeTextChangeStats(
	beforeText: string,
	afterText: string,
): { addedWords: number; removedWords: number } {
	if (beforeText === afterText) return { addedWords: 0, removedWords: 0 };
	if (!beforeText) {
		return { addedWords: tokenizeWords(afterText).length, removedWords: 0 };
	}
	if (!afterText) {
		return { addedWords: 0, removedWords: tokenizeWords(beforeText).length };
	}

	const a = splitLinesForDiff(beforeText).lines;
	const b = splitLinesForDiff(afterText).lines;
	const ops = diffSequence(a, b);

	let addedWords = 0;
	let removedWords = 0;
	let oldTokens: string[] = [];
	let newTokens: string[] = [];

	const flushBlock = () => {
		if (oldTokens.length === 0 && newTokens.length === 0) return;
		const delta = diffTokenCounts(oldTokens, newTokens);
		addedWords += delta.addedWords;
		removedWords += delta.removedWords;
		oldTokens = [];
		newTokens = [];
	};

	for (const op of ops) {
		if (op.kind === "equal") {
			flushBlock();
		} else if (op.kind === "delete") {
			oldTokens.push(...tokenizeWords(op.value));
		} else {
			newTokens.push(...tokenizeWords(op.value));
		}
	}
	flushBlock();

	return { addedWords, removedWords };
}

type SeqOp<T> =
	| { kind: "equal"; oldIndex: number; newIndex: number; value: T }
	| { kind: "delete"; oldIndex: number; value: T }
	| { kind: "insert"; newIndex: number; value: T };

const MAX_LCS_CELLS = 400_000;

/** Generic bounded LCS sequence diff with shared prefix/suffix trimming. */
function diffSequence<T>(
	a: readonly T[],
	b: readonly T[],
	equals: (x: T, y: T) => boolean = (x, y) => x === y,
): SeqOp<T>[] {
	const aLen = a.length;
	const bLen = b.length;
	let prefix = 0;
	const minLen = Math.min(aLen, bLen);
	while (prefix < minLen && equals(a[prefix], b[prefix])) {
		prefix++;
	}
	let aEnd = aLen;
	let bEnd = bLen;
	while (aEnd > prefix && bEnd > prefix && equals(a[aEnd - 1], b[bEnd - 1])) {
		aEnd--;
		bEnd--;
	}

	const ops: SeqOp<T>[] = [];
	for (let i = 0; i < prefix; i++) {
		ops.push({ kind: "equal", oldIndex: i, newIndex: i, value: a[i] });
	}

	const aMidLen = aEnd - prefix;
	const bMidLen = bEnd - prefix;

	if (aMidLen === 0) {
		for (let j = 0; j < bMidLen; j++) {
			ops.push({ kind: "insert", newIndex: prefix + j, value: b[prefix + j] });
		}
	} else if (bMidLen === 0) {
		for (let i = 0; i < aMidLen; i++) {
			ops.push({ kind: "delete", oldIndex: prefix + i, value: a[prefix + i] });
		}
	} else if (aMidLen * bMidLen <= MAX_LCS_CELLS) {
		const cols = bMidLen + 1;
		const dp = new Int32Array((aMidLen + 1) * cols);
		for (let i = aMidLen - 1; i >= 0; i--) {
			const rowOffset = i * cols;
			const nextRowOffset = (i + 1) * cols;
			const ai = a[prefix + i];
			for (let j = bMidLen - 1; j >= 0; j--) {
				if (equals(ai, b[prefix + j])) {
					dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
				} else {
					const down = dp[nextRowOffset + j];
					const right = dp[rowOffset + j + 1];
					dp[rowOffset + j] = down >= right ? down : right;
				}
			}
		}
		let i = 0;
		let j = 0;
		while (i < aMidLen && j < bMidLen) {
			if (equals(a[prefix + i], b[prefix + j])) {
				ops.push({
					kind: "equal",
					oldIndex: prefix + i,
					newIndex: prefix + j,
					value: a[prefix + i],
				});
				i++;
				j++;
			} else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
				ops.push({
					kind: "delete",
					oldIndex: prefix + i,
					value: a[prefix + i],
				});
				i++;
			} else {
				ops.push({
					kind: "insert",
					newIndex: prefix + j,
					value: b[prefix + j],
				});
				j++;
			}
		}
		while (i < aMidLen) {
			ops.push({ kind: "delete", oldIndex: prefix + i, value: a[prefix + i] });
			i++;
		}
		while (j < bMidLen) {
			ops.push({ kind: "insert", newIndex: prefix + j, value: b[prefix + j] });
			j++;
		}
	} else {
		// Bounded fallback for huge rewrites: emit deletions then insertions.
		for (let i = 0; i < aMidLen; i++) {
			ops.push({ kind: "delete", oldIndex: prefix + i, value: a[prefix + i] });
		}
		for (let j = 0; j < bMidLen; j++) {
			ops.push({ kind: "insert", newIndex: prefix + j, value: b[prefix + j] });
		}
	}

	const suffixLen = aLen - aEnd;
	for (let k = 0; k < suffixLen; k++) {
		ops.push({
			kind: "equal",
			oldIndex: aEnd + k,
			newIndex: bEnd + k,
			value: a[aEnd + k],
		});
	}

	return ops;
}

/**
 * Split text into CJK & Latin clauses/sentences while keeping punctuation
 * (and immediately following closing quotes/brackets) attached to each clause.
 */
export function splitCjkClauses(text: string): string[] {
	if (!text) return [];
	const clauses: string[] = [];
	// Match clause/sentence boundaries including CJK & Latin punctuation,
	// optional closing quotes/brackets, and trailing spaces.
	const boundaryRe = /([。！？；，、：.!?;,][”’」』）】》"')\]]*\s*)/g;
	let lastIndex = 0;
	for (const match of text.matchAll(boundaryRe)) {
		const idx = match.index ?? 0;
		const end = idx + match[0].length;
		// Avoid splitting decimal numbers like `3.14` or abbreviations like `e.g.` mid-token.
		const punct = match[0][0];
		if (
			(punct === "." || punct === ",") &&
			idx > 0 &&
			end < text.length &&
			/\d/.test(text[idx - 1]) &&
			/\d/.test(text[end])
		) {
			continue;
		}
		const chunk = text.slice(lastIndex, end);
		if (chunk) clauses.push(chunk);
		lastIndex = end;
	}
	if (lastIndex < text.length) {
		clauses.push(text.slice(lastIndex));
	}
	return clauses;
}

/**
 * Tokenize a single clause for fine-grained inline diff:
 * - Latin/numeric identifiers stay as whole words
 * - Whitespace runs stay grouped
 * - Each CJK character / symbol is an individual token
 */
export function tokenizeCjkInline(text: string): string[] {
	if (!text) return [];
	const tokens: string[] = [];
	const re = /[A-Za-z0-9_]+|\s+|./gu;
	for (const match of text.matchAll(re)) {
		tokens.push(match[0]);
	}
	return tokens;
}

function coalesceSegments(segments: InlineSegment[]): InlineSegment[] {
	const out: InlineSegment[] = [];
	for (const seg of segments) {
		if (!seg.text) continue;
		const prev = out[out.length - 1];
		if (prev && prev.kind === seg.kind) {
			prev.text += seg.text;
		} else {
			out.push({ kind: seg.kind, text: seg.text });
		}
	}
	return out;
}

/**
 * Compute fine-grained inline diff between two texts using two-stage CJK
 * clause splitting followed by intra-clause token diff.
 */
export function diffCjkInline(before: string, after: string): InlineSegment[] {
	if (before === after) {
		return before ? [{ kind: "equal", text: before }] : [];
	}
	if (!before) return [{ kind: "insert", text: after }];
	if (!after) return [{ kind: "delete", text: before }];

	const oldClauses = splitCjkClauses(before);
	const newClauses = splitCjkClauses(after);
	const clauseOps = diffSequence(oldClauses, newClauses);

	const segments: InlineSegment[] = [];
	let i = 0;
	while (i < clauseOps.length) {
		const op = clauseOps[i];
		if (op.kind === "equal") {
			segments.push({ kind: "equal", text: op.value });
			i++;
			continue;
		}
		// Collect adjacent delete + insert clause run and refine intra-clause.
		const deleted: string[] = [];
		const inserted: string[] = [];
		while (i < clauseOps.length && clauseOps[i].kind !== "equal") {
			const cur = clauseOps[i];
			if (cur.kind === "delete") deleted.push(cur.value);
			else if (cur.kind === "insert") inserted.push(cur.value);
			i++;
		}
		if (deleted.length > 0 && inserted.length > 0) {
			const delJoined = deleted.join("");
			const insJoined = inserted.join("");
			const refined = diffInlineTokens(delJoined, insJoined);
			segments.push(...refined);
		} else {
			for (const d of deleted) segments.push({ kind: "delete", text: d });
			for (const ins of inserted) segments.push({ kind: "insert", text: ins });
		}
	}

	return coalesceSegments(segments);
}

function diffInlineTokens(before: string, after: string): InlineSegment[] {
	const a = tokenizeCjkInline(before);
	const b = tokenizeCjkInline(after);
	const ops = diffSequence(a, b);
	const raw: InlineSegment[] = ops.map((op) => ({
		kind: op.kind,
		text: op.value,
	}));
	return coalesceSegments(raw);
}

/** Split text into lines preserving trailing empty line info via normalized LF. */
function splitLinesForDiff(text: string): {
	lines: string[];
	hasTrailingNewline: boolean;
} {
	if (!text) return { lines: [], hasTrailingNewline: false };
	const normalized = text.replace(/\r\n/g, "\n");
	const hasTrailingNewline = normalized.endsWith("\n");
	const body = hasTrailingNewline ? normalized.slice(0, -1) : normalized;
	return {
		lines: body.split("\n"),
		hasTrailingNewline,
	};
}

function joinLinesForDiff(
	lines: readonly string[],
	hasTrailingNewline: boolean,
): string {
	if (lines.length === 0) return "";
	return lines.join("\n") + (hasTrailingNewline ? "\n" : "");
}

function attachInlineHighlights(lines: DiffLine[]): DiffLine[] {
	const result = lines.map((line) => ({ ...line }));
	let i = 0;
	while (i < result.length) {
		if (result[i].kind !== "delete") {
			i++;
			continue;
		}
		const delStart = i;
		while (i < result.length && result[i].kind === "delete") i++;
		const delEnd = i;
		const insStart = i;
		while (i < result.length && result[i].kind === "insert") i++;
		const insEnd = i;

		const delCount = delEnd - delStart;
		const insCount = insEnd - insStart;
		if (delCount === 0 || insCount === 0) continue;

		const pairCount = Math.min(delCount, insCount);
		for (let k = 0; k < pairCount; k++) {
			const delLine = result[delStart + k];
			const insLine = result[insStart + k];
			const inline = diffCjkInline(delLine.text, insLine.text);
			delLine.segments = inline.filter((s) => s.kind !== "insert");
			insLine.segments = inline.filter((s) => s.kind !== "delete");
		}
	}
	return result;
}

/**
 * Compute a Unified Git-style diff with line numbers, CJK-aware inline
 * highlights, collapsed unchanged context blocks, and patchable hunks.
 */
export function computeUnifiedDiff(
	beforeText: string,
	afterText: string,
	contextLines = 3,
): UnifiedDiffResult {
	const before = splitLinesForDiff(beforeText);
	const after = splitLinesForDiff(afterText);
	const ops = diffSequence(before.lines, after.lines);

	let addedLines = 0;
	let removedLines = 0;
	const allLines: DiffLine[] = ops.map((op) => {
		if (op.kind === "equal") {
			return {
				kind: "context",
				oldLineNo: op.oldIndex + 1,
				newLineNo: op.newIndex + 1,
				text: op.value,
			};
		}
		if (op.kind === "delete") {
			removedLines++;
			return {
				kind: "delete",
				oldLineNo: op.oldIndex + 1,
				newLineNo: null,
				text: op.value,
			};
		}
		addedLines++;
		return {
			kind: "insert",
			oldLineNo: null,
			newLineNo: op.newIndex + 1,
			text: op.value,
		};
	});

	if (addedLines === 0 && removedLines === 0) {
		return {
			items: [],
			hunks: [],
			changes: [],
			addedLines: 0,
			removedLines: 0,
			addedWords: 0,
			removedWords: 0,
			hasChanges: false,
		};
	}

	// Identify every contiguous run of changed lines (`changeRanges`). Separate
	// runs are NEVER merged even when their surrounding context overlaps so each
	// logical edit remains independently revertable, acceptable, and jumpable.
	const changeRanges: Array<{ start: number; end: number }> = [];
	let idx = 0;
	while (idx < allLines.length) {
		if (allLines[idx].kind === "context") {
			idx++;
			continue;
		}
		const start = idx;
		while (idx < allLines.length && allLines[idx].kind !== "context") idx++;
		changeRanges.push({ start, end: idx });
	}

	// Map each op index to 0-based (oldPos, newPos) right before that op.
	const oldPosBefore = new Array<number>(allLines.length + 1);
	const newPosBefore = new Array<number>(allLines.length + 1);
	let oPos = 0;
	let nPos = 0;
	for (let k = 0; k < allLines.length; k++) {
		oldPosBefore[k] = oPos;
		newPosBefore[k] = nPos;
		if (allLines[k].kind !== "insert") oPos++;
		if (allLines[k].kind !== "delete") nPos++;
	}
	oldPosBefore[allLines.length] = oPos;
	newPosBefore[allLines.length] = nPos;

	const items: UnifiedDiffItem[] = [];
	const hunks: DiffHunk[] = [];

	const pushContext = (start: number, end: number) => {
		if (end <= start) return;
		items.push({
			kind: "context",
			id: `context-${start}-${end}`,
			lines: allLines.slice(start, end),
		});
	};
	const pushCollapsed = (start: number, end: number) => {
		if (end <= start) return;
		items.push({
			kind: "collapsed",
			id: `collapsed-${start}-${end}`,
			oldStart: oldPosBefore[start] + 1,
			newStart: newPosBefore[start] + 1,
			lines: allLines.slice(start, end),
		});
	};

	let cursor = 0;
	changeRanges.forEach((range, hunkIndex) => {
		const gap = range.start - cursor;
		if (gap > 0) {
			if (hunkIndex === 0) {
				if (gap > contextLines) {
					pushCollapsed(cursor, range.start - contextLines);
					pushContext(range.start - contextLines, range.start);
				} else {
					pushContext(cursor, range.start);
				}
			} else if (gap <= contextLines * 2) {
				pushContext(cursor, range.start);
			} else {
				pushContext(cursor, cursor + contextLines);
				pushCollapsed(cursor + contextLines, range.start - contextLines);
				pushContext(range.start - contextLines, range.start);
			}
		}

		const highlighted = attachInlineHighlights(
			allLines.slice(range.start, range.end),
		);
		const beforeLines = highlighted.filter((line) => line.kind === "delete");
		const afterLines = highlighted.filter((line) => line.kind === "insert");
		const rawOldStart = oldPosBefore[range.start];
		const rawOldEnd = oldPosBefore[range.end];
		const rawNewStart = newPosBefore[range.start];
		const rawNewEnd = newPosBefore[range.end];
		const oldCount = rawOldEnd - rawOldStart;
		const newCount = rawNewEnd - rawNewStart;
		const oldStart = rawOldStart + 1;
		const newStart = rawNewStart + 1;

		const hunk: DiffHunk = {
			index: hunkIndex,
			oldStart,
			oldCount,
			newStart,
			newCount,
			rawOldStart,
			rawOldEnd,
			rawNewStart,
			rawNewEnd,
			beforeLines,
			afterLines,
			lines: highlighted,
		};
		hunks.push(hunk);
		items.push({ kind: "hunk", hunk });
		cursor = range.end;
	});

	const tail = allLines.length - cursor;
	if (tail > 0) {
		if (tail > contextLines) {
			pushContext(cursor, cursor + contextLines);
			pushCollapsed(cursor + contextLines, allLines.length);
		} else {
			pushContext(cursor, allLines.length);
		}
	}

	const { addedWords, removedWords } = computeTextChangeStats(
		beforeText,
		afterText,
	);
	return {
		items,
		hunks,
		changes: hunks,
		addedLines,
		removedLines,
		addedWords,
		removedWords,
		hasChanges: true,
	};
}

/**
 * Compute independent contiguous change groups between `beforeText` and `afterText`.
 * Used by the live editable CodeMirror 6 Source Diff view and review actions.
 */
export function computeDiffChanges(
	beforeText: string,
	afterText: string,
): DiffChangeGroup[] {
	return computeUnifiedDiff(beforeText, afterText, 0).changes;
}

/**
 * Revert a single change group / hunk in `afterText` back to its `beforeText` lines.
 * Returns the exact next disk content.
 */
export function applyHunkRevert(
	beforeText: string,
	afterText: string,
	hunk: DiffHunkRange,
): string {
	const before = splitLinesForDiff(beforeText);
	const after = splitLinesForDiff(afterText);
	const nextLines = [
		...after.lines.slice(0, hunk.rawNewStart),
		...before.lines.slice(hunk.rawOldStart, hunk.rawOldEnd),
		...after.lines.slice(hunk.rawNewEnd),
	];
	const trailing =
		nextLines.length === before.lines.length &&
		nextLines.every((line, i) => line === before.lines[i])
			? before.hasTrailingNewline
			: after.hasTrailingNewline || before.hasTrailingNewline;
	return joinLinesForDiff(nextLines, trailing);
}

/**
 * Accept a single change group / hunk by advancing `beforeText` (the baseline)
 * to include that change's `afterText` lines. Returns the exact next baseline content.
 */
export function applyHunkAccept(
	beforeText: string,
	afterText: string,
	hunk: DiffHunkRange,
): string {
	const before = splitLinesForDiff(beforeText);
	const after = splitLinesForDiff(afterText);
	const nextLines = [
		...before.lines.slice(0, hunk.rawOldStart),
		...after.lines.slice(hunk.rawNewStart, hunk.rawNewEnd),
		...before.lines.slice(hunk.rawOldEnd),
	];
	const trailing =
		nextLines.length === after.lines.length &&
		nextLines.every((line, i) => line === after.lines[i])
			? after.hasTrailingNewline
			: before.hasTrailingNewline || after.hasTrailingNewline;
	return joinLinesForDiff(nextLines, trailing);
}

export const revertHunk = applyHunkRevert;
export const acceptHunk = applyHunkAccept;

type RawMarkdownBlock = {
	text: string;
	blockType: MarkdownBlockType;
	headingLevel?: number;
	listMarker?: string;
	listIndent?: number;
	codeLang?: string;
	isCodeBlock: boolean;
};

const LIST_ITEM_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const HR_RE = /^\s*(?:[-*_]\s*){3,}$/;
const TABLE_ROW_RE = /^\s*\|.*\|\s*$/;

function stripBlockPrefix(block: RawMarkdownBlock): string {
	if (block.blockType === "heading") {
		return block.text.replace(/^#{1,6}\s+/, "");
	}
	if (block.blockType === "blockquote") {
		return block.text
			.split("\n")
			.map((line) => line.replace(/^\s*>\s?/, ""))
			.join("\n");
	}
	if (block.blockType === "listItem") {
		return block.text.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "");
	}
	if (block.blockType === "code") {
		const lines = block.text.split("\n");
		if (lines.length >= 2 && /^\s*(`{3,}|~{3,})/.test(lines[0])) {
			const end = /^\s*(`{3,}|~{3,})\s*$/.test(lines[lines.length - 1])
				? lines.length - 1
				: lines.length;
			return lines.slice(1, end).join("\n");
		}
	}
	return block.text;
}

/** Split Markdown into structured block units (headings, list items, blockquotes, tables, code, paragraphs). */
function splitMarkdownBlocks(text: string): RawMarkdownBlock[] {
	if (!text) return [];
	const normalized = text.replace(/\r\n/g, "\n");
	const lines = normalized.split("\n");
	const blocks: RawMarkdownBlock[] = [];
	let buf: string[] = [];
	let bufType: "paragraph" | "blockquote" | "table" | null = null;
	let inFence = false;
	let fenceMarker = "";
	let fenceLang = "";

	const flushBuf = () => {
		if (buf.length === 0) {
			bufType = null;
			return;
		}
		const joined = buf.join("\n").trimEnd();
		if (joined.trim().length > 0) {
			blocks.push({
				text: joined,
				blockType: bufType ?? "paragraph",
				isCodeBlock: false,
			});
		}
		buf = [];
		bufType = null;
	};

	const flushCode = () => {
		if (buf.length === 0) return;
		const joined = buf.join("\n").trimEnd();
		if (joined.trim().length > 0) {
			blocks.push({
				text: joined,
				blockType: "code",
				codeLang: fenceLang || undefined,
				isCodeBlock: true,
			});
		}
		buf = [];
	};

	for (const line of lines) {
		const trimmed = line.trimStart();
		if (!inFence) {
			const fenceMatch = trimmed.match(/^(`{3,}|~{3,})(.*)$/);
			if (fenceMatch) {
				flushBuf();
				inFence = true;
				fenceMarker = fenceMatch[1][0].repeat(fenceMatch[1].length);
				fenceLang = fenceMatch[2].trim();
				buf.push(line);
				continue;
			}
			if (line.trim() === "") {
				flushBuf();
				continue;
			}
			if (HR_RE.test(line)) {
				flushBuf();
				blocks.push({
					text: line.trim(),
					blockType: "hr",
					isCodeBlock: false,
				});
				continue;
			}
			const headingMatch = trimmed.match(HEADING_RE);
			if (headingMatch) {
				flushBuf();
				blocks.push({
					text: line.trim(),
					blockType: "heading",
					headingLevel: headingMatch[1].length,
					isCodeBlock: false,
				});
				continue;
			}
			const listMatch = line.match(LIST_ITEM_RE);
			if (listMatch) {
				flushBuf();
				blocks.push({
					text: line,
					blockType: "listItem",
					listIndent: Math.floor(listMatch[1].length / 2),
					listMarker: listMatch[2],
					isCodeBlock: false,
				});
				continue;
			}
			if (trimmed.startsWith(">")) {
				if (bufType !== "blockquote") flushBuf();
				bufType = "blockquote";
				buf.push(line);
				continue;
			}
			if (TABLE_ROW_RE.test(line)) {
				if (bufType !== "table") flushBuf();
				bufType = "table";
				buf.push(line);
				continue;
			}
			if (bufType && bufType !== "paragraph") flushBuf();
			bufType = "paragraph";
			buf.push(line);
		} else {
			buf.push(line);
			if (
				trimmed.startsWith(fenceMarker) &&
				trimmed.slice(fenceMarker.length).trim() === ""
			) {
				flushCode();
				inFence = false;
				fenceMarker = "";
				fenceLang = "";
			}
		}
	}
	if (inFence) flushCode();
	else flushBuf();
	return blocks;
}

function tokenSimilarity(a: string, b: string): number {
	const isWordChar = (t: string) => /[\p{L}\p{N}]/u.test(t);
	const ta = tokenizeCjkInline(a).filter(isWordChar);
	const tb = tokenizeCjkInline(b).filter(isWordChar);
	if (ta.length === 0 && tb.length === 0) return 1;
	if (ta.length === 0 || tb.length === 0) return 0;
	const counts = new Map<string, number>();
	for (const t of ta) counts.set(t, (counts.get(t) ?? 0) + 1);
	let common = 0;
	for (const t of tb) {
		const c = counts.get(t) ?? 0;
		if (c > 0) {
			counts.set(t, c - 1);
			common++;
		}
	}
	return (2 * common) / (ta.length + tb.length);
}

/**
 * Compute a Prose/Reading diff for Markdown notes:
 * - Aligns paragraphs/blocks
 * - Pairs edited paragraphs and computes two-level CJK clause + inline diff
 * - Supports "Changed paragraphs only" filtering in the UI
 */
export function computeProseDiff(
	beforeText: string,
	afterText: string,
): ProseDiffResult {
	const oldBlocks = splitMarkdownBlocks(beforeText);
	const newBlocks = splitMarkdownBlocks(afterText);
	const ops = diffSequence(
		oldBlocks,
		newBlocks,
		(x, y) => x.text === y.text && x.isCodeBlock === y.isCodeBlock,
	);
	const unified = computeUnifiedDiff(beforeText, afterText, 0);

	const blocks: ProseDiffBlock[] = [];
	let blockCounter = 0;
	const nextId = () => `prose-${blockCounter++}`;

	const makeSingleBlock = (
		kind: "unchanged" | "added" | "deleted",
		raw: RawMarkdownBlock,
	): ProseDiffBlock => {
		const body = stripBlockPrefix(raw);
		return {
			id: nextId(),
			kind,
			blockType: raw.blockType,
			headingLevel: raw.headingLevel,
			listMarker: raw.listMarker,
			listIndent: raw.listIndent,
			codeLang: raw.codeLang,
			rawBeforeMarkdown: kind === "added" ? "" : raw.text,
			rawAfterMarkdown: kind === "deleted" ? "" : raw.text,
			beforeText: kind === "added" ? "" : body,
			afterText: kind === "deleted" ? "" : body,
			segments: [
				{
					kind:
						kind === "added"
							? "insert"
							: kind === "deleted"
								? "delete"
								: "equal",
					text: body,
				},
			],
			isCodeBlock: raw.isCodeBlock,
		};
	};

	const makeModifiedBlock = (
		oldB: RawMarkdownBlock,
		newB: RawMarkdownBlock,
	): ProseDiffBlock => {
		const beforeBody = stripBlockPrefix(oldB);
		const afterBody = stripBlockPrefix(newB);
		return {
			id: nextId(),
			kind: "modified",
			blockType: newB.blockType,
			headingLevel: newB.headingLevel,
			listMarker: newB.listMarker,
			listIndent: newB.listIndent,
			codeLang: newB.codeLang ?? oldB.codeLang,
			rawBeforeMarkdown: oldB.text,
			rawAfterMarkdown: newB.text,
			beforeText: beforeBody,
			afterText: afterBody,
			segments: diffCjkInline(beforeBody, afterBody),
			isCodeBlock: newB.isCodeBlock,
		};
	};

	let i = 0;
	while (i < ops.length) {
		const op = ops[i];
		if (op.kind === "equal") {
			blocks.push(makeSingleBlock("unchanged", op.value));
			i++;
			continue;
		}
		const deleted: RawMarkdownBlock[] = [];
		const inserted: RawMarkdownBlock[] = [];
		while (i < ops.length && ops[i].kind !== "equal") {
			const cur = ops[i];
			if (cur.kind === "delete") deleted.push(cur.value);
			else if (cur.kind === "insert") inserted.push(cur.value);
			i++;
		}

		// Pair modified paragraphs greedily in order when similarity is meaningful.
		let d = 0;
		let n = 0;
		while (d < deleted.length && n < inserted.length) {
			const oldB = deleted[d];
			const newB = inserted[n];
			const sameType = oldB.blockType === newB.blockType;
			if (sameType && tokenSimilarity(oldB.text, newB.text) >= 0.35) {
				blocks.push(makeModifiedBlock(oldB, newB));
				d++;
				n++;
			} else {
				// Look ahead 1 slot to see if one side had an extra inserted/deleted paragraph.
				if (
					n + 1 < inserted.length &&
					oldB.blockType === inserted[n + 1].blockType &&
					tokenSimilarity(oldB.text, inserted[n + 1].text) >= 0.35
				) {
					blocks.push(makeSingleBlock("added", newB));
					n++;
				} else if (
					d + 1 < deleted.length &&
					deleted[d + 1].blockType === newB.blockType &&
					tokenSimilarity(deleted[d + 1].text, newB.text) >= 0.35
				) {
					blocks.push(makeSingleBlock("deleted", oldB));
					d++;
				} else {
					blocks.push(makeSingleBlock("deleted", oldB));
					blocks.push(makeSingleBlock("added", newB));
					d++;
					n++;
				}
			}
		}
		while (d < deleted.length) {
			blocks.push(makeSingleBlock("deleted", deleted[d++]));
		}
		while (n < inserted.length) {
			blocks.push(makeSingleBlock("added", inserted[n++]));
		}
	}

	const changedCount = blocks.filter((b) => b.kind !== "unchanged").length;
	return {
		blocks,
		changedCount,
		totalCount: blocks.length,
		addedLines: unified.addedLines,
		removedLines: unified.removedLines,
		addedWords: unified.addedWords,
		removedWords: unified.removedWords,
	};
}

function countUnescapedChar(text: string, ch: string): number {
	let count = 0;
	for (let i = 0; i < text.length; i++) {
		if (text[i] === "\\" && i + 1 < text.length) {
			i++;
			continue;
		}
		if (text[i] === ch) count++;
	}
	return count;
}

/**
 * Serialize a modified `ProseDiffBlock` into Markdown with inline `<ins>` / `<del>`
 * tags for rendering through `MarkdownSurface`.
 *
 * Returns `null` when injecting HTML tags would break Markdown syntax (fenced code,
 * GFM tables, or edits that cut across inline `` `code` `` or `$math$` spans), so
 * the caller can fall back cleanly to stacked before/after `MarkdownSurface` blocks.
 */
export function buildModifiedBlockMarkdown(
	block: ProseDiffBlock,
): string | null {
	if (block.kind !== "modified") return null;
	if (
		block.blockType === "code" ||
		block.blockType === "table" ||
		block.blockType === "hr" ||
		block.isCodeBlock
	) {
		return null;
	}

	// Refuse inline tag injection if any changed segment crosses an inline code
	// backtick or math `$` boundary (where raw `<ins>`/`<del>` would render literally).
	let inCode = false;
	let inMath = false;
	for (const seg of block.segments) {
		const ticks = countUnescapedChar(seg.text, "`");
		const dollars = countUnescapedChar(seg.text, "$");
		if (seg.kind !== "equal") {
			if (inCode || inMath || ticks % 2 === 1 || dollars % 2 === 1) {
				return null;
			}
			// Also skip if a segment contains raw line breaks inside a heading/list
			// or spans a blank line that would break `<ins>`/`<del>` inline HTML.
			if (seg.text.includes("\n\n")) return null;
		} else {
			if (ticks % 2 === 1) inCode = !inCode;
			if (dollars % 2 === 1) inMath = !inMath;
		}
	}

	const body = block.segments
		.map((seg) => {
			if (seg.kind === "equal") return seg.text;
			const tag = seg.kind === "insert" ? "ins" : "del";
			return `<${tag} data-diff="1">${seg.text}</${tag}>`;
		})
		.join("");

	if (block.blockType === "heading") {
		const hashes = "#".repeat(
			Math.min(6, Math.max(1, block.headingLevel ?? 2)),
		);
		return `${hashes} ${body}`;
	}
	if (block.blockType === "listItem") {
		const indent = "  ".repeat(block.listIndent ?? 0);
		const marker = block.listMarker ?? "-";
		return `${indent}${marker} ${body}`;
	}
	if (block.blockType === "blockquote") {
		return body
			.split("\n")
			.map((line) => `> ${line}`)
			.join("\n");
	}
	return body;
}
