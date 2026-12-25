import {
	normalizeQuoteContext,
	quoteContextFromText,
} from "@/lib/agent/selection-context";
import { alignSourceHighlight } from "@/lib/pdf/highlight/word-alignment";
import { getLayoutDocumentResult } from "@/lib/pdf/layout/store";
import { loadSettings } from "@/lib/settings/store";
/**
 * Selection actions (highlight / note / copy / ask / add-to-chat / translate).
 *
 * The floating toolbar opens actions; notes are edited in the right rail.
 * Copy leaves the toolbar open.
 * Detection and menu state stay in {@link usePdfTextSelection}; each action's
 * real work belongs to its own cluster.
 */

import type { PageTextSlice, PdfPageGeometry, Size } from "@embedpdf/models";
import type { FormattedSelection } from "@embedpdf/plugin-selection/react";
import { useCallback, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { addSelectionToChat } from "@/components/selection/add-selection-to-chat";
import { useSelectionQuickChat } from "@/components/selection/use-selection-quick-chat";
import type { SelectionMenuState } from "@/components/viewer/pdf/types";
import type { PromptImage } from "@/lib/agent";
import { registerSelectionAddToChat } from "@/lib/agent/selection-quick-chat";
import type { PublishSelectionInput } from "@/lib/agent/selection-store";
import { addVisualDraftForRecipient } from "@/lib/agent/visual-context-store";
import { quoteMathSegments } from "@/lib/math/quote-math";
import type { PdfAskAnchor, PdfAskNormalizedRect } from "@/lib/pdf/ask/types";
import {
	type FormulaSelection,
	readFormulaSelection,
	resolveFormulaSelection,
} from "@/lib/pdf/formula-selection";
import {
	DEFAULT_HIGHLIGHT_COLOR,
	type HighlightColor,
} from "@/lib/pdf/highlight/palette";
import type { PdfTextMarkupKind } from "@/lib/pdf/highlight/types";
import type { VisibleSelectionPage } from "@/lib/pdf/layout/visible-selection-rects";
import { expandNormalizedRegion } from "@/lib/pdf/region";
import {
	displayFormulaExclusionRects,
	isInlineSelectionFormula,
} from "@/lib/pdf/selection-appearance";
import { copyTextToClipboard } from "@/lib/platform/clipboard";
import { vaultStore } from "@/lib/vault/store";
import { chatInputRecipient } from "@/lib/workspace/agent/chat-input-surface";
import { presentAgentComposer } from "@/lib/workspace/agent/composer-focus";

/** Breathing room around a formula crop, as a page fraction. */
const FORMULA_CROP_PADDING = 0.008;

export type UsePdfSelectionActionsOptions = {
	runAnnotationBatch: (action: () => void) => void;
	/** Placed menu; every action no-ops when null. */
	selectionMenu: SelectionMenuState | null;
	closeSelectionMenu: () => void;
	/** Highlights cluster writer. */
	createHighlights: (
		pages: FormattedSelection[],
		color: HighlightColor,
		quote: string,
		translatedPages?: readonly VisibleSelectionPage[],
		shape?: PdfTextMarkupKind,
	) => { pageIndex: number; id: string }[];
	/** Write the note body onto a freshly created highlight. */
	updateHighlightComment: (
		pageIndex: number,
		id: string,
		comment: string,
	) => void;
	docId: string;
	/** Ask cluster entry (creates an empty thread from the anchor). */
	startFromAnchor: (anchor: PdfAskAnchor, translation?: string) => void;
	/** Translate cluster entry (creates the record and starts the run). */
	translateSelection: (anchor: PdfAskAnchor) => void;
	paperRelPath: string | null;
	paperAbsPath: string | null;
	sourcePdfKey?: string;
	/** Page crop. Without it a formula with no LaTeX stays a text quote. */
	captureRegion?: (
		pageIndex: number,
		region: PdfAskNormalizedRect,
	) => Promise<PromptImage>;
	/** Glyph geometry and size of a page, when its text layer is loaded. */
	pageGeometry?: (
		pageIndex: number,
	) => { geometry: PdfPageGeometry | undefined; size: Size | null } | null;
	/** Text layer of each slice. */
	readText?: (slices: PageTextSlice[]) => Promise<string[]>;
};

/** The display formulas in a selection, or null when it is ordinary text. */
function selectedFormula(
	menu: SelectionMenuState,
	docId: string,
	pageGeometry: UsePdfSelectionActionsOptions["pageGeometry"],
): FormulaSelection | null {
	const { anchor } = menu;
	if (menu.pages.length !== 1 || menu.fromTranslation) return null;
	// The bilingual reader already quotes its formulas as TeX.
	const quoted = quoteMathSegments(anchor.quote ?? "");
	if (quoted.some((segment) => segment.kind === "math")) return null;
	const pageIndex = anchor.page - 1;
	const { geometry, size } = pageGeometry?.(pageIndex) ?? {};
	const regions = (getLayoutDocumentResult(docId)?.rawRegions ?? []).filter(
		(region) => region.pageIndex === pageIndex,
	);
	return resolveFormulaSelection({
		page: anchor.page,
		rects: anchor.rects,
		rawRegions: regions.filter(
			(region) => !isInlineSelectionFormula(region, geometry, regions),
		),
		detectedRects: geometry ? displayFormulaExclusionRects(geometry) : [],
		pageSize: size,
		geometry,
		textSlices: menu.textSlices?.filter(
			(slice) => slice.pageIndex === pageIndex,
		),
	});
}

export type PdfSelectionActions = {
	handleHighlight: (color: HighlightColor, shape: PdfTextMarkupKind) => void;
	/**
	 * Create a highlight + comment from a snapped selection draft. Used by the
	 * right-rail editor so typing can survive EmbedPDF clearing the live selection.
	 */
	handleCommitSelectionNote: (
		draft: {
			pages: FormattedSelection[];
			quote: string;
			shape?: PdfTextMarkupKind;
			visiblePages?: readonly VisibleSelectionPage[];
		},
		comment: string,
	) => void;
	handleMenuAsk: () => void;
	handleMenuAddToChat: () => boolean;
	handleMenuTranslate: () => void;
	/** Copies without a success toast. False when there is nothing to copy or the write fails. */
	handleMenuCopy: () => Promise<boolean>;
};

export function usePdfSelectionActions({
	runAnnotationBatch,
	selectionMenu,
	closeSelectionMenu,
	createHighlights,
	updateHighlightComment,
	docId,
	startFromAnchor,
	translateSelection,
	paperRelPath,
	paperAbsPath,
	sourcePdfKey,
	captureRegion,
	pageGeometry,
	readText,
}: UsePdfSelectionActionsOptions): PdfSelectionActions {
	// The right-rail note editor lives inside the page DOM. EmbedPDF often
	// clears the live selection on pointerdown before React re-renders, so
	// action handlers read this snapshot instead of the possibly-null state.
	const { t } = useTranslation("viewer");
	const selectionMenuRef = useRef(selectionMenu);
	selectionMenuRef.current = selectionMenu;

	const activeDoc = useRef(docId);
	useEffect(() => {
		activeDoc.current = docId;
		return () => {
			activeDoc.current = "";
		};
	}, [docId]);
	const saveMark = useCallback(
		async (
			draft: Parameters<PdfSelectionActions["handleCommitSelectionNote"]>[0],
			color: HighlightColor,
			comment?: string,
		) => {
			let { pages, quote, visiblePages, shape } = draft;
			const visible = visiblePages?.[0];
			if (
				visible?.sourcePair &&
				shape !== "underline" &&
				loadSettings().translate.dictionary.mode !== "off"
			) {
				const match = await alignSourceHighlight(visible);
				if (activeDoc.current !== docId) return;
				if (match) {
					pages = [match.page];
					quote = match.quote;
					visiblePages = [
						{ pageIndex: visible.pageIndex, rects: visible.rects },
					];
				}
			}
			const write = () => {
				const [first] = createHighlights(
					pages,
					color,
					quote,
					visiblePages,
					shape,
				);
				if (first && comment)
					updateHighlightComment(first.pageIndex, first.id, comment);
			};
			if (comment) runAnnotationBatch(write);
			else write();
		},
		[createHighlights, updateHighlightComment, runAnnotationBatch, docId],
	);

	const handleHighlight = useCallback(
		(color: HighlightColor, shape: PdfTextMarkupKind) => {
			const menu = selectionMenuRef.current;
			if (!menu?.pages.length) return;
			void saveMark(
				{
					pages: menu.pages,
					quote: menu.anchor.quote ?? "",
					visiblePages: menu.visiblePages,
					shape,
				},
				color,
			);
			closeSelectionMenu();
		},
		[saveMark, closeSelectionMenu],
	);

	const handleCommitSelectionNote = useCallback<
		PdfSelectionActions["handleCommitSelectionNote"]
	>(
		(draft, comment) => {
			const trimmed = comment.trim();
			if (!trimmed || !draft.pages.length) return;
			void saveMark(draft, DEFAULT_HIGHLIGHT_COLOR, trimmed);
			closeSelectionMenu();
		},
		[saveMark, closeSelectionMenu],
	);

	const handleMenuAsk = useCallback(() => {
		const menu = selectionMenuRef.current;
		if (!menu) return;
		const translatedRects = menu.visiblePages?.find(
			(page) => page.pageIndex === menu.anchor.page - 1,
		)?.rects;
		const anchor =
			translatedRects && translatedRects.length > 0
				? { ...menu.anchor, translatedRects }
				: menu.anchor;
		const translation = menu.pairedTranslation;
		closeSelectionMenu();
		startFromAnchor(anchor, translation);
	}, [startFromAnchor, closeSelectionMenu]);

	// ⌘K Quick chat — only while this viewer's selection toolbar is armed.
	useSelectionQuickChat(() => selectionMenuRef.current != null, handleMenuAsk);

	const handleMenuAddToChat = useCallback(() => {
		const menu = selectionMenuRef.current;
		if (!menu) return false;
		const anchor = menu.anchor;
		const quote = anchor.quote?.trim();
		const paired = menu.pairedTranslation;
		const formula = quote ? selectedFormula(menu, docId, pageGeometry) : null;
		closeSelectionMenu();
		if (!quote) return false;
		const regions = getLayoutDocumentResult(docId)?.regions ?? [];
		const matches = regions.filter(
			(region) =>
				region.pageIndex === anchor.page - 1 && region.text?.includes(quote),
		);
		const regionContext =
			matches.length === 1
				? quoteContextFromText(matches[0]?.text ?? "", quote)
				: { status: "unavailable" as const };
		const context = paired
			? normalizeQuoteContext({ ...regionContext, translation: paired })
			: regionContext;
		// Pin the quote directly: no intermediate comment step. Page geometry
		// travels with the chip so the next Agent turn can write its pin.
		const paperPath = paperRelPath ?? paperAbsPath ?? "PDF";
		const selection: PublishSelectionInput = {
			text: quote,
			sourcePath: paperPath,
			origin: "pdf",
			context,
			page: anchor.page,
			rects: anchor.rects,
			paperAbsPath: paperAbsPath ?? undefined,
			sourcePdfKey,
		};
		if (!formula) {
			addSelectionToChat(selection);
			return true;
		}
		// The click's tab owns the quote, even if the user switches Agent tabs
		// before the page image is ready.
		const recipient = chatInputRecipient();
		const { vaultPath } = vaultStore.getState();
		const read = async () => {
			const { passage, quoteMarkdown } = await readFormulaSelection(
				formula,
				quote,
				readText,
			);
			if (quoteMarkdown || !captureRegion) return { quoteMarkdown };
			const image = await captureRegion(
				anchor.page - 1,
				expandNormalizedRegion(formula.bbox, FORMULA_CROP_PADDING),
			);
			return { passage, image };
		};
		void read().then(
			({ quoteMarkdown, passage, image }) => {
				if (vaultStore.getState().vaultPath !== vaultPath) return;
				if (!image) {
					addSelectionToChat({ ...selection, quoteMarkdown }, recipient);
					return;
				}
				addVisualDraftForRecipient(
					{
						paperPath,
						paperAbsPath: paperAbsPath ?? undefined,
						page: anchor.page,
						rects: anchor.rects,
						image,
						visualKind: "formula",
						quote,
						passage,
						sourcePdfKey,
					},
					recipient,
				);
				presentAgentComposer({
					preserveCaret: true,
					scopeId: recipient.scopeId,
					recipient,
				});
			},
			() => {
				// A failed crop or a closed PDF still leaves the quoted text.
				if (vaultStore.getState().vaultPath !== vaultPath) return;
				addSelectionToChat(selection, recipient);
			},
		);
		return true;
	}, [
		captureRegion,
		closeSelectionMenu,
		docId,
		pageGeometry,
		paperRelPath,
		paperAbsPath,
		readText,
		sourcePdfKey,
	]);

	useEffect(
		() => registerSelectionAddToChat(handleMenuAddToChat),
		[handleMenuAddToChat],
	);

	const handleMenuTranslate = useCallback(() => {
		const menu = selectionMenuRef.current;
		if (!menu || menu.fromTranslation) return;
		const anchor = menu.anchor;
		closeSelectionMenu();
		translateSelection(anchor);
	}, [closeSelectionMenu, translateSelection]);

	const handleMenuCopy = useCallback(async () => {
		const menu = selectionMenuRef.current;
		if (!menu) return false;
		const quote = (menu.copyText ?? menu.anchor.quote)?.trim();
		if (!quote) return false;
		// Leave the toolbar and the PDFium selection in place. The button
		// swaps to a check; do not toast success or clear the selection.
		return copyTextToClipboard(quote, {
			errorMessage: t("selection.copyFailed"),
		});
	}, [t]);

	return {
		handleHighlight,
		handleCommitSelectionNote,
		handleMenuAsk,
		handleMenuAddToChat,
		handleMenuTranslate,
		handleMenuCopy,
	};
}
