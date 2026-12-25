import { cleanPdfText } from "@/lib/core/pdf-text";

/** A display formula selected in a PDF, with any prose selected around it. */
export type FormulaPassage = {
	before?: string;
	/** Text layer of the formula. Its 2-D layout is already lost. */
	formula: string;
	after?: string;
};

/** The passage on one line, optionally with `mark` in place of the formula. */
export function formulaPassageText(
	{ before, formula, after }: FormulaPassage,
	mark = formula,
): string {
	return [before, mark, after]
		.filter(Boolean)
		.join(" ")
		.replace(/\s+/g, " ")
		.trim();
}

/** What a formula crop stands for, in text. Empty for other crops. */
export function formulaCropText({
	passage,
	quote,
}: {
	passage?: FormulaPassage;
	quote?: string;
}): string {
	return (
		(passage && formulaPassageText(passage)) ||
		cleanPdfText(quote ?? "")
			.replace(/\s+/g, " ")
			.trim()
	);
}
