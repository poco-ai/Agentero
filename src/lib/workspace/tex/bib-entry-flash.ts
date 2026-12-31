/**
 * Temporary line-range flash for BibTeX jump-to-source so clicking an audit
 * card highlights the entire `@type{key, ...}` entry and fades it out.
 */
import {
	type Extension,
	RangeSetBuilder,
	StateEffect,
	StateField,
	type Text,
} from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView } from "@codemirror/view";
import { parseBibEntries } from "@/lib/bibtex/parse";

export type BibFlashRange = { from: number; to: number; seq: number };

const FLASH_DURATION_MS = 1500;

export const flashBibEntryEffect = StateEffect.define<BibFlashRange | null>();

let flashSeq = 0;
const flashTimers = new WeakMap<EditorView, ReturnType<typeof setTimeout>>();

function buildFlashDecorations(doc: Text, range: BibFlashRange): DecorationSet {
	const from = Math.max(0, Math.min(range.from, doc.length));
	const to = Math.max(from, Math.min(range.to, doc.length));
	const startLine = doc.lineAt(from).number;
	const endLine = doc.lineAt(to > from ? to - 1 : to).number;
	const cls =
		range.seq % 2 === 0 ? "cm-bib-entry-flash" : "cm-bib-entry-flash-alt";
	const deco = Decoration.line({ attributes: { class: cls } });
	const builder = new RangeSetBuilder<Decoration>();
	for (let line = startLine; line <= endLine; line += 1) {
		builder.add(doc.line(line).from, doc.line(line).from, deco);
	}
	return builder.finish();
}

const bibEntryFlashField = StateField.define<DecorationSet>({
	create() {
		return Decoration.none;
	},
	update(value, tr) {
		let next = tr.docChanged ? value.map(tr.changes) : value;
		for (const effect of tr.effects) {
			if (effect.is(flashBibEntryEffect)) {
				next = effect.value
					? buildFlashDecorations(tr.state.doc, effect.value)
					: Decoration.none;
			}
		}
		return next;
	},
	provide: (field) => EditorView.decorations.from(field),
});

export function bibEntryFlashExtension(): Extension {
	return bibEntryFlashField;
}

/**
 * Locate the full `[from, to)` byte range of a `.bib` entry inside the live
 * document. Prefers an exact key + line match, then the closest key match (for
 * buffers edited since the last scan), then the entry enclosing `line`.
 */
export function findBibEntrySpan(
	doc: Text,
	line: number,
	key?: string,
): { from: number; to: number } | null {
	const entries = parseBibEntries(doc.toString());
	if (!entries.length) return null;
	const clampedLine = Math.min(Math.max(1, line), doc.lines);
	if (key) {
		const lower = key.toLowerCase();
		const byKey = entries.filter((entry) => entry.key.toLowerCase() === lower);
		if (byKey.length > 0) {
			let best = byKey[0];
			let bestDist = Math.abs(doc.lineAt(best.from).number - clampedLine);
			for (let i = 1; i < byKey.length; i += 1) {
				const dist = Math.abs(doc.lineAt(byKey[i].from).number - clampedLine);
				if (dist < bestDist) {
					best = byKey[i];
					bestDist = dist;
				}
			}
			return { from: best.from, to: best.to };
		}
	}
	const pos = doc.line(clampedLine).from;
	const enclosing = entries.find(
		(entry) => pos >= entry.from && pos < entry.to,
	);
	return enclosing ? { from: enclosing.from, to: enclosing.to } : null;
}

export function createBibFlashEffect(from: number, to: number) {
	return flashBibEntryEffect.of({ from, to, seq: ++flashSeq });
}

export function scheduleBibFlashClear(view: EditorView): void {
	const prev = flashTimers.get(view);
	if (prev) clearTimeout(prev);
	const timer = setTimeout(() => {
		flashTimers.delete(view);
		if (!view.dom.isConnected) return;
		view.dispatch({ effects: flashBibEntryEffect.of(null) });
	}, FLASH_DURATION_MS);
	flashTimers.set(view, timer);
}
