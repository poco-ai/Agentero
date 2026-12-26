import type { TFunction } from "i18next";
import { ImageIcon, ScanSearch } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ChatImageGallery } from "@/components/agent/chat-image-gallery";
import { formulaReferenceLabel } from "@/components/agent/quote-chip-label";
import type { PromptImage } from "@/lib/agent/api";
import { browserSourceLabel } from "@/lib/agent/browser-reference";
import type { ChatVisualAnnotation } from "@/lib/agent/chat-state";
import {
	formulaCropText,
	formulaPassageText,
} from "@/lib/agent/formula-passage";

type PdfAnnotation = Exclude<ChatVisualAnnotation, { kind: "browser" }>;

function promptImageSrc(image: PromptImage): string | null {
	if (!image.data) return null;
	return `data:${image.mimeType || "image/png"};base64,${image.data}`;
}

/**
 * Text shown with a formula crop: the prose selected around it, with the
 * formula named in place. The raw text of the formula has lost its layout, so
 * it only stands in for a missing image.
 */
function formulaDetailText(
	t: TFunction<"agent">,
	annotation: PdfAnnotation,
): string {
	if (!annotation.image.data) return formulaCropText(annotation);
	const { passage, page } = annotation;
	return passage?.before || passage?.after
		? formulaPassageText(passage, formulaReferenceLabel(t, page))
		: "";
}

/** Visual crops retain their page, source and comment in the shared image preview. */
export function ChatVisualAnnotations({
	annotations,
	className,
}: {
	annotations: ChatVisualAnnotation[];
	className?: string;
}) {
	const { t } = useTranslation("agent");
	return (
		<ChatImageGallery
			className={className}
			items={annotations.map((annotation, index) => {
				const browser = annotation.kind === "browser";
				const pageLabel = browser
					? t("composer.browserAnnotation")
					: t("composer.visualAnnotationPage", { page: annotation.page });
				const comment = annotation.comment.trim();
				const formula = !browser && annotation.visualKind === "formula";
				const formulaText = formula ? formulaDetailText(t, annotation) : "";
				const label =
					comment ||
					(browser
						? annotation.source.title || annotation.source.url
						: `${t("composer.visualAnnotation")} · ${pageLabel}`);
				return {
					id: annotation.id,
					src: promptImageSrc(annotation.image),
					openLabel: t("composer.visualAnnotationOpen"),
					accessibleLabel: t("composer.visualAnnotationOpenAria", {
						index: index + 1,
						label,
					}),
					title: t("composer.visualAnnotationDetailTitle", {
						index: index + 1,
					}),
					description: browser
						? browserSourceLabel(annotation.source)
						: `${pageLabel}${annotation.paperPath ? ` · ${annotation.paperPath}` : ""}`,
					previewAlt: browser
						? t("composer.browserAnnotationPreviewAlt")
						: t("composer.visualAnnotationPreviewAlt", {
								page: annotation.page,
							}),
					fallback: <ScanSearch className="size-3.5 text-muted-foreground" />,
					details: (
						<>
							{formulaText ? (
								<p className="whitespace-pre-wrap text-sm leading-6 text-foreground">
									{formulaText}
								</p>
							) : null}
							{/* A formula crop is a quotation: it has no note to miss. */}
							{comment || !formula ? (
								<div className="space-y-1">
									<p className="font-medium text-muted-foreground text-xs">
										{t("composer.visualAnnotationCommentLabel")}
									</p>
									<p className="whitespace-pre-wrap text-sm leading-6 text-foreground">
										{comment || t("composer.visualAnnotationNoComment")}
									</p>
								</div>
							) : null}
						</>
					),
				};
			})}
		/>
	);
}

/** General image attachments use the same thumbnail and preview interaction. */
export function ChatAttachedImages({
	images,
	className,
}: {
	images: PromptImage[];
	className?: string;
}) {
	const { t } = useTranslation("agent");
	return (
		<ChatImageGallery
			className={className}
			items={images.map((image, index) => ({
				id: `${image.mimeType}:${image.data.slice(0, 32)}:${index}`,
				src: promptImageSrc(image),
				openLabel: t("composer.attachedImageOpen"),
				accessibleLabel: t("composer.attachedImageOpenAria", {
					index: index + 1,
				}),
				title: t("composer.attachedImageDetailTitle", { index: index + 1 }),
				description: t("composer.attachedImagePreviewAlt", {
					index: index + 1,
				}),
				hideDescription: true,
				previewAlt: t("composer.attachedImagePreviewAlt", { index: index + 1 }),
				fallback: <ImageIcon className="size-3.5 text-muted-foreground" />,
			}))}
		/>
	);
}

/** Plain-text export of free text + visual comments (copy / edit seed). */
export function formatUserLineForCopy(line: {
	text: string;
	visualAnnotations?: ChatVisualAnnotation[];
	images?: PromptImage[];
}): string {
	const parts: string[] = [];
	const free = line.text.trim();
	if (free) parts.push(free);
	const visuals = line.visualAnnotations ?? [];
	if (visuals.length) {
		parts.push(
			...visuals.map((item, index) => {
				const comment = item.comment.trim();
				if (item.kind === "browser") {
					return `${index + 1}. ${browserSourceLabel(item.source)}${comment ? `\n${comment}` : ""}`;
				}
				const formula = formulaCropText(item);
				if (formula) {
					return `${index + 1}. (p.${item.page}) ${formula}${comment ? `\n${comment}` : ""}`;
				}
				return comment
					? `${index + 1}. ${comment}`
					: `${index + 1}. (p.${item.page})`;
			}),
		);
	}
	const images = line.images ?? [];
	if (images.length) {
		parts.push(
			images.length === 1
				? "(1 image attachment)"
				: `(${images.length} image attachments)`,
		);
	}
	return parts.join("\n");
}
