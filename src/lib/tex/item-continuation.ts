import type {
	ChangeSpec,
	EditorState,
	Line,
	TransactionSpec,
} from "@codemirror/state";
import { texCommentPrefix } from "@/lib/tex/comment-continuation";

/**
 * A list item's source marker: indentation, `\item`, and its optional label.
 * The name must end at a non-letter so `\itemize` / `\itemsep` never match,
 * and the label stops at `]` so a stray bracket cannot swallow the line.
 */
const ITEM = /^([ \t]*)\\item(?![A-Za-z])(?:[ \t]*\[([^[\]\n]*)\])?/;

/**
 * Two Enters this close together are one gesture — the writer wants out of the
 * list, not one more empty item. A slower second Enter still adds an item.
 */
export const DOUBLE_ENTER_MS = 500;

/** When the Enter being handled happened, and when the previous one did. */
export type TexItemTiming = {
	now: number;
	/** `0` while no item Enter was handled in this editor yet. */
	lastEnterAt: number;
};

/** A closing environment alone on its line, e.g. `\end{enumerate}`. */
const END = /^[ \t]*\\end\{[A-Za-z@][A-Za-z0-9@*]*\}[ \t]*$/;

/** A label that carries an ordered number: `1.`, `(1)`, `1)`, `1.2` … */
const NUMBERED = /^(.*?)(\d+)(\D*)$/;

/**
 * A label that is one Latin letter between punctuation: `(a)`, `a)`.
 * Words are excluded on purpose — `Part` must not continue as `Paru`.
 */
const LETTERED = /^([^a-zA-Z]*)([a-zA-Z])([^a-zA-Z]*)$/;

function blank(text: string): boolean {
	return /^[ \t]*$/.test(text);
}

/**
 * The label the next item continues with, or `null` when the current label is
 * not a counter we can advance (a symbol, math, or a `\textbf{…}` term).
 * Manual `\item[1.]` / `\item[(a)]` lists are common in theses, where auto
 * numbering does not apply and the source has to carry the sequence.
 */
export function nextItemLabel(label: string): string | null {
	// Math and commands inside a label are content, not a counter.
	if (/[$\\{}]/.test(label)) return null;
	const numbered = NUMBERED.exec(label);
	if (numbered) {
		const width = numbered[2].length;
		const digits = (Number(numbered[2]) + 1).toString().padStart(width, "0");
		return `${numbered[1]}${digits}${numbered[3]}`;
	}
	const lettered = LETTERED.exec(label);
	if (lettered) {
		const letter = lettered[2];
		const next =
			letter === "z" || letter === "Z"
				? null
				: String.fromCharCode(letter.charCodeAt(0) + 1);
		return next && `${lettered[1]}${next}${lettered[3]}`;
	}
	return null;
}

/** The next line with content, skipping blank lines; `null` at the end. */
function nextContentLine(state: EditorState, number: number): Line | null {
	for (let index = number; index <= state.doc.lines; index += 1) {
		const line = state.doc.line(index);
		if (!blank(line.text)) return line;
	}
	return null;
}

/**
 * A rapid second Enter on the empty item ends the list instead of adding
 * another `\item`.
 *
 * With a closing `\end{…}` right below, the empty item line is removed and
 * the caret lands on a fresh line after it — the double Enter a writer presses
 * to leave a list. The closing line is left alone, and only one line break is
 * added when nothing empty follows. Without a closing line the marker alone is
 * dropped, so a line the list does not own is never deleted.
 */
function endList(
	state: EditorState,
	line: Line,
	indent: string,
): TransactionSpec {
	const closing = nextContentLine(state, line.number + 1);
	if (!closing || !END.test(closing.text)) {
		return {
			changes: { from: line.from, to: line.to, insert: indent },
			selection: { anchor: line.from + indent.length },
			scrollIntoView: true,
			userEvent: "input",
		};
	}
	// The empty item owns the line break after it; `closing` is a later line.
	const removeLine = { from: line.from, to: line.to + 1 };
	const shift = removeLine.to - removeLine.from;
	const changes: ChangeSpec[] = [removeLine];
	let caret: number;
	if (closing.number === state.doc.lines) {
		// Nothing follows the environment: leave the caret on a fresh line.
		changes.push({ from: closing.to, insert: "\n" });
		caret = closing.to - shift + 1;
	} else {
		const following = state.doc.line(closing.number + 1);
		if (blank(following.text)) {
			caret = following.from - shift;
		} else {
			// A fresh blank line before the next block; the caret starts it.
			changes.push({ from: following.from, insert: "\n" });
			caret = following.from - shift;
		}
	}
	return {
		changes,
		selection: { anchor: caret },
		scrollIntoView: true,
		userEvent: "input",
	};
}

/** Whether this Enter is the second half of a quick double Enter. */
function isDoubleEnter({ now, lastEnterAt }: TexItemTiming): boolean {
	// No item Enter yet, or a clock that went backwards: never a double.
	if (lastEnterAt <= 0) return false;
	const gap = now - lastEnterAt;
	return gap >= 0 && gap <= DOUBLE_ENTER_MS;
}

/**
 * Enter on a TeX list item: start the next `\item` with the same indentation
 * (and, for manually labelled lists, the next label). On an item that is
 * already empty, a second Enter within `DOUBLE_ENTER_MS` ends the list instead;
 * a slower one adds another item.
 *
 * Only a caret at or past the marker continues it — pressing Enter inside
 * `\item` or its `[label]` keeps CodeMirror's plain newline. A commented line
 * is left to `texCommentEnter`, so `% \item foo` continues as a comment.
 */
export function texItemEnter(
	state: EditorState,
	timing: TexItemTiming,
): TransactionSpec | null {
	if (state.readOnly || state.selection.ranges.length !== 1) return null;
	const range = state.selection.main;
	const line = state.doc.lineAt(range.from);
	const offset = range.from - line.from;
	// `\item` after a `%` is commented out; the comment rule owns that line.
	if (texCommentPrefix(line.text, offset) !== null) return null;
	const match = ITEM.exec(line.text);
	if (!match) return null;
	// The caret must sit past the marker and its label to continue them.
	if (offset < match[0].length) return null;
	if (
		range.empty &&
		blank(line.text.slice(match[0].length)) &&
		isDoubleEnter(timing)
	) {
		return endList(state, line, match[1]);
	}
	const label = match[2] ? nextItemLabel(match[2].trim()) : null;
	const marker = label ? `${match[1]}\\item[${label}] ` : `${match[1]}\\item `;
	// Drop whitespace between the caret and the line end like Enter does.
	const restIsBlank = blank(line.text.slice(offset));
	return {
		changes: {
			from: range.from,
			to: range.empty && restIsBlank ? line.to : range.to,
			insert: `\n${marker}`,
		},
		selection: { anchor: range.from + 1 + marker.length },
		scrollIntoView: true,
		userEvent: "input",
	};
}
