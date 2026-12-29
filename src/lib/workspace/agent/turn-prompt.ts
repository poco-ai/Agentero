/**
 * Pure assembly of an Agent turn prompt from composer inputs: context path /
 * selection / visual-annotation blocks, the final prompt string, merged image
 * payload, chat visual annotations, and the history title fallback.
 * No side effects — the send pipeline keeps session/ref mutation.
 */
import type { TFunction } from "i18next";
import {
	annotationAppendix,
	planAnnotationRefs,
	visualDraftsInAnnotationOrder,
} from "@/lib/agent/annotation-prompt";
import type { PromptImage } from "@/lib/agent/api";
import type { ChatVisualAnnotation } from "@/lib/agent/chat-state";
import {
	extractImageIds,
	extractSkillIds,
	hasTranscriptChips,
	inlineMarkupToPlain,
	stripInlineTokens,
} from "@/lib/agent/composer-inline-tokens";
import {
	plazaMentionPromptBlock,
	splitContextPaths,
} from "@/lib/agent/plaza-mention";
import {
	planSourceRefs,
	proseWithPromptMarkers,
	type SourceRef,
	sourceRefNumberMap,
} from "@/lib/agent/prompt-references";
import {
	isPdfVisualDraft,
	type VisualDraft,
} from "@/lib/agent/visual-context-store";
import { buildVisualAnnotationsPrompt } from "@/lib/pdf/agent-trace/prompt";

export type AssembleTurnPromptInput = {
	text: string;
	contextPaths: string[];
	visualDrafts: VisualDraft[];
	attachedImages: PromptImage[];
	isAcpCommand: boolean;
	/** Mention path → scratch full-text markdown path (plaza entries). */
	plazaScratchByPath?: ReadonlyMap<string, string> | null;
	/** Optional pre-planned inline source references (defaults to `planSourceRefs(text)`). */
	sourceRefs?: readonly SourceRef[];
	t: TFunction<"agent", undefined>;
};

export type AssembledTurnPrompt = {
	prompt: string;
	images: PromptImage[] | undefined;
	visualAnnotations: ChatVisualAnnotation[] | undefined;
	historyTitle: string;
};

export function assembleTurnPrompt({
	text,
	contextPaths,
	visualDrafts,
	attachedImages,
	isAcpCommand,
	plazaScratchByPath,
	sourceRefs: inputSourceRefs,
	t,
}: AssembleTurnPromptInput): AssembledTurnPrompt {
	const displayText = stripInlineTokens(text).trim();
	const sourceRefs = inputSourceRefs ?? planSourceRefs(text);
	const sourceNumbers = sourceRefNumberMap(sourceRefs);
	const annotationRefs = planAnnotationRefs(text);
	const inlineImageIds = extractImageIds(text);
	const orderedAttachedImages = (() => {
		if (inlineImageIds.length === 0) return attachedImages;
		const byId = new Map<string, PromptImage>();
		for (const image of attachedImages) {
			if (image.id && !byId.has(image.id)) byId.set(image.id, image);
		}
		const ordered: PromptImage[] = [];
		const usedIds = new Set<string>();
		for (const id of inlineImageIds) {
			const match = byId.get(id);
			if (!match) continue;
			ordered.push(match);
			usedIds.add(id);
		}
		for (const image of attachedImages) {
			if (image.id && usedIds.has(image.id)) continue;
			ordered.push(image);
		}
		return ordered;
	})();
	const imageOnlyTokens =
		inlineImageIds.length > 0 &&
		!displayText &&
		sourceRefs.length === 0 &&
		annotationRefs.length === 0 &&
		extractSkillIds(text).length === 0 &&
		!isAcpCommand;
	const prose = imageOnlyTokens
		? ""
		: proseWithPromptMarkers(text, { sourceNumbers });
	const draftsById = new Map(visualDrafts.map((draft) => [draft.id, draft]));
	// Older browser snapshots may have no marker. Keep their provenance on
	// resend even when other, positioned references exist in the message.
	if (annotationRefs.length > 0 && !isAcpCommand) {
		const referenced = new Set(
			annotationRefs.flatMap((ref) => (ref.kind === "visual" ? [ref.id] : [])),
		);
		for (const draft of visualDrafts) {
			if (draft.kind !== "browser" || referenced.has(draft.id)) continue;
			annotationRefs.push({
				kind: "visual",
				n: annotationRefs.length + 1,
				id: draft.id,
			});
			referenced.add(draft.id);
		}
	}
	const orderedVisualDrafts =
		annotationRefs.length > 0
			? visualDraftsInAnnotationOrder(annotationRefs, visualDrafts)
			: visualDrafts;
	const hasVisualDrafts = orderedVisualDrafts.length > 0;
	const hasAttachedImages = orderedAttachedImages.length > 0;
	const fallbackVisualPrompt = () =>
		orderedVisualDrafts.some((draft) => draft.kind === "browser")
			? annotationAppendix(
					orderedVisualDrafts.map((draft, index) => ({
						kind: "visual",
						n: index + 1,
						id: draft.id,
					})),
					draftsById,
					hasAttachedImages,
				)
			: buildVisualAnnotationsPrompt(
					orderedVisualDrafts.filter(isPdfVisualDraft).map((draft) => ({
						page: draft.page,
						comment: draft.comment,
					})),
				);

	const contextBlocks: string[] = [];
	// Plaza mentions are virtual paths with no file for the agent to read —
	// expand their metadata inline instead of the vault read-instruction list.
	const inlinePlazaPaths = sourceRefs
		.filter((ref) => ref.isPlaza)
		.map((ref) => ref.path);
	const { plazaPaths: contextPlazaPaths } = splitContextPaths(contextPaths);
	const plazaPaths = isAcpCommand
		? inlinePlazaPaths
		: [...new Set([...inlinePlazaPaths, ...contextPlazaPaths])];
	if (plazaPaths.length) {
		contextBlocks.push(
			plazaMentionPromptBlock({
				plazaPaths,
				scratchByPath: plazaScratchByPath,
				sourceNumbers,
				t,
			}),
		);
	}
	if (annotationRefs.length > 0) {
		const appendix = annotationAppendix(
			annotationRefs,
			draftsById,
			hasAttachedImages,
		);
		if (appendix) contextBlocks.push(appendix);
	}
	if (annotationRefs.length === 0 && hasVisualDrafts && !isAcpCommand) {
		contextBlocks.push(fallbackVisualPrompt());
	}

	const promptBodyParts: string[] = [];
	if (prose) promptBodyParts.push(prose);
	if (contextBlocks.length) {
		promptBodyParts.push(...contextBlocks);
	}
	const prompt =
		promptBodyParts.join("\n\n") ||
		(hasVisualDrafts && !isAcpCommand
			? fallbackVisualPrompt()
			: hasAttachedImages
				? t("composer.imageOnlyPrompt", {
						count: orderedAttachedImages.length,
					})
				: "");

	const visualImages = hasVisualDrafts
		? orderedVisualDrafts.map((draft) => draft.image)
		: [];
	const images =
		visualImages.length || orderedAttachedImages.length
			? [...visualImages, ...orderedAttachedImages]
			: undefined;

	const visualAnnotations: ChatVisualAnnotation[] | undefined = hasVisualDrafts
		? orderedVisualDrafts.map((draft) => {
				const common = {
					id: draft.id,
					comment: draft.comment,
					image: {
						data: draft.image.data,
						mimeType: draft.image.mimeType || "image/png",
					},
				};
				return draft.kind === "browser"
					? {
							...common,
							kind: "browser",
							source: structuredClone(draft.source),
						}
					: {
							...common,
							page: draft.page,
							paperPath: draft.paperPath,
							...(draft.visualKind ? { visualKind: draft.visualKind } : {}),
							...(draft.passage ? { passage: draft.passage } : {}),
							...(draft.quote ? { quote: draft.quote } : {}),
							...(draft.paperAbsPath
								? { paperAbsPath: draft.paperAbsPath }
								: {}),
							...(draft.sourcePdfKey
								? { sourcePdfKey: draft.sourcePdfKey }
								: {}),
							...(draft.rects.length
								? { rects: draft.rects.map((rect) => ({ ...rect })) }
								: {}),
						};
			})
		: undefined;

	const historyTitle =
		(hasTranscriptChips(text) ? inlineMarkupToPlain(text) : "") ||
		displayText ||
		orderedVisualDrafts.find((d) => d.comment.trim())?.comment.trim() ||
		(hasVisualDrafts
			? t("composer.visualAnnotationsTitle", {
					count: orderedVisualDrafts.length,
				})
			: hasAttachedImages
				? t("composer.attachedImagesTitle", {
						count: orderedAttachedImages.length,
					})
				: t("composer.visualAnnotation"));

	return { prompt, images, visualAnnotations, historyTitle };
}
