/** PDF highlight annotation model. */

import type {
	PdfHighlightAnnoObject,
	PdfUnderlineAnnoObject,
} from "@embedpdf/models";

export type PdfHighlightRect = {
	/** 0–1 relative to page box */
	x: number;
	y: number;
	w: number;
	h: number;
};

/**
 * Shape of a text-markup annotation. The palette is orthogonal: every shape
 * accepts the same five colors. `highlight` and `underline` are the shapes the
 * reader can create; unknown stored values degrade to `highlight`.
 */
export type PdfTextMarkupKind = "highlight" | "underline";

/** EmbedPDF annotation object for either text-markup shape. */
export type PdfTextMarkupAnnoObject =
	| PdfHighlightAnnoObject
	| PdfUnderlineAnnoObject;

export type ReaderSide = "source" | "translation";
export type ReaderAnchor = {
	block: string;
	side: ReaderSide;
	start: number;
	quote: string;
	before: string;
	after: string;
	source: string;
};

export type PdfHighlight = {
	readerAnchors?: ReaderAnchor[];
	version: 1;
	/** marks/ discriminator */
	kind: PdfTextMarkupKind;
	id: string;
	/** Vault-relative paper folder when known; else absolute hint */
	paperPath: string;
	createdAt: string;
	updatedAt: string;
	/** 1-based page number */
	page: number;
	/** Normalized rects covering the highlighted text */
	rects: PdfHighlightRect[];
	/** Highlighted source text */
	quote: string;
	/** Stored hex color (see pdf-highlight/palette); legacy keys map to default group. */
	color?: string;
	/** Zotero-style annotation note; non-empty means this highlight is an annotation */
	comment?: string;
	/**
	 * Page-fraction boxes of the translated text that was selected. Present
	 * only for highlights made on the translation overlay. English glyph boxes
	 * stay in `rects`.
	 */
	translatedRects?: PdfHighlightRect[];
	/** Source paint is only a locator for a partial translated selection. */
	sourceHint?: boolean;
	/**
	 * The annotation lives in the PDF file (Preview, WPS, …), so the reader can
	 * show it but never edit or delete it. Agentero does not write PDFs back.
	 */
	readOnly?: boolean;
};

/** App-specific metadata round-tripped through the annotation `custom` field. */
export type HighlightCustom = {
	readerAnchors?: PdfHighlight["readerAnchors"];
	app?: string;
	paletteKey?: string;
	quote?: string;
	/**
	 * Paper-relative PDF path or MAIN_PDF_KEY. Legacy annotations without this
	 * field belong to the main PDF. Sidecar `annotations.json` is paper-level,
	 * so the viewer only imports/paints the entries for the opened PDF.
	 */
	sourcePdfKey?: string;
	/**
	 * Page-fraction boxes of the translated selection on this annotation's
	 * page. Absent for a highlight made on the English text layer.
	 */
	translatedRects?: PdfHighlight["translatedRects"];
	/** False marks an exact selection even when its opacity matches a legacy hint. */
	sourceHint?: boolean;
	/**
	 * The annotation was copied out of the PDF on import so it can be edited
	 * here. The PDF file itself is left untouched.
	 */
	origin?: "pdf";
	/**
	 * Stable identity of that PDF annotation. PDFium's id changes every open
	 * when the file has no `/NM`, so the sidecar is matched by this key.
	 */
	adoptionKey?: string;
	/** The user deleted the adopted annotation. The PDF copy stays hidden. */
	deleted?: boolean;
};
