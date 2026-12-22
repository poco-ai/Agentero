/**
 * Comment-rail landing, selection comment draft lifecycle, comment-list merge,
 * and comment copy/chat actions for `PdfViewerInner`.
 */

import type { MutableRefObject } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
	PageAnnotationComment,
	SelectionCommentDraft,
	SelectionMenuState,
} from "@/components/viewer/pdf/types";
import type { PromptImage } from "@/lib/agent/api";
import {
	createSelectionContext,
	pinSelection,
} from "@/lib/agent/selection-store";
import { errorText } from "@/lib/core/error";
import type { PdfAskNormalizedRect } from "@/lib/pdf/ask/types";
import type { HighlightColor } from "@/lib/pdf/highlight/palette";
import type { PdfTextMarkupKind } from "@/lib/pdf/highlight/types";
import { selectionAnchorFromVisible } from "@/lib/pdf/layout/visible-selection-rects";
import { type NormalizedRect, pinFromRects } from "@/lib/pdf/selection";
import { copyTextToClipboard } from "@/lib/platform/clipboard";
import { notifyError } from "@/lib/platform/notify";
import { annotationWikilinkMarkdown } from "@/lib/wiki/annotation-link";
import { presentAgentComposer } from "@/lib/workspace/agent/composer-focus";

/**
 * How long the rail stays revealed after a note is confirmed in place, so the
 * reader sees which card the note became before the column tucks away again.
 */
const RAIL_LANDING_MS = 1200;

/** Identity of the selected text. Screen position is not part of it, so scrolling does not look like a new selection. */
function selectionCommentKey(menu: SelectionMenuState | null): string {
	if (!menu) return "";
	const glyph = menu.pages
		.map((page) => {
			const { origin, size } = page.rect;
			return `${page.pageIndex}:${origin.x}:${origin.y}:${size.width}:${size.height}`;
		})
		.join(";");
	const visible =
		menu.visiblePages
			?.map((page) =>
				page.rects
					.map(
						(rect) =>
							`${page.pageIndex}:${rect.x}:${rect.y}:${rect.w}:${rect.h}`,
					)
					.join(","),
			)
			.join(";") ?? "";
	return `${menu.anchor.quote}\u0000${menu.anchor.page}\u0000${glyph}\u0000${visible}`;
}

export function usePdfCommentRail({
	isRemotePaper,
	plainViewer,
	commentDisplay,
	commentWikiTarget,
	paperRelPath,
	paperAbsPath,
	sourcePdfKey,
	selectionMenu,
	closeSelectionMenu,
	selectionCommentEngagedRef,
	pageTextMapRef,
	commentsByPageBase,
	railEdit,
	captureRegion,
	saveVisualNote,
	handleCommitSelectionNote,
	handleVisualAddToChatById,
}: {
	isRemotePaper: boolean;
	plainViewer: boolean;
	commentDisplay: "gutter" | "rail";
	commentWikiTarget: string | null;
	paperRelPath: string | null;
	paperAbsPath: string | null;
	sourcePdfKey?: string;
	selectionMenu: SelectionMenuState | null;
	closeSelectionMenu: () => void;
	selectionCommentEngagedRef: MutableRefObject<boolean>;
	pageTextMapRef: MutableRefObject<Map<number, NormalizedRect[]>>;
	commentsByPageBase: Map<number, PageAnnotationComment[]>;
	railEdit: {
		id: string;
		pageIndex: number;
		anchorY: number;
		rects: NormalizedRect[];
		quote: string;
		comment: string;
		color: HighlightColor;
		kind: "highlight" | "visual";
		isNew?: boolean;
	} | null;
	captureRegion: (
		pageIndex: number,
		region: PdfAskNormalizedRect,
	) => Promise<PromptImage>;
	saveVisualNote: (
		page: number,
		rects: PdfAskNormalizedRect[],
		quote: string,
		elements: SelectionCommentDraft["visualElements"],
		comment: string,
		image: PromptImage,
	) => Promise<unknown>;
	handleCommitSelectionNote: (
		target: {
			pages: SelectionCommentDraft["pages"];
			quote: string;
			shape?: PdfTextMarkupKind;
			visiblePages?: SelectionCommentDraft["visiblePages"];
		},
		comment: string,
	) => void;
	handleVisualAddToChatById: (id: string) => void;
}) {
	const { t } = useTranslation("viewer");
	const [hoveredCommentId, setHoveredCommentId] = useState<string | null>(null);
	const [railLanding, setRailLanding] = useState<{ page: number } | null>(null);

	useEffect(() => {
		if (!railLanding) return;
		const leave = (event: Event) => {
			if ((event.target as Element | null)?.closest?.("[data-pdf-chrome]"))
				return;
			setRailLanding(null);
		};
		const timer = setTimeout(() => setRailLanding(null), RAIL_LANDING_MS);
		document.addEventListener("pointerdown", leave, true);
		document.addEventListener("wheel", leave, { capture: true, passive: true });
		return () => {
			clearTimeout(timer);
			document.removeEventListener("pointerdown", leave, true);
			document.removeEventListener("wheel", leave, true);
		};
	}, [railLanding]);

	const [selectionCommentDraft, setSelectionCommentDraft] =
		useState<SelectionCommentDraft | null>(null);
	const selectionCommentDraftRef = useRef(selectionCommentDraft);
	selectionCommentDraftRef.current = selectionCommentDraft;
	const selectionMenuRef = useRef(selectionMenu);
	selectionMenuRef.current = selectionMenu;
	const selectionCommentKeyValue = selectionCommentKey(selectionMenu);

	useEffect(() => {
		if (isRemotePaper || plainViewer || selectionCommentKeyValue) {
			selectionCommentEngagedRef.current = false;
			setSelectionCommentDraft(null);
		}
	}, [
		isRemotePaper,
		plainViewer,
		selectionCommentKeyValue,
		selectionCommentEngagedRef,
	]);

	const beginSelectionComment = useCallback(
		(draft: SelectionCommentDraft) => {
			selectionCommentEngagedRef.current = true;
			setRailLanding(null);
			setSelectionCommentDraft(
				draft.rects?.length
					? {
							...draft,
							pin: pinFromRects(
								draft.rects,
								pageTextMapRef.current.get(draft.page - 1),
							),
						}
					: draft,
			);
		},
		[pageTextMapRef, selectionCommentEngagedRef],
	);

	const handleMenuNote = useCallback(
		(shape: PdfTextMarkupKind = "highlight") => {
			const menu = selectionMenuRef.current;
			if (!menu?.pages.length || isRemotePaper || plainViewer) return;
			const visible = selectionAnchorFromVisible(menu.visiblePages ?? []);
			const shown = menu.visiblePages?.at(-1);
			beginSelectionComment({
				page: visible?.page ?? menu.anchor.page,
				anchorY: visible?.anchorY ?? menu.anchor.rects[0]?.y ?? 0,
				quote: menu.anchor.quote ?? "",
				shape,
				pages: menu.pages,
				visiblePages: menu.visiblePages,
				rects: shown?.rects.length ? shown.rects : menu.anchor.rects,
			});
			closeSelectionMenu();
		},
		[isRemotePaper, plainViewer, beginSelectionComment, closeSelectionMenu],
	);

	const handleSelectionCommentActiveChange = useCallback(
		(active: boolean) => {
			selectionCommentEngagedRef.current = active;
		},
		[selectionCommentEngagedRef],
	);

	const handleDismissSelectionComment = useCallback(() => {
		selectionCommentEngagedRef.current = false;
		setSelectionCommentDraft(null);
		setRailLanding(null);
		closeSelectionMenu();
	}, [closeSelectionMenu, selectionCommentEngagedRef]);

	const handleCommitSelectionComment = useCallback(
		(comment: string) => {
			const draft = selectionCommentDraftRef.current;
			selectionCommentEngagedRef.current = false;
			selectionCommentDraftRef.current = null;
			setSelectionCommentDraft(null);
			closeSelectionMenu();
			if (!draft) return;
			if (commentDisplay === "rail") {
				setRailLanding({ page: draft.page });
			}
			if (draft.visualRegion) {
				const rects = draft.rects?.length ? draft.rects : [draft.visualRegion];
				void captureRegion(draft.page - 1, draft.visualRegion).then(
					(image) =>
						saveVisualNote(
							draft.page,
							rects,
							draft.quote,
							draft.visualElements,
							comment,
							image,
						).catch((error) => notifyError(errorText(error))),
					() => notifyError(t("pdfExplain.cropFailed")),
				);
				return;
			}
			handleCommitSelectionNote(
				{
					pages: draft.pages,
					quote: draft.quote,
					shape: draft.shape,
					visiblePages: draft.visiblePages,
				},
				comment,
			);
		},
		[
			commentDisplay,
			captureRegion,
			saveVisualNote,
			handleCommitSelectionNote,
			closeSelectionMenu,
			selectionCommentEngagedRef,
			t,
		],
	);

	const commentsByPage = useMemo(() => {
		if (!railEdit) return commentsByPageBase;
		const page = railEdit.pageIndex + 1;
		const existing = commentsByPageBase.get(page);
		const alreadyListed = existing?.some((c) => c.id === railEdit.id);
		if (alreadyListed && !railEdit.isNew) return commentsByPageBase;
		if (alreadyListed && existing) {
			const next = new Map(commentsByPageBase);
			next.set(
				page,
				existing.map((comment) =>
					comment.id === railEdit.id ? { ...comment, isNew: true } : comment,
				),
			);
			return next;
		}
		const next = new Map(commentsByPageBase);
		next.set(page, [
			...(existing ?? []),
			{
				id: railEdit.id,
				pageIndex: railEdit.pageIndex,
				anchorY: railEdit.anchorY,
				rects: railEdit.rects,
				quote: railEdit.quote,
				comment: railEdit.comment,
				color: railEdit.color,
				kind: railEdit.kind,
				linkAlias: null,
				isNew: railEdit.isNew,
			},
		]);
		return next;
	}, [commentsByPageBase, railEdit]);

	const commentPageById = useMemo(() => {
		const map = new Map<string, number>();
		for (const [page, comments] of commentsByPage) {
			for (const comment of comments) map.set(comment.id, page);
		}
		return map;
	}, [commentsByPage]);

	const hoveredCommentPage = hoveredCommentId
		? (commentPageById.get(hoveredCommentId) ?? 0)
		: 0;

	const hasCommentsOnPage = useCallback(
		(pageNumber: number) => (commentsByPage.get(pageNumber)?.length ?? 0) > 0,
		[commentsByPage],
	);

	const handleCopyCommentLink = useCallback(
		(comment: PageAnnotationComment) => {
			if (!commentWikiTarget) return;
			void copyTextToClipboard(
				annotationWikilinkMarkdown({
					target: commentWikiTarget,
					id: comment.id,
					...(comment.linkAlias ? { alias: comment.linkAlias } : {}),
				}),
				{ successMessage: t("annotations.linkCopied") },
			);
		},
		[commentWikiTarget, t],
	);

	const handleCopyCommentEmbed = useCallback(
		(comment: PageAnnotationComment) => {
			if (!commentWikiTarget) return;
			void copyTextToClipboard(
				annotationWikilinkMarkdown({
					target: commentWikiTarget,
					id: comment.id,
					embed: true,
					...(comment.linkAlias ? { alias: comment.linkAlias } : {}),
				}),
				{ successMessage: t("annotations.embedCopied") },
			);
		},
		[commentWikiTarget, t],
	);

	const handleAddCommentToChat = useCallback(
		(comment: PageAnnotationComment) => {
			if (comment.kind === "visual") {
				handleVisualAddToChatById(comment.id);
				return;
			}
			const selection = createSelectionContext({
				text: comment.quote,
				sourcePath: paperRelPath ?? paperAbsPath ?? "PDF",
				origin: "pdf",
				page: comment.pageIndex + 1,
				rects: comment.rects,
				paperAbsPath: paperAbsPath ?? undefined,
				sourcePdfKey,
				comment: comment.comment,
			});
			if (!selection) return;
			pinSelection({ ...selection, id: `ann-${comment.id}` });
			presentAgentComposer({ preserveCaret: true });
		},
		[handleVisualAddToChatById, paperAbsPath, paperRelPath, sourcePdfKey],
	);

	return {
		hoveredCommentId,
		setHoveredCommentId,
		hoveredCommentPage,
		railLanding,
		selectionCommentDraft,
		commentsByPage,
		hasCommentsOnPage,
		beginSelectionComment,
		handleMenuNote,
		handleSelectionCommentActiveChange,
		handleDismissSelectionComment,
		handleCommitSelectionComment,
		handleCopyCommentLink,
		handleCopyCommentEmbed,
		handleAddCommentToChat,
	};
}
