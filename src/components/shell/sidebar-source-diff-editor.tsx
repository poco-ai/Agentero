/**
 * Editable CodeMirror 6 Source Diff view for `SidebarDiffView`.
 *
 * Renders live file text in CodeMirror 6 (native IME support, unified
 * undo/redo history across typing, per-change Revert, and per-change Accept
 * via `invertedEffects`, line wrapping, syntax highlighting, single neutral
 * line-number gutter) and overlays live two-tier diff decorations computed
 * against `beforeText`:
 * - Inserted / modified lines: Tier-1 subtle emerald background on `.cm-line`
 *   (never the line-number gutter) + Tier-2 stronger emerald `Decoration.mark`
 *   on exact inserted CJK clauses/words.
 * - Deleted lines: non-editable `block: true` widgets above the matching line
 *   (or at EOF for trailing deletions) with Tier-1 red block background and
 *   Tier-2 red inline highlights.
 * - Per-change-group independent `Revert` / `Accept` buttons and
 *   `[data-diff-change-index]` markers for viewport-aware jump navigation.
 */

import {
	defaultKeymap,
	history,
	historyKeymap,
	invertedEffects,
	isolateHistory,
} from "@codemirror/commands";
import { json } from "@codemirror/lang-json";
import { python } from "@codemirror/lang-python";
import {
	defaultHighlightStyle,
	StreamLanguage,
	syntaxHighlighting,
} from "@codemirror/language";
import { yaml } from "@codemirror/legacy-modes/mode/yaml";
import {
	Compartment,
	EditorState,
	type Extension,
	Prec,
	type Range,
	StateEffect,
	StateField,
	Transaction,
} from "@codemirror/state";
import {
	Decoration,
	type DecorationSet,
	drawSelection,
	dropCursor,
	EditorView,
	highlightActiveLine,
	highlightSpecialChars,
	keymap,
	lineNumbers,
	WidgetType,
} from "@codemirror/view";
import { latex } from "codemirror-lang-latex";
import { useTheme } from "next-themes";
import { type RefObject, useEffect, useImperativeHandle, useRef } from "react";
import {
	markdownSourceHighlight,
	markdownSourceWithFrontmatter,
} from "@/components/editor/markdown-source-language";
import {
	editorChrome,
	editorColorScheme,
	editorSyntaxHighlight,
} from "@/components/viewer/text-editor-theme";
import {
	applyHunkAccept,
	applyHunkRevert,
	computeDiffChanges,
	type DiffChangeGroup,
	type DiffLine,
} from "@/lib/review/cjk-diff";
import {
	computeScrollTopForTarget,
	type VerticalBounds,
} from "@/lib/review/diff-navigation";

export interface SourceDiffEditorHandle {
	/** Measure scroll container and every change group's vertical bounds (handles CM6 virtualization). */
	measureChangeNavigation: () => {
		container: VerticalBounds;
		targets: VerticalBounds[];
	} | null;
	/** Scroll the CM6 scroller to a change group and briefly highlight it. */
	scrollToChange: (index: number, behavior?: ScrollBehavior) => void;
	/** Replace editor document content programmatically without recording undo history. */
	setDocContent: (nextText: string) => void;
}

type ActionConfig = {
	canMutateLive: boolean;
	busy: boolean;
	revertLabel: string;
	acceptLabel: string;
};

type ActionCallbacks = {
	onRevert: (change: DiffChangeGroup) => void;
	onAccept: (change: DiffChangeGroup) => void;
};

/** Non-history external baseline sync (e.g. initial load / reload). */
export const syncBaselineEffect = StateEffect.define<string>();
/** History-recorded baseline transition (per-change Accept, Undo, Redo). */
export const commitBaselineEffect = StateEffect.define<string>();

const setActionsConfigEffect = StateEffect.define<ActionConfig>();
const setHighlightedChangeEffect = StateEffect.define<number | null>();

/**
 * Compute the minimal character-range replacement between `fromText` and `toText`
 * so programmatic hunk reverts keep unrelated selections intact and record a
 * clean atomic undo step.
 */
export function minimalStringChange(
	fromText: string,
	toText: string,
): { from: number; to: number; insert: string } {
	let start = 0;
	const minLen = Math.min(fromText.length, toText.length);
	while (
		start < minLen &&
		fromText.charCodeAt(start) === toText.charCodeAt(start)
	) {
		start++;
	}
	let fromEnd = fromText.length;
	let toEnd = toText.length;
	while (
		fromEnd > start &&
		toEnd > start &&
		fromText.charCodeAt(fromEnd - 1) === toText.charCodeAt(toEnd - 1)
	) {
		fromEnd--;
		toEnd--;
	}
	return {
		from: start,
		to: fromEnd,
		insert: toText.slice(start, toEnd),
	};
}

/**
 * Create the baseline `StateField` paired with CM6 `invertedEffects` so
 * `commitBaselineEffect` transactions participate chronologically in the same
 * `history()` undo/redo stack as typing and hunk reverts.
 */
export function createBaselineHistoryExtension(initialBaseline: string): {
	baselineField: StateField<string>;
	extension: Extension;
} {
	const baselineField = StateField.define<string>({
		create: () => initialBaseline,
		update(val, tr) {
			for (const effect of tr.effects) {
				if (effect.is(commitBaselineEffect) || effect.is(syncBaselineEffect)) {
					return effect.value;
				}
			}
			return val;
		},
	});

	const baselineInverted = invertedEffects.of((tr) => {
		const effects: StateEffect<unknown>[] = [];
		const prevBaseline = tr.startState.field(baselineField);
		for (const effect of tr.effects) {
			if (effect.is(commitBaselineEffect) && effect.value !== prevBaseline) {
				effects.push(commitBaselineEffect.of(prevBaseline));
			}
		}
		return effects;
	});

	return {
		baselineField,
		extension: [baselineField, baselineInverted],
	};
}

/** Build an atomic, history-recorded transaction that reverts one change group. */
export function revertChangeTransactionSpec(
	state: EditorState,
	baselineField: StateField<string>,
	change: DiffChangeGroup,
) {
	const currentDoc = state.doc.toString();
	const currentBaseline = state.field(baselineField);
	const nextDoc = applyHunkRevert(currentBaseline, currentDoc, change);
	if (nextDoc === currentDoc) return null;
	return {
		changes: minimalStringChange(currentDoc, nextDoc),
		annotations: [Transaction.addToHistory.of(true), isolateHistory.of("full")],
	};
}

/** Build an atomic, history-recorded transaction that accepts one change group. */
export function acceptChangeTransactionSpec(
	state: EditorState,
	baselineField: StateField<string>,
	change: DiffChangeGroup,
) {
	const currentDoc = state.doc.toString();
	const currentBaseline = state.field(baselineField);
	const nextBaseline = applyHunkAccept(currentBaseline, currentDoc, change);
	if (nextBaseline === currentBaseline) return null;
	return {
		effects: commitBaselineEffect.of(nextBaseline),
		annotations: [Transaction.addToHistory.of(true), isolateHistory.of("full")],
	};
}

const yamlLanguage = StreamLanguage.define(yaml);

function languageExtensionForPath(relPath: string): Extension {
	const ext = relPath.toLowerCase().split(".").pop() ?? "";
	if (ext === "md" || ext === "mdx" || ext === "markdown") {
		return [markdownSourceWithFrontmatter, markdownSourceHighlight];
	}
	if (ext === "tex" || ext === "sty" || ext === "cls" || ext === "clo") {
		return [latex(), editorSyntaxHighlight];
	}
	if (ext === "json") {
		return [json(), editorSyntaxHighlight];
	}
	if (ext === "py") {
		return [python(), editorSyntaxHighlight];
	}
	if (ext === "yaml" || ext === "yml") {
		return [yamlLanguage, editorSyntaxHighlight];
	}
	return [
		syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
		editorSyntaxHighlight,
	];
}

function makeActionIconSvg(kind: "revert" | "accept"): SVGSVGElement {
	const ns = "http://www.w3.org/2000/svg";
	const svg = document.createElementNS(ns, "svg");
	svg.setAttribute("viewBox", "0 0 24 24");
	svg.setAttribute("fill", "none");
	svg.setAttribute("stroke", "currentColor");
	svg.setAttribute("stroke-width", "2");
	svg.setAttribute("stroke-linecap", "round");
	svg.setAttribute("stroke-linejoin", "round");
	svg.setAttribute("aria-hidden", "true");
	svg.style.width = "14px";
	svg.style.height = "14px";

	if (kind === "revert") {
		const p1 = document.createElementNS(ns, "path");
		p1.setAttribute("d", "M9 14 4 9l5-5");
		const p2 = document.createElementNS(ns, "path");
		p2.setAttribute(
			"d",
			"M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11",
		);
		svg.append(p1, p2);
	} else {
		const p = document.createElementNS(ns, "path");
		p.setAttribute("d", "M20 6 9 17l-5-5");
		svg.append(p);
	}
	return svg;
}

function buildActionBarDom(
	change: DiffChangeGroup,
	config: ActionConfig,
	callbacksRef: RefObject<ActionCallbacks>,
): HTMLElement {
	const bar = document.createElement("div");
	bar.className = "cm-diff-change-actions";
	bar.setAttribute("data-diff-group", String(change.index));
	bar.setAttribute("data-diff-actions-for", String(change.index));
	bar.contentEditable = "false";

	const makeBtn = (kind: "revert" | "accept") => {
		const btn = document.createElement("button");
		btn.type = "button";
		btn.className =
			kind === "revert"
				? "cm-diff-action-btn cm-diff-action-revert"
				: "cm-diff-action-btn cm-diff-action-accept";
		btn.disabled = config.busy;
		const label = kind === "revert" ? config.revertLabel : config.acceptLabel;
		btn.title = label;
		btn.setAttribute("aria-label", label);
		btn.append(makeActionIconSvg(kind));
		btn.addEventListener("mousedown", (e) => {
			e.preventDefault();
			e.stopPropagation();
		});
		btn.addEventListener("click", (e) => {
			e.preventDefault();
			e.stopPropagation();
			if (kind === "revert") {
				callbacksRef.current.onRevert(change);
			} else {
				callbacksRef.current.onAccept(change);
			}
		});
		return btn;
	};

	bar.append(makeBtn("revert"), makeBtn("accept"));
	return bar;
}

function lineSignature(lines: readonly DiffLine[]): string {
	return lines
		.map(
			(l) =>
				`${l.oldLineNo ?? ""}:${l.text}:${l.segments?.map((s) => `${s.kind[0]}${s.text.length}`).join(",") ?? ""}`,
		)
		.join("\u0001");
}

class DeletedBlockWidget extends WidgetType {
	readonly sig: string;

	constructor(
		readonly change: DiffChangeGroup,
		readonly config: ActionConfig,
		readonly highlighted: boolean,
		readonly callbacksRef: RefObject<ActionCallbacks>,
	) {
		super();
		this.sig = lineSignature(change.beforeLines);
	}

	override eq(other: DeletedBlockWidget): boolean {
		return (
			this.change.index === other.change.index &&
			this.change.rawOldStart === other.change.rawOldStart &&
			this.change.rawOldEnd === other.change.rawOldEnd &&
			this.change.rawNewStart === other.change.rawNewStart &&
			this.change.rawNewEnd === other.change.rawNewEnd &&
			this.config.canMutateLive === other.config.canMutateLive &&
			this.config.busy === other.config.busy &&
			this.config.revertLabel === other.config.revertLabel &&
			this.config.acceptLabel === other.config.acceptLabel &&
			this.highlighted === other.highlighted &&
			this.sig === other.sig
		);
	}

	override toDOM(): HTMLElement {
		const wrapper = document.createElement("div");
		wrapper.className = this.highlighted
			? "cm-diff-deleted-block cm-diff-highlighted"
			: "cm-diff-deleted-block";
		wrapper.setAttribute("data-diff-change-index", String(this.change.index));
		wrapper.setAttribute("data-diff-group", String(this.change.index));
		wrapper.contentEditable = "false";

		if (this.config.canMutateLive) {
			wrapper.classList.add("cm-diff-has-actions");
			wrapper.append(
				buildActionBarDom(this.change, this.config, this.callbacksRef),
			);
		}

		for (const line of this.change.beforeLines) {
			const row = document.createElement("div");
			row.className = "cm-diff-deleted-row";

			const sign = document.createElement("span");
			sign.className = "cm-diff-deleted-sign";
			sign.textContent = "\u2212";
			sign.setAttribute("aria-hidden", "true");

			const content = document.createElement("span");
			content.className = "cm-diff-deleted-text";
			if (line.segments && line.segments.length > 0) {
				for (const seg of line.segments) {
					if (seg.kind === "insert") continue;
					if (seg.kind === "delete") {
						const mark = document.createElement("span");
						mark.className = "cm-diff-inline-delete";
						mark.textContent = seg.text;
						content.append(mark);
					} else {
						content.append(document.createTextNode(seg.text));
					}
				}
			} else {
				content.textContent = line.text || "\u00a0";
			}

			row.append(sign, content);
			wrapper.append(row);
		}

		return wrapper;
	}

	override ignoreEvent(): boolean {
		return true;
	}
}

class InlineActionsWidget extends WidgetType {
	constructor(
		readonly change: DiffChangeGroup,
		readonly config: ActionConfig,
		readonly callbacksRef: RefObject<ActionCallbacks>,
	) {
		super();
	}

	override eq(other: InlineActionsWidget): boolean {
		return (
			this.change.index === other.change.index &&
			this.change.rawOldStart === other.change.rawOldStart &&
			this.change.rawOldEnd === other.change.rawOldEnd &&
			this.change.rawNewStart === other.change.rawNewStart &&
			this.change.rawNewEnd === other.change.rawNewEnd &&
			this.config.canMutateLive === other.config.canMutateLive &&
			this.config.busy === other.config.busy &&
			this.config.revertLabel === other.config.revertLabel &&
			this.config.acceptLabel === other.config.acceptLabel
		);
	}

	override toDOM(): HTMLElement {
		return buildActionBarDom(this.change, this.config, this.callbacksRef);
	}

	override ignoreEvent(): boolean {
		return true;
	}
}

export const sourceDiffTheme = Prec.highest(
	EditorView.theme({
		"&": {
			height: "100%",
			fontSize: "12px",
			backgroundColor: "var(--background)",
			color: "var(--foreground)",
		},
		"& .cm-scroller": {
			fontFamily: "var(--font-mono)",
			lineHeight: "1.6",
			overflowY: "auto",
		},
		"& .cm-content": {
			padding: "0.25rem 0 6rem 0",
		},
		"& .cm-gutters": {
			minWidth: "3rem",
			backgroundColor: "var(--background)",
			color: "color-mix(in oklab, var(--muted-foreground) 55%, transparent)",
			borderRight: "none",
		},
		"& .cm-lineNumbers .cm-gutterElement": {
			padding: "0 0.625rem 0 0.25rem",
			fontSize: "11px",
			fontVariantNumeric: "tabular-nums",
			backgroundColor: "var(--background)",
		},
		"& .cm-activeLineGutter": {
			backgroundColor: "var(--background)",
			color: "var(--muted-foreground)",
		},
		"& .cm-line": {
			padding: "0 0.75rem 0 0.5rem",
		},
		"& .cm-diff-line-has-actions": {
			position: "relative",
			paddingRight: "4.5rem",
		},
		"& .cm-diff-line-insert": {
			backgroundColor:
				"light-dark(rgb(16 185 129 / 0.10), rgb(16 185 129 / 0.15))",
		},
		"& .cm-diff-line-insert.cm-activeLine": {
			backgroundColor:
				"light-dark(rgb(16 185 129 / 0.13), rgb(16 185 129 / 0.19))",
		},
		"& .cm-diff-inline-insert": {
			backgroundColor:
				"light-dark(rgb(16 185 129 / 0.25), rgb(16 185 129 / 0.35))",
			borderRadius: "2px",
		},
		"& .cm-diff-deleted-block": {
			position: "relative",
			backgroundColor:
				"light-dark(rgb(239 68 68 / 0.10), rgb(239 68 68 / 0.15))",
			userSelect: "text",
		},
		"& .cm-diff-deleted-block.cm-diff-has-actions .cm-diff-deleted-row:first-of-type":
			{
				paddingRight: "4.5rem",
			},
		"& .cm-diff-deleted-row": {
			display: "grid",
			gridTemplateColumns: "1rem minmax(0, 1fr)",
			padding: "0 0.75rem 0 0.25rem",
			lineHeight: "1.6",
			color: "color-mix(in oklab, var(--foreground) 85%, transparent)",
		},
		"& .cm-diff-deleted-sign": {
			userSelect: "none",
			textAlign: "center",
			fontWeight: "500",
			color: "light-dark(rgb(220 38 38 / 0.80), rgb(248 113 113 / 0.80))",
		},
		"& .cm-diff-deleted-text": {
			whiteSpace: "pre-wrap",
			overflowWrap: "anywhere",
		},
		"& .cm-diff-inline-delete": {
			backgroundColor:
				"light-dark(rgb(239 68 68 / 0.25), rgb(239 68 68 / 0.35))",
			borderRadius: "2px",
			fontWeight: "500",
		},
		"& .cm-diff-change-actions": {
			position: "absolute",
			top: "2px",
			right: "6px",
			zIndex: "2",
			display: "inline-flex",
			alignItems: "center",
			gap: "2px",
			padding: "2px",
			borderRadius: "7px",
			border: "1px solid color-mix(in oklab, var(--border) 80%, transparent)",
			backgroundColor:
				"color-mix(in oklab, var(--background) 90%, transparent)",
			backdropFilter: "blur(4px)",
			userSelect: "none",
			opacity: "0",
			pointerEvents: "none",
			transform: "translateY(-1px) scale(0.97)",
			transition:
				"opacity 150ms cubic-bezier(0.23, 1, 0.32, 1), transform 150ms cubic-bezier(0.23, 1, 0.32, 1)",
		},
		'& .cm-diff-change-actions[data-hovered="true"], & .cm-diff-change-actions:focus-within':
			{
				opacity: "1",
				pointerEvents: "auto",
				transform: "translateY(0) scale(1)",
			},
		"@media (prefers-reduced-motion: reduce)": {
			"& .cm-diff-change-actions": {
				transition: "none",
				transform: "none",
			},
		},
		"& .cm-diff-action-btn": {
			display: "inline-flex",
			alignItems: "center",
			justifyContent: "center",
			width: "26px",
			height: "26px",
			borderRadius: "5px",
			border: "none",
			background: "transparent",
			color: "var(--muted-foreground)",
			cursor: "pointer",
			padding: "0",
			transition: "color 120ms ease, background-color 120ms ease",
		},
		"& .cm-diff-action-btn:disabled": {
			opacity: "0.4",
			cursor: "default",
		},
		"& .cm-diff-action-revert:hover:not(:disabled)": {
			color: "light-dark(rgb(220 38 38), rgb(248 113 113))",
			backgroundColor:
				"light-dark(rgb(239 68 68 / 0.12), rgb(239 68 68 / 0.18))",
		},
		"& .cm-diff-action-accept:hover:not(:disabled)": {
			color: "light-dark(rgb(5 150 105), rgb(52 211 153))",
			backgroundColor:
				"light-dark(rgb(16 185 129 / 0.12), rgb(16 185 129 / 0.18))",
		},
		"& .cm-diff-highlighted": {
			boxShadow:
				"inset 0 0 0 1px color-mix(in oklab, var(--primary) 45%, transparent)",
		},
	}),
);

function buildDiffDecorations(
	state: EditorState,
	changes: readonly DiffChangeGroup[],
	config: ActionConfig,
	highlighted: number | null,
	callbacksRef: RefObject<ActionCallbacks>,
): DecorationSet {
	if (changes.length === 0) return Decoration.none;

	const doc = state.doc;
	const ranges: Range<Decoration>[] = [];

	for (const group of changes) {
		const hasDeleted = group.beforeLines.length > 0;
		const hasInserted = group.afterLines.length > 0;
		const isHighlighted = highlighted === group.index;

		if (hasDeleted) {
			const isTrailing = group.rawNewStart >= doc.lines;
			const anchorPos = isTrailing
				? doc.length
				: doc.line(Math.max(1, group.rawNewStart + 1)).from;
			ranges.push(
				Decoration.widget({
					widget: new DeletedBlockWidget(
						group,
						config,
						isHighlighted,
						callbacksRef,
					),
					block: true,
					side: isTrailing ? 1 : -1,
				}).range(anchorPos),
			);
		}

		if (hasInserted) {
			for (let k = 0; k < group.afterLines.length; k++) {
				const lineNo = group.rawNewStart + k + 1;
				if (lineNo < 1 || lineNo > doc.lines) continue;
				const cmLine = doc.line(lineNo);
				const isFirstInserted = k === 0;
				const attachActionsOnLine =
					isFirstInserted && !hasDeleted && config.canMutateLive;
				const classes = ["cm-diff-line-insert"];
				if (attachActionsOnLine) classes.push("cm-diff-line-has-actions");
				if (isHighlighted) classes.push("cm-diff-highlighted");

				const attrs: Record<string, string> = {
					class: classes.join(" "),
					"data-diff-group": String(group.index),
				};
				if (isFirstInserted && !hasDeleted) {
					attrs["data-diff-change-index"] = String(group.index);
				}

				ranges.push(Decoration.line({ attributes: attrs }).range(cmLine.from));

				if (attachActionsOnLine) {
					ranges.push(
						Decoration.widget({
							widget: new InlineActionsWidget(group, config, callbacksRef),
							side: 1,
						}).range(cmLine.to),
					);
				}

				const afterLine = group.afterLines[k];
				if (afterLine.segments && afterLine.segments.length > 0) {
					let offset = 0;
					for (const seg of afterLine.segments) {
						if (seg.kind === "delete") continue;
						if (seg.kind === "insert" && seg.text.length > 0) {
							const from = cmLine.from + offset;
							const to = Math.min(cmLine.to, from + seg.text.length);
							if (from < to) {
								ranges.push(
									Decoration.mark({
										class: "cm-diff-inline-insert",
									}).range(from, to),
								);
							}
						}
						offset += seg.text.length;
					}
				}
			}
		}
	}

	return Decoration.set(ranges, true);
}

function measureChangeBounds(
	view: EditorView,
	group: DiffChangeGroup,
): VerticalBounds {
	const scrollEl = view.scrollDOM;
	const scrollRect = scrollEl.getBoundingClientRect();
	const scrollTop = scrollEl.scrollTop;
	const doc = view.state.doc;

	const hasInserted = group.afterLines.length > 0;
	const firstLineNo = Math.min(doc.lines, Math.max(1, group.rawNewStart + 1));
	const lastLineNo = hasInserted
		? Math.min(doc.lines, Math.max(firstLineNo, group.rawNewEnd))
		: firstLineNo;
	const startBlock = view.lineBlockAt(doc.line(firstLineNo).from);
	const endBlock = view.lineBlockAt(doc.line(lastLineNo).from);

	const domAnchor = scrollEl.querySelector<HTMLElement>(
		`[data-diff-change-index="${group.index}"]`,
	);
	if (domAnchor) {
		const rect = domAnchor.getBoundingClientRect();
		const domTop = rect.top - scrollRect.top + scrollTop;
		const domBottom = rect.bottom - scrollRect.top + scrollTop;
		return {
			top: domTop,
			bottom: hasInserted ? Math.max(domBottom, endBlock.bottom) : domBottom,
		};
	}

	if (group.rawNewStart >= doc.lines) {
		return { top: endBlock.bottom, bottom: endBlock.bottom + 24 };
	}
	return { top: startBlock.top, bottom: endBlock.bottom };
}

export function SidebarSourceDiffEditor({
	relPath,
	beforeText,
	value,
	canMutateLive,
	busy,
	revertLabel,
	acceptLabel,
	onChange,
	onBaselineChange,
	onSaveShortcut,
	onNavigationMetricsChange,
	onUserScroll,
	editorRef,
}: {
	relPath: string;
	beforeText: string;
	value: string;
	canMutateLive: boolean;
	busy: boolean;
	revertLabel: string;
	acceptLabel: string;
	/** Called whenever editable text changes (typing, Revert, or Undo/Redo). */
	onChange: (
		nextText: string,
		changes: DiffChangeGroup[],
		options?: { immediate?: boolean },
	) => void;
	/** Called whenever baseline changes via Accept or Undo/Redo of an Accept. */
	onBaselineChange: (nextBaseline: string) => void;
	onSaveShortcut: () => void;
	onNavigationMetricsChange: () => void;
	onUserScroll?: () => void;
	editorRef: RefObject<SourceDiffEditorHandle | null>;
}) {
	const { resolvedTheme } = useTheme();
	const isDark = resolvedTheme === "dark";

	const hostRef = useRef<HTMLDivElement | null>(null);
	const viewRef = useRef<EditorView | null>(null);
	const baselineFieldRef = useRef<StateField<string> | null>(null);
	const changesRef = useRef<DiffChangeGroup[]>([]);
	const highlightTimerRef = useRef<number | null>(null);
	const themeCompartmentRef = useRef(new Compartment());
	const languageCompartmentRef = useRef(new Compartment());
	const suppressingExternalSyncRef = useRef(false);
	const immediateDocSaveRef = useRef(false);
	const didAutoScrollRef = useRef(false);

	const onChangeRef = useRef(onChange);
	onChangeRef.current = onChange;
	const onBaselineChangeRef = useRef(onBaselineChange);
	onBaselineChangeRef.current = onBaselineChange;
	const onSaveRef = useRef(onSaveShortcut);
	onSaveRef.current = onSaveShortcut;
	const onNavChangeRef = useRef(onNavigationMetricsChange);
	onNavChangeRef.current = onNavigationMetricsChange;
	const onUserScrollRef = useRef(onUserScroll);
	onUserScrollRef.current = onUserScroll;

	const callbacksRef = useRef<ActionCallbacks>({
		onRevert: () => {},
		onAccept: () => {},
	});
	callbacksRef.current = {
		onRevert: (change) => {
			const view = viewRef.current;
			const baselineField = baselineFieldRef.current;
			if (!view || !baselineField) return;
			const spec = revertChangeTransactionSpec(
				view.state,
				baselineField,
				change,
			);
			if (!spec) return;
			immediateDocSaveRef.current = true;
			try {
				view.dispatch(spec);
			} finally {
				immediateDocSaveRef.current = false;
			}
			view.focus();
		},
		onAccept: (change) => {
			const view = viewRef.current;
			const baselineField = baselineFieldRef.current;
			if (!view || !baselineField) return;
			const spec = acceptChangeTransactionSpec(
				view.state,
				baselineField,
				change,
			);
			if (!spec) return;
			view.dispatch(spec);
			view.focus();
		},
	};

	const initialBeforeRef = useRef(beforeText);
	const initialValueRef = useRef(value);
	const initialConfigRef = useRef<ActionConfig>({
		canMutateLive,
		busy,
		revertLabel,
		acceptLabel,
	});
	const initialDarkRef = useRef(isDark);
	const initialRelPathRef = useRef(relPath);

	useImperativeHandle(
		editorRef,
		() => ({
			measureChangeNavigation() {
				const view = viewRef.current;
				if (!view) return null;
				const scrollEl = view.scrollDOM;
				const container: VerticalBounds = {
					top: scrollEl.scrollTop,
					bottom: scrollEl.scrollTop + scrollEl.clientHeight,
				};
				const targets = changesRef.current.map((group) =>
					measureChangeBounds(view, group),
				);
				return { container, targets };
			},
			scrollToChange(index: number, behavior: ScrollBehavior = "smooth") {
				const view = viewRef.current;
				if (!view) return;
				const group = changesRef.current[index];
				if (!group) return;
				const scrollEl = view.scrollDOM;
				const container: VerticalBounds = {
					top: scrollEl.scrollTop,
					bottom: scrollEl.scrollTop + scrollEl.clientHeight,
				};
				const targetBounds = measureChangeBounds(view, group);
				const nextTop = computeScrollTopForTarget(
					scrollEl.scrollTop,
					container,
					targetBounds,
				);
				scrollEl.scrollTo({ top: nextTop, behavior });

				view.dispatch({
					effects: setHighlightedChangeEffect.of(index),
					annotations: Transaction.addToHistory.of(false),
				});
				if (highlightTimerRef.current !== null) {
					window.clearTimeout(highlightTimerRef.current);
				}
				highlightTimerRef.current = window.setTimeout(() => {
					highlightTimerRef.current = null;
					viewRef.current?.dispatch({
						effects: setHighlightedChangeEffect.of(null),
						annotations: Transaction.addToHistory.of(false),
					});
				}, 900);
			},
			setDocContent(nextText: string) {
				const view = viewRef.current;
				if (!view) return;
				const current = view.state.doc.toString();
				if (current === nextText) return;
				suppressingExternalSyncRef.current = true;
				try {
					view.dispatch({
						changes: minimalStringChange(current, nextText),
						annotations: Transaction.addToHistory.of(false),
					});
				} finally {
					suppressingExternalSyncRef.current = false;
				}
			},
		}),
		[],
	);

	// Mount CodeMirror 6 once per editor instance.
	useEffect(() => {
		const host = hostRef.current;
		if (!host) return;

		const { baselineField, extension: baselineHistoryExt } =
			createBaselineHistoryExtension(initialBeforeRef.current);
		baselineFieldRef.current = baselineField;

		const actionsConfigField = StateField.define<ActionConfig>({
			create: () => initialConfigRef.current,
			update(val, tr) {
				for (const effect of tr.effects) {
					if (effect.is(setActionsConfigEffect)) return effect.value;
				}
				return val;
			},
		});

		const highlightedField = StateField.define<number | null>({
			create: () => null,
			update(val, tr) {
				for (const effect of tr.effects) {
					if (effect.is(setHighlightedChangeEffect)) return effect.value;
				}
				return val;
			},
		});

		const changesField = StateField.define<DiffChangeGroup[]>({
			create(state) {
				const list = computeDiffChanges(
					initialBeforeRef.current,
					state.doc.toString(),
				);
				changesRef.current = list;
				return list;
			},
			update(val, tr) {
				const baselineChanged = tr.effects.some(
					(e) => e.is(commitBaselineEffect) || e.is(syncBaselineEffect),
				);
				if (!tr.docChanged && !baselineChanged) return val;
				const baseline = tr.state.field(baselineField);
				const list = computeDiffChanges(baseline, tr.state.doc.toString());
				changesRef.current = list;
				return list;
			},
		});

		const decorationsField = StateField.define<DecorationSet>({
			create(state) {
				return buildDiffDecorations(
					state,
					state.field(changesField),
					state.field(actionsConfigField),
					state.field(highlightedField),
					callbacksRef,
				);
			},
			update(val, tr) {
				const needsRebuild =
					tr.docChanged ||
					tr.effects.some(
						(e) =>
							e.is(commitBaselineEffect) ||
							e.is(syncBaselineEffect) ||
							e.is(setActionsConfigEffect) ||
							e.is(setHighlightedChangeEffect),
					);
				if (!needsRebuild) return val;
				return buildDiffDecorations(
					tr.state,
					tr.state.field(changesField),
					tr.state.field(actionsConfigField),
					tr.state.field(highlightedField),
					callbacksRef,
				);
			},
			provide: (field) => EditorView.decorations.from(field),
		});

		const state = EditorState.create({
			doc: initialValueRef.current,
			extensions: [
				lineNumbers(),
				history(),
				drawSelection(),
				dropCursor(),
				highlightSpecialChars(),
				highlightActiveLine(),
				EditorView.lineWrapping,
				keymap.of([
					...defaultKeymap,
					...historyKeymap,
					{
						key: "Mod-s",
						run: () => {
							onSaveRef.current();
							return true;
						},
					},
				]),
				editorChrome,
				themeCompartmentRef.current.of(
					editorColorScheme(initialDarkRef.current),
				),
				languageCompartmentRef.current.of(
					languageExtensionForPath(initialRelPathRef.current),
				),
				sourceDiffTheme,
				baselineHistoryExt,
				actionsConfigField,
				highlightedField,
				changesField,
				decorationsField,
				EditorView.updateListener.of((update) => {
					let committedBaseline: string | null = null;
					for (const tr of update.transactions) {
						for (const effect of tr.effects) {
							if (effect.is(commitBaselineEffect)) {
								committedBaseline = effect.value;
							}
						}
					}

					if (
						committedBaseline !== null &&
						!suppressingExternalSyncRef.current
					) {
						onBaselineChangeRef.current(committedBaseline);
						onNavChangeRef.current();
					}

					if (update.docChanged && !suppressingExternalSyncRef.current) {
						const text = update.state.doc.toString();
						const latestChanges = update.state.field(changesField);
						const isUndoRedo = update.transactions.some(
							(tr) => tr.isUserEvent("undo") || tr.isUserEvent("redo"),
						);
						onChangeRef.current(text, latestChanges, {
							immediate: immediateDocSaveRef.current || isUndoRedo,
						});
						onNavChangeRef.current();
					} else if (
						update.geometryChanged ||
						update.transactions.some((tr) =>
							tr.effects.some((e) => e.is(syncBaselineEffect)),
						)
					) {
						onNavChangeRef.current();
					}
				}),
			],
		});

		const view = new EditorView({ state, parent: host });
		viewRef.current = view;

		let rafId: number | null = null;
		const scheduleNav = () => {
			if (rafId !== null) return;
			rafId = window.requestAnimationFrame(() => {
				rafId = null;
				onNavChangeRef.current();
			});
		};

		const handleUserScroll = () => {
			onUserScrollRef.current?.();
		};
		let hoveredGroup: string | null = null;
		let hoveredBar: HTMLElement | null = null;
		const clearHoveredGroup = () => {
			hoveredBar?.removeAttribute("data-hovered");
			hoveredBar = null;
			hoveredGroup = null;
		};
		const handlePointerMove = (e: PointerEvent) => {
			const target = e.target instanceof Element ? e.target : null;
			const hit = target?.closest<HTMLElement>("[data-diff-group]");
			const nextGroup = hit?.getAttribute("data-diff-group") ?? null;
			if (nextGroup === hoveredGroup) {
				if (nextGroup !== null && !hoveredBar?.isConnected) {
					const bar = view.dom.querySelector<HTMLElement>(
						`[data-diff-actions-for="${nextGroup}"]`,
					);
					if (bar) {
						bar.setAttribute("data-hovered", "true");
						hoveredBar = bar;
					}
				}
				return;
			}
			hoveredBar?.removeAttribute("data-hovered");
			hoveredBar = null;
			hoveredGroup = nextGroup;
			if (nextGroup !== null) {
				const bar = view.dom.querySelector<HTMLElement>(
					`[data-diff-actions-for="${nextGroup}"]`,
				);
				if (bar) {
					bar.setAttribute("data-hovered", "true");
					hoveredBar = bar;
				}
			}
		};

		view.dom.addEventListener("pointermove", handlePointerMove, {
			passive: true,
		});
		view.dom.addEventListener("pointerleave", clearHoveredGroup, {
			passive: true,
		});
		view.scrollDOM.addEventListener("scroll", scheduleNav, { passive: true });
		view.scrollDOM.addEventListener("wheel", handleUserScroll, {
			passive: true,
		});
		view.scrollDOM.addEventListener("touchstart", handleUserScroll, {
			passive: true,
		});
		let observer: ResizeObserver | null = null;
		if (typeof ResizeObserver !== "undefined") {
			observer = new ResizeObserver(scheduleNav);
			observer.observe(view.scrollDOM);
			observer.observe(view.contentDOM);
		}

		// Auto-scroll to the first change on initial open if it sits below the fold.
		const autoScrollRaf = window.requestAnimationFrame(() => {
			if (!didAutoScrollRef.current && changesRef.current.length > 0) {
				didAutoScrollRef.current = true;
				const scrollEl = view.scrollDOM;
				const container: VerticalBounds = {
					top: scrollEl.scrollTop,
					bottom: scrollEl.scrollTop + scrollEl.clientHeight,
				};
				const firstBounds = measureChangeBounds(view, changesRef.current[0]);
				if (
					firstBounds.top > container.bottom - 40 ||
					firstBounds.bottom < container.top + 8
				) {
					const nextTop = computeScrollTopForTarget(
						scrollEl.scrollTop,
						container,
						firstBounds,
					);
					scrollEl.scrollTo({ top: nextTop, behavior: "auto" });
				}
			}
			onNavChangeRef.current();
		});

		return () => {
			window.cancelAnimationFrame(autoScrollRaf);
			if (rafId !== null) window.cancelAnimationFrame(rafId);
			if (highlightTimerRef.current !== null) {
				window.clearTimeout(highlightTimerRef.current);
				highlightTimerRef.current = null;
			}
			clearHoveredGroup();
			view.dom.removeEventListener("pointermove", handlePointerMove);
			view.dom.removeEventListener("pointerleave", clearHoveredGroup);
			view.scrollDOM.removeEventListener("scroll", scheduleNav);
			view.scrollDOM.removeEventListener("wheel", handleUserScroll);
			view.scrollDOM.removeEventListener("touchstart", handleUserScroll);
			observer?.disconnect();
			view.destroy();
			viewRef.current = null;
			baselineFieldRef.current = null;
		};
	}, []);

	// Sync dark/light theme compartment.
	useEffect(() => {
		const view = viewRef.current;
		if (!view) return;
		view.dispatch({
			effects: themeCompartmentRef.current.reconfigure(
				editorColorScheme(isDark),
			),
			annotations: Transaction.addToHistory.of(false),
		});
	}, [isDark]);

	// Sync language compartment if relPath changes on an existing view.
	useEffect(() => {
		const view = viewRef.current;
		if (!view) return;
		view.dispatch({
			effects: languageCompartmentRef.current.reconfigure(
				languageExtensionForPath(relPath),
			),
			annotations: Transaction.addToHistory.of(false),
		});
	}, [relPath]);

	// Sync external baseline updates without polluting or clearing CM6 history.
	useEffect(() => {
		const view = viewRef.current;
		const baselineField = baselineFieldRef.current;
		if (!view || !baselineField) return;
		if (view.state.field(baselineField) === beforeText) return;
		suppressingExternalSyncRef.current = true;
		try {
			view.dispatch({
				effects: syncBaselineEffect.of(beforeText),
				annotations: Transaction.addToHistory.of(false),
			});
		} finally {
			suppressingExternalSyncRef.current = false;
		}
	}, [beforeText]);

	// Sync action button config (canMutateLive / busy / labels).
	useEffect(() => {
		const view = viewRef.current;
		if (!view) return;
		view.dispatch({
			effects: setActionsConfigEffect.of({
				canMutateLive,
				busy,
				revertLabel,
				acceptLabel,
			}),
			annotations: Transaction.addToHistory.of(false),
		});
	}, [canMutateLive, busy, revertLabel, acceptLabel]);

	// Sync external value updates without clobbering active typing/IME or history.
	useEffect(() => {
		const view = viewRef.current;
		if (!view) return;
		const current = view.state.doc.toString();
		if (current === value) return;
		suppressingExternalSyncRef.current = true;
		try {
			view.dispatch({
				changes: minimalStringChange(current, value),
				annotations: Transaction.addToHistory.of(false),
			});
		} finally {
			suppressingExternalSyncRef.current = false;
		}
	}, [value]);

	return (
		<div
			ref={hostRef}
			className="h-full min-h-0 w-full min-w-0 overflow-hidden bg-background"
		/>
	);
}
