import { history, redo, undo } from "@codemirror/commands";
import { EditorState, Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import {
	acceptChangeTransactionSpec,
	commitBaselineEffect,
	createBaselineHistoryExtension,
	revertChangeTransactionSpec,
	sourceDiffTheme,
	syncBaselineEffect,
} from "@/components/shell/sidebar-source-diff-editor";
import {
	editorChrome,
	editorColorScheme,
} from "@/components/viewer/text-editor-theme";
import { computeDiffChanges } from "@/lib/review/cjk-diff";

/** Run CM6's `undo`/`redo` commands directly on an `EditorState` via a minimal Target. */
function runCommand(
	state: EditorState,
	command: (target: {
		state: EditorState;
		dispatch: (tr: Transaction) => void;
	}) => boolean,
): { state: EditorState; transactions: Transaction[]; ran: boolean } {
	let current = state;
	const transactions: Transaction[] = [];
	const ran = command({
		get state() {
			return current;
		},
		dispatch(tr) {
			transactions.push(tr);
			current = tr.state;
		},
	});
	return { state: current, transactions, ran };
}

describe("sidebar-source-diff-editor CodeMirror theme & unified history", () => {
	it("compiles light and dark theme extensions without unsupported selectors", () => {
		for (const isDark of [false, true]) {
			const state = EditorState.create({
				doc: "# Title\n\nBody line\n",
				extensions: [editorChrome, editorColorScheme(isDark), sourceDiffTheme],
			});
			const styleModules = state.facet(EditorView.styleModule);
			expect(styleModules.length).toBeGreaterThan(0);
			const css = styleModules.map((mod) => mod.getRules()).join("\n");
			expect(css).toContain(".cm-diff-line-insert");
			expect(css).toContain(".cm-diff-deleted-block");
			expect(css).toContain("light-dark(");
		}
	});

	it("unifies typing, Accept hunk, and Revert hunk in one chronological undo/redo stack", () => {
		const initialBaseline = [
			"line 1 old",
			"shared a",
			"shared b",
			"line 4 old",
		].join("\n");
		const initialDoc = [
			"line 1 new",
			"shared a",
			"shared b",
			"line 4 new",
		].join("\n");

		const { baselineField, extension: baselineHistoryExt } =
			createBaselineHistoryExtension(initialBaseline);

		let state = EditorState.create({
			doc: initialDoc,
			extensions: [history(), baselineHistoryExt],
		});

		// 1. User types an additional edit on line 4 ("line 4 new" -> "line 4 typed").
		state = state.update({
			changes: {
				from: initialDoc.indexOf("line 4 new"),
				to: initialDoc.length,
				insert: "line 4 typed",
			},
			userEvent: "input.type",
		}).state;
		const docAfterTyping = state.doc.toString();
		expect(docAfterTyping).toContain("line 4 typed");

		// 2. Accept Change 0 ("line 1 old" -> "line 1 new").
		const changesBeforeAccept = computeDiffChanges(
			state.field(baselineField),
			state.doc.toString(),
		);
		expect(changesBeforeAccept).toHaveLength(2);
		const acceptSpec = acceptChangeTransactionSpec(
			state,
			baselineField,
			changesBeforeAccept[0],
		);
		expect(acceptSpec).not.toBeNull();
		if (!acceptSpec) throw new Error("expected accept transaction spec");
		state = state.update(acceptSpec).state;
		const baselineAfterAccept = state.field(baselineField);
		expect(baselineAfterAccept).toBe(
			["line 1 new", "shared a", "shared b", "line 4 old"].join("\n"),
		);

		// Non-history external baseline sync (same value) must not pollute undo stack.
		state = state.update({
			effects: syncBaselineEffect.of(baselineAfterAccept),
			annotations: Transaction.addToHistory.of(false),
		}).state;

		// 3. Revert remaining Change 0 ("line 4 old" <- "line 4 typed").
		const changesBeforeRevert = computeDiffChanges(
			state.field(baselineField),
			state.doc.toString(),
		);
		expect(changesBeforeRevert).toHaveLength(1);
		const revertSpec = revertChangeTransactionSpec(
			state,
			baselineField,
			changesBeforeRevert[0],
		);
		expect(revertSpec).not.toBeNull();
		if (!revertSpec) throw new Error("expected revert transaction spec");
		state = state.update(revertSpec).state;
		const docAfterRevert = state.doc.toString();
		expect(docAfterRevert).toBe(baselineAfterAccept);
		expect(
			computeDiffChanges(state.field(baselineField), state.doc.toString()),
		).toHaveLength(0);

		// 4. Undo #1: undoes Revert -> restores "line 4 typed" while keeping Accept baseline.
		const undo1 = runCommand(state, undo);
		expect(undo1.ran).toBe(true);
		state = undo1.state;
		expect(state.doc.toString()).toBe(docAfterTyping);
		expect(state.field(baselineField)).toBe(baselineAfterAccept);

		// 5. Undo #2: undoes Accept -> emits commitBaselineEffect restoring initialBaseline!
		const undo2 = runCommand(state, undo);
		expect(undo2.ran).toBe(true);
		state = undo2.state;
		expect(state.doc.toString()).toBe(docAfterTyping);
		expect(state.field(baselineField)).toBe(initialBaseline);
		expect(
			undo2.transactions.some(
				(tr) =>
					tr.isUserEvent("undo") &&
					tr.effects.some(
						(e) => e.is(commitBaselineEffect) && e.value === initialBaseline,
					),
			),
		).toBe(true);

		// 6. Undo #3: undoes typing -> restores initialDoc.
		const undo3 = runCommand(state, undo);
		expect(undo3.ran).toBe(true);
		state = undo3.state;
		expect(state.doc.toString()).toBe(initialDoc);
		expect(state.field(baselineField)).toBe(initialBaseline);

		// 7. Redo #1: re-applies typing.
		const redo1 = runCommand(state, redo);
		expect(redo1.ran).toBe(true);
		state = redo1.state;
		expect(state.doc.toString()).toBe(docAfterTyping);

		// 8. Redo #2: re-applies Accept -> emits commitBaselineEffect with baselineAfterAccept!
		const redo2 = runCommand(state, redo);
		expect(redo2.ran).toBe(true);
		state = redo2.state;
		expect(state.field(baselineField)).toBe(baselineAfterAccept);
		expect(
			redo2.transactions.some(
				(tr) =>
					tr.isUserEvent("redo") &&
					tr.effects.some(
						(e) =>
							e.is(commitBaselineEffect) && e.value === baselineAfterAccept,
					),
			),
		).toBe(true);

		// 9. Redo #3: re-applies Revert -> restores docAfterRevert.
		const redo3 = runCommand(state, redo);
		expect(redo3.ran).toBe(true);
		state = redo3.state;
		expect(state.doc.toString()).toBe(docAfterRevert);
		expect(state.field(baselineField)).toBe(baselineAfterAccept);
	});
});
