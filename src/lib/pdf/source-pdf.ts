/**
 * Source-PDF scoping for paper-level marks.
 *
 * Every mark under `papers/<id>/marks/` is stored once per *paper folder*, but
 * a folder can hold several PDFs: the main paper, `attachments/<supp>.pdf`,
 * `translations/<lang>.pdf`, and any other PDF the reader opens from it. Ask
 * threads, translate records and visual marks all record the PDF they were
 * created on so page overlays and pins never replay on a sibling PDF.
 *
 * `MAIN_PDF_KEY` is the key of the paper's main PDF; records written before
 * this field existed (or by tools that do not know the source file) belong to
 * it. That keeps legacy data visible without a migration.
 */

export const MAIN_PDF_KEY = "main";

export type SourcePdfScoped = {
	/** Paper-relative PDF path or MAIN_PDF_KEY. */
	sourcePdfKey?: string;
};

/** Stored key, with legacy records attributed to the main PDF. */
export function sourcePdfKeyOf(mark: SourcePdfScoped): string {
	return mark.sourcePdfKey ?? MAIN_PDF_KEY;
}

export function markBelongsToPdf(
	mark: SourcePdfScoped,
	sourcePdfKey: string,
): boolean {
	return sourcePdfKeyOf(mark) === sourcePdfKey;
}

/** Keep only the marks created on the opened PDF (legacy → main). */
export function filterMarksForPdf<T extends SourcePdfScoped>(
	marks: readonly T[],
	sourcePdfKey: string,
): T[] {
	return marks.filter((mark) => markBelongsToPdf(mark, sourcePdfKey));
}
