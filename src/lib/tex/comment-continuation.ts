import type { EditorState, TransactionSpec } from "@codemirror/state";

/**
 * The `%` marker a comment line continues with, or `null` when the
 * caret is not inside a comment.
 *
 * `offset` is the caret's column in `lineText`; only a `%` before it counts.
 * A `%` is literal when escaped (`\%`), so backslash pairs are skipped — `\\%`
 * still starts a comment, `\\\%` does not. The repeated part is the `%` run
 * (`%%` stays `%%`), plus one space when the source comment had one, so
 * `% note` continues as `% ` and `%note` as `%`.
 */
export function texCommentPrefix(
	lineText: string,
	offset: number,
): string | null {
	for (let index = 0; index < offset; index += 1) {
		const char = lineText[index];
		if (char === "\\") {
			index += 1;
			continue;
		}
		if (char !== "%") continue;
		const marker = /^%+/.exec(lineText.slice(index))?.[0] ?? "%";
		const spaced = lineText[index + marker.length] === " ";
		return spaced ? `${marker} ` : marker;
	}
	return null;
}

/**
 * Enter on a TeX comment line: start another comment line at column 0.
 *
 * TeX's default indent service would otherwise carry the previous line's
 * indentation (or the surrounding environment's) onto the new line, and the
 * new line would drop out of the comment. Whitespace between the caret and
 * the line end is dropped like CodeMirror's own Enter.
 */
export function texCommentEnter(state: EditorState): TransactionSpec | null {
	if (state.readOnly || state.selection.ranges.length !== 1) return null;
	const range = state.selection.main;
	const line = state.doc.lineAt(range.from);
	const prefix = texCommentPrefix(line.text, range.from - line.from);
	if (!prefix) return null;
	const restIsBlank = /^\s*$/.test(
		line.text.slice(range.from - line.from, line.to - line.from),
	);
	return {
		changes: {
			from: range.from,
			to: range.empty && restIsBlank ? line.to : range.to,
			insert: `\n${prefix}`,
		},
		selection: { anchor: range.from + prefix.length + 1 },
		scrollIntoView: true,
		userEvent: "input",
	};
}
