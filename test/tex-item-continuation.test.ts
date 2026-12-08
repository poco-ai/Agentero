import { EditorSelection, EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import {
	DOUBLE_ENTER_MS,
	nextItemLabel,
	type TexItemTiming,
	texItemEnter,
} from "@/lib/tex/item-continuation";

/** No item Enter before, so this one can never read as a double Enter. */
const FRESH: TexItemTiming = { now: 10_000, lastEnterAt: 0 };
/** The second Enter of a quick double Enter. */
const FAST: TexItemTiming = { now: 1_100, lastEnterAt: 1_000 };
/** A second Enter that comes well after the first. */
const SLOW: TexItemTiming = { now: 10_000, lastEnterAt: 1_000 };

function enter(
	doc: string,
	caret: number,
	options: { readOnly?: boolean; timing?: TexItemTiming } = {},
) {
	const state = EditorState.create({
		doc,
		selection: { anchor: caret },
		extensions: options.readOnly ? [EditorState.readOnly.of(true)] : [],
	});
	const spec = texItemEnter(state, options.timing ?? FRESH);
	if (!spec) return null;
	const update = state.update(spec);
	return {
		doc: update.newDoc.toString(),
		head: update.state.selection.main.head,
	};
}

describe("TeX item continuation", () => {
	it("starts the next item with the line's indentation", () => {
		const doc = "\\begin{itemize}\n  \\item One\n\\end{itemize}";
		const caret = doc.indexOf("One") + "One".length;
		const marker = "  \\item ";
		expect(enter(doc, caret)).toEqual({
			doc: "\\begin{itemize}\n  \\item One\n  \\item \n\\end{itemize}",
			head: caret + 1 + marker.length,
		});
	});

	it("splits the item text at the caret", () => {
		const doc = "\\begin{itemize}\n  \\item One two\n\\end{itemize}";
		const caret = doc.indexOf("One") + "One".length;
		expect(enter(doc, caret)?.doc).toBe(
			"\\begin{itemize}\n  \\item One\n  \\item  two\n\\end{itemize}",
		);
	});

	it("continues ordered lists the same way", () => {
		const doc = "\\begin{enumerate}\n\t\\item One\n\\end{enumerate}";
		const caret = doc.indexOf("One") + "One".length;
		expect(enter(doc, caret)?.doc).toBe(
			"\\begin{enumerate}\n\t\\item One\n\t\\item \n\\end{enumerate}",
		);
	});

	it("carries manual labels forward for ordered items", () => {
		const numbered = "\\begin{enumerate}\n  \\item[1.] One\n\\end{enumerate}";
		expect(enter(numbered, numbered.indexOf("One") + 3)?.doc).toBe(
			"\\begin{enumerate}\n  \\item[1.] One\n  \\item[2.] \n\\end{enumerate}",
		);
		const lettered = "\\begin{enumerate}\n  \\item[(a)] One\n\\end{enumerate}";
		expect(enter(lettered, lettered.indexOf("One") + 3)?.doc).toBe(
			"\\begin{enumerate}\n  \\item[(a)] One\n  \\item[(b)] \n\\end{enumerate}",
		);
	});

	it("does not invent a label it cannot advance", () => {
		const doc = "\\begin{itemize}\n  \\item[$x^2$] One\n\\end{itemize}";
		expect(enter(doc, doc.indexOf("One") + 3)?.doc).toBe(
			"\\begin{itemize}\n  \\item[$x^2$] One\n  \\item \n\\end{itemize}",
		);
	});

	it("leaves other lines to the default Enter", () => {
		expect(enter("\\itemize is a word", 5)).toBeNull();
		expect(enter("  \\item One", 3)).toBeNull();
		expect(enter("text", 4)).toBeNull();
	});

	it("leaves comments to the comment rule", () => {
		expect(enter("% \\item One", "% \\item One".length)).toBeNull();
		expect(
			enter("  \\item One % note", "  \\item One % note".length),
		).toBeNull();
	});

	it("does not run in a read-only editor", () => {
		const doc = "  \\item One";
		expect(enter(doc, doc.length, { readOnly: true })).toBeNull();
	});

	it("does not run with more than one selection", () => {
		const state = EditorState.create({
			doc: "  \\item One",
			selection: EditorSelection.create([
				EditorSelection.cursor(9),
				EditorSelection.cursor(11),
			]),
			extensions: [EditorState.allowMultipleSelections.of(true)],
		});
		expect(texItemEnter(state, FRESH)).toBeNull();
	});
});

describe("TeX ending a list with a double Enter", () => {
	function emptyItemCaret(doc: string): number {
		return doc.lastIndexOf("\\item ") + "\\item ".length;
	}

	const list = (...rest: string[]) =>
		["\\begin{itemize}", "  \\item One", "  \\item ", ...rest].join("\n");

	it("drops the empty item line and lands after the closing environment", () => {
		const doc = list("\\end{itemize}");
		const expected = "\\begin{itemize}\n  \\item One\n\\end{itemize}\n";
		expect(enter(doc, emptyItemCaret(doc), { timing: FAST })).toEqual({
			doc: expected,
			head: expected.length,
		});
	});

	it("leaves an empty line before content that follows the list", () => {
		const doc = list("\\end{itemize}", "\\section{Next}");
		const expected =
			"\\begin{itemize}\n  \\item One\n\\end{itemize}\n\n\\section{Next}";
		const result = enter(doc, emptyItemCaret(doc), { timing: FAST });
		expect(result?.doc).toBe(expected);
		expect(result?.head).toBe(expected.indexOf("\\section") - 1);
	});

	it("reuses a blank line that already follows the list", () => {
		const doc = list("\\end{itemize}", "", "\\section{Next}");
		const expected =
			"\\begin{itemize}\n  \\item One\n\\end{itemize}\n\n\\section{Next}";
		const result = enter(doc, emptyItemCaret(doc), { timing: FAST });
		expect(result?.doc).toBe(expected);
		expect(result?.head).toBe(expected.indexOf("\\section") - 1);
	});

	it("skips blank lines to find the closing environment", () => {
		const doc = list("", "\\end{itemize}");
		expect(enter(doc, emptyItemCaret(doc), { timing: FAST })?.doc).toBe(
			"\\begin{itemize}\n  \\item One\n\n\\end{itemize}\n",
		);
	});

	it("ends a labelled item the same way", () => {
		const doc = "\\begin{enumerate}\n  \\item[1.] \n\\end{enumerate}";
		const expected = "\\begin{enumerate}\n\\end{enumerate}\n";
		const caret = doc.indexOf("\\item[1.] ") + "\\item[1.] ".length;
		expect(enter(doc, caret, { timing: FAST })).toEqual({
			doc: expected,
			head: expected.length,
		});
	});

	it("only drops the marker when no closing environment follows", () => {
		const doc = "\\begin{itemize}\n  \\item One\n  \\item  ";
		const result = enter(doc, doc.length, { timing: FAST });
		expect(result?.doc).toBe("\\begin{itemize}\n  \\item One\n  ");
		expect(result?.head).toBe(result?.doc.length);
	});

	it("adds another item when the second Enter comes later", () => {
		const doc = list("\\end{itemize}");
		expect(enter(doc, emptyItemCaret(doc), { timing: SLOW })?.doc).toBe(
			"\\begin{itemize}\n  \\item One\n  \\item \n  \\item \n\\end{itemize}",
		);
	});

	it("counts an Enter at the threshold as part of the double Enter", () => {
		const doc = list("\\end{itemize}");
		const caret = emptyItemCaret(doc);
		const at = { now: 1_000 + DOUBLE_ENTER_MS, lastEnterAt: 1_000 };
		const past = { now: 1_001 + DOUBLE_ENTER_MS, lastEnterAt: 1_000 };
		expect(enter(doc, caret, { timing: at })?.doc).toBe(
			"\\begin{itemize}\n  \\item One\n\\end{itemize}\n",
		);
		expect(enter(doc, caret, { timing: past })?.doc).toBe(
			"\\begin{itemize}\n  \\item One\n  \\item \n  \\item \n\\end{itemize}",
		);
	});
});

describe("nextItemLabel", () => {
	it("advances numbers and keeps their formatting", () => {
		expect(nextItemLabel("1.")).toBe("2.");
		expect(nextItemLabel("(9)")).toBe("(10)");
		expect(nextItemLabel("01")).toBe("02");
		expect(nextItemLabel("1.2")).toBe("1.3");
		expect(nextItemLabel("Step 3:")).toBe("Step 4:");
	});

	it("advances a single letter between punctuation", () => {
		expect(nextItemLabel("(a)")).toBe("(b)");
		expect(nextItemLabel("C)")).toBe("D)");
		expect(nextItemLabel("z)")).toBeNull();
	});

	it("refuses labels that are content", () => {
		expect(nextItemLabel("")).toBeNull();
		expect(nextItemLabel("Part")).toBeNull();
		expect(nextItemLabel("\\textbf{A}")).toBeNull();
		expect(nextItemLabel("$x^2$")).toBeNull();
	});
});
