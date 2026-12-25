/**
 * One-line label of a quote, shared by the composer's contenteditable DOM and
 * the React chip in sent messages. Math shows as its TeX source; the hover card
 * typesets it. CSS cuts the label to the chip.
 */
import type { TFunction } from "i18next";

import type { FormulaPassage } from "@/lib/agent/formula-passage";
import { formulaPassageText } from "@/lib/agent/formula-passage";
import { quoteMathSegments } from "@/lib/math/quote-math";

/** Prose kept before a display formula, so the formula is still in view. */
const LEAD_IN_CHARS = 24;

function collapse(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function leadIn(text: string): string {
	if (text.length <= LEAD_IN_CHARS) return text;
	const tail = text.slice(-LEAD_IN_CHARS);
	const space = tail.indexOf(" ");
	// Text without spaces, such as Chinese, is cut at the character.
	return `…${space >= 0 && space < LEAD_IN_CHARS / 2 ? tail.slice(space + 1) : tail}`;
}

/** Label for a formula that has no LaTeX. */
export function formulaReferenceLabel(
	t: TFunction<"agent", undefined>,
	page: number,
	passage?: FormulaPassage,
): string {
	const label = t("composer.formulaReference", { page });
	if (!passage) return label;
	const before = passage.before && leadIn(collapse(passage.before));
	return formulaPassageText({ ...passage, before }, label);
}

export function quoteChipLabel(
	quote: string,
	/** Quote of source code: its delimiters are shown as they are. */
	source = false,
): string {
	if (source) return collapse(quote);
	const segments = quoteMathSegments(quote);
	return collapse(
		segments
			.map((segment, index) => {
				if (segment.kind === "text") {
					const next = segments[index + 1];
					return index === 0 && next?.kind === "math" && next.display
						? `${leadIn(collapse(segment.value))} `
						: segment.value;
				}
				if (!segment.display) return `$${segment.tex}$`;
				return segment.tex.startsWith("\\begin{")
					? segment.tex
					: `\\[ ${segment.tex} \\]`;
			})
			.join(""),
	);
}
