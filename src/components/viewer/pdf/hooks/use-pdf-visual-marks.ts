/**
 * Region-crop visual marks for the EmbedPDF viewer.
 *
 * Note-only marks live in the right-rail comment card column; marks that carry
 * an Agent conversation but no note use a floating conversation card beside
 * their gutter pin. The "add to sidebar chat" action lives on the comment card.
 * This hook updates comments on saved marks, deletes marks,
 * and adds existing marks to the Agent composer.
 *
 * Boundaries:
 * - the persisted mark array lives in {@link usePdfMarksIo}: setters and the
 *   mirror ref are injected, never re-declared here;
 * - comment-rail edits are owned by {@link usePdfNoteEditor}; this hook only
 *   supplies the visual-specific writers.
 */

import { useCapability } from "@embedpdf/core/react";
import {
	type Dispatch,
	type RefObject,
	type SetStateAction,
	useCallback,
} from "react";
import { useTranslation } from "react-i18next";
import { addSelectionToChat } from "@/components/selection/add-selection-to-chat";
import type { PromptImage } from "@/lib/agent";
import { chatInputRecipient } from "@/lib/agent/chat-input-surface";
import { presentAgentComposer } from "@/lib/agent/composer-focus";
import { captureVisualDraftTarget } from "@/lib/agent/visual-context-store";
import { errorText } from "@/lib/core/error";
import { notifyError } from "@/lib/core/notify";
import {
	createNoteTrace,
	deletePdfVisualTrace,
	type PdfVisualSessionTrace,
	type PdfVisualTraceElement,
	writePdfVisualTrace,
} from "@/lib/pdf/agent-trace";
import { loadPdfVisualTraceImage } from "@/lib/pdf/agent-trace/image";
import type { PdfAskNormalizedRect } from "@/lib/pdf/ask/types";
import type {
	PdfHistoryPlugin,
	PdfHistoryScope,
} from "@/lib/pdf/highlight/history";

/** History topic for region-crop visual marks, beside the plugin's `annotations`. */
const VISUAL_MARK_HISTORY_TOPIC = "visual-marks";

/**
 * Record a visual mark creation on the shared PDF history stack so ⌘Z removes it
 * like a highlight does. The mark is already applied when this registers, hence
 * the skipped first `execute`; a later redo re-applies it from the captured trace.
 */
function registerVisualMarkUndo(
	history: PdfHistoryScope | undefined,
	trace: PdfVisualSessionTrace,
	apply: (trace: PdfVisualSessionTrace) => void,
	remove: (id: string) => void,
): void {
	if (!history) return;
	let applied = true;
	history.register(
		{
			execute() {
				if (applied) {
					applied = false;
					return;
				}
				apply(trace);
			},
			undo() {
				remove(trace.id);
			},
		},
		VISUAL_MARK_HISTORY_TOPIC,
	);
}

export type UsePdfVisualMarksOptions = {
	/** EmbedPDF document id, for the shared undo/redo stack. */
	docId: string;
	/** Sidecar root for `marks/<id>.json` (null for loose PDFs — nothing persists). */
	paperAbsPath: string | null;
	/** Vault-relative provenance for crops added to the composer. */
	paperRelPath: string | null;
	/** Paper-relative PDF path; scopes the mark to this file. */
	sourcePdfKey?: string;
	/** Persisted visual marks; owned by {@link usePdfMarksIo}. */
	visualTracesRef: RefObject<PdfVisualSessionTrace[]>;
	setVisualTraces: Dispatch<SetStateAction<PdfVisualSessionTrace[]>>;
	upsertVisualTrace: (trace: PdfVisualSessionTrace) => void;
};

export type PdfVisualMarks = {
	/** Save an element note only after the editor submits a comment. */
	saveVisualNote: (
		page: number,
		rects: PdfAskNormalizedRect[],
		quote: string,
		elements: PdfVisualTraceElement[] | undefined,
		comment: string,
		image: PromptImage,
	) => Promise<void>;
	/** Persist a comment by mark id (comment-rail in-place edit). */
	updateVisualComment: (id: string, comment: string) => void;
	/** Add an existing visual mark's crop to the Agent sidebar composer (#396). */
	handleVisualAddToChatById: (id: string) => void;
	/** Drop a mark from state + disk (also used by the imperative handle). */
	deleteVisualTraceById: (id: string) => void;
};

export function usePdfVisualMarks({
	docId,
	paperAbsPath,
	paperRelPath,
	sourcePdfKey,
	visualTracesRef,
	setVisualTraces,
	upsertVisualTrace,
}: UsePdfVisualMarksOptions): PdfVisualMarks {
	const { t } = useTranslation("viewer");
	const { provides: historyCap } = useCapability<PdfHistoryPlugin>("history");
	const history = historyCap?.forDocument(docId);

	const applyVisualTrace = useCallback(
		(trace: PdfVisualSessionTrace) => {
			upsertVisualTrace(trace);
			if (paperAbsPath) {
				void writePdfVisualTrace(paperAbsPath, trace).catch((error) =>
					notifyError(errorText(error)),
				);
			}
		},
		[paperAbsPath, upsertVisualTrace],
	);

	const removeVisualTrace = useCallback(
		(id: string) => {
			setVisualTraces((prev) => prev.filter((tr) => tr.id !== id));
			if (paperAbsPath) void deletePdfVisualTrace(paperAbsPath, id);
		},
		[paperAbsPath, setVisualTraces],
	);

	const saveVisualNote = useCallback<PdfVisualMarks["saveVisualNote"]>(
		async (page, rects, quote, elements, comment, image) => {
			const trace = createNoteTrace({
				paperPath: paperRelPath ?? paperAbsPath ?? "paper",
				sourcePdfKey,
				page,
				rects,
				quote,
				elements,
				comment,
				image,
			});
			if (paperAbsPath) await writePdfVisualTrace(paperAbsPath, trace);
			upsertVisualTrace(trace);
			registerVisualMarkUndo(
				history,
				trace,
				applyVisualTrace,
				removeVisualTrace,
			);
		},
		[
			applyVisualTrace,
			history,
			paperAbsPath,
			paperRelPath,
			removeVisualTrace,
			sourcePdfKey,
			upsertVisualTrace,
		],
	);

	/** Persist a comment by mark id (rail in-place edit). */
	const updateVisualComment = useCallback(
		(id: string, comment: string) => {
			const latest = visualTracesRef.current.find((tr) => tr.id === id);
			if (!latest) return;
			const next: PdfVisualSessionTrace = {
				...latest,
				comment: comment.trim(),
				updatedAt: new Date().toISOString(),
			};
			// Keep content invariant: need comment, agent, or crop image.
			if (
				!next.comment &&
				!next.agent &&
				!next.image?.path &&
				!next.image?.data
			) {
				return;
			}
			upsertVisualTrace(next);
			if (paperAbsPath) {
				void writePdfVisualTrace(paperAbsPath, next).catch((error) => {
					console.warn("[visual-mark] update comment failed", error);
					notifyError(errorText(error));
				});
			}
		},
		[paperAbsPath, upsertVisualTrace, visualTracesRef],
	);

	/** Add an existing visual mark's crop to the Agent sidebar composer (#396). */
	const handleVisualAddToChatById = useCallback(
		(id: string) => {
			const latest = visualTracesRef.current.find((tr) => tr.id === id);
			if (!latest) return;
			const target = captureVisualDraftTarget(chatInputRecipient());
			void (async () => {
				const image = await loadPdfVisualTraceImage(
					paperAbsPath ?? "",
					latest.image,
				);
				if (!image?.data) {
					notifyError(t("pdfExplain.cropFailed"));
					return;
				}
				const draft = target.addDraft({
					id: latest.id,
					paperPath:
						latest.paperPath || paperRelPath || paperAbsPath || "paper",
					paperAbsPath: paperAbsPath ?? undefined,
					page: latest.page,
					rects: latest.rects,
					comment: latest.comment,
					image: {
						data: image.data,
						mimeType: image.mimeType || "image/png",
					},
				});
				if (!draft) return;
				const recipient = target.currentRecipient();
				if (!recipient) return;
				if (latest.quote?.trim()) {
					addSelectionToChat(
						{
							text: latest.quote.trim(),
							sourcePath: paperRelPath ?? paperAbsPath ?? "PDF",
							origin: "pdf",
							page: latest.page,
							rects: latest.rects,
							paperAbsPath: paperAbsPath ?? undefined,
						},
						recipient,
					);
					return;
				}
				presentAgentComposer({
					preserveCaret: true,
					scopeId: recipient.scopeId,
					recipient,
				});
			})();
		},
		[paperAbsPath, paperRelPath, t, visualTracesRef],
	);

	const deleteVisualTraceById = removeVisualTrace;

	return {
		saveVisualNote,
		updateVisualComment,
		handleVisualAddToChatById,
		deleteVisualTraceById,
	};
}
