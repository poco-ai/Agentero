import {
	PdfAnnotationSubtype,
	PdfBlendMode,
	type PdfFreeTextAnnoObject,
	type PdfHighlightAnnoObject,
	PdfTextAlignment,
	type PdfUnderlineAnnoObject,
} from "@embedpdf/models";
import type { BoxedAnnotationRenderer } from "@embedpdf/plugin-annotation/react";
import { PASSIVE_LINK_RENDERER } from "@/components/viewer/pdf/layers/link-annotation";
import { HIGHLIGHT_OPACITY } from "@/lib/pdf/highlight/palette";

export const PASSIVE_HIGHLIGHT_RENDERER: BoxedAnnotationRenderer = {
	id: "highlight",
	matches: (annotation) => annotation.type === PdfAnnotationSubtype.HIGHLIGHT,
	render: ({ currentObject, scale }) => {
		const highlight = currentObject as PdfHighlightAnnoObject;
		const rect = highlight.rect;
		const segments = highlight.segmentRects?.length
			? highlight.segmentRects
			: [rect];
		return (
			<>
				{segments.map((segment) => (
					<div
						key={`${highlight.id}-${segment.origin.x}-${segment.origin.y}-${segment.size.width}-${segment.size.height}`}
						aria-hidden="true"
						style={{
							position: "absolute",
							left: (segment.origin.x - rect.origin.x) * scale,
							top: (segment.origin.y - rect.origin.y) * scale,
							width: segment.size.width * scale,
							height: segment.size.height * scale,
							backgroundColor:
								highlight.strokeColor ?? highlight.color ?? "#fcd34d",
							// Native highlights (Preview, WPS, PDF Studio) write `/CA 1`
							// and rely on the appearance stream's Multiply blend for
							// translucency. PDFium rasterises that blend into an opaque
							// fill, so paint it at the reader's own highlight weight.
							opacity:
								(highlight.opacity ?? 1) >= 0.99
									? HIGHLIGHT_OPACITY
									: (highlight.opacity ?? HIGHLIGHT_OPACITY),
							pointerEvents: "none",
						}}
					/>
				))}
			</>
		);
	},
	zIndex: 0,
	defaultBlendMode: PdfBlendMode.Multiply,
	interactionDefaults: {
		isDraggable: false,
		isResizable: false,
		isRotatable: false,
	},
	useAppearanceStream: false,
};

/**
 * Solid bar under each selected line, matching the native `/Underline` tool.
 * The upstream renderer is equivalent, but this registry is the app's one
 * place for pointer-passive markup paint (and translation suppression).
 */
export const PASSIVE_UNDERLINE_RENDERER: BoxedAnnotationRenderer = {
	id: "underline",
	matches: (annotation) => annotation.type === PdfAnnotationSubtype.UNDERLINE,
	render: ({ currentObject, scale }) => {
		const underline = currentObject as PdfUnderlineAnnoObject;
		const rect = underline.rect;
		const segments = underline.segmentRects?.length
			? underline.segmentRects
			: [rect];
		return (
			<>
				{segments.map((segment) => (
					<div
						key={`${underline.id}-${segment.origin.x}-${segment.origin.y}-${segment.size.width}-${segment.size.height}`}
						aria-hidden="true"
						style={{
							position: "absolute",
							left: (segment.origin.x - rect.origin.x) * scale,
							top: (segment.origin.y - rect.origin.y) * scale,
							width: segment.size.width * scale,
							height: segment.size.height * scale,
							borderBottom: `2px solid ${
								underline.strokeColor ?? underline.color ?? "#fcd34d"
							}`,
							opacity: underline.opacity ?? 1,
							boxSizing: "border-box",
							pointerEvents: "none",
						}}
					/>
				))}
			</>
		);
	},
	zIndex: 0,
	interactionDefaults: {
		isDraggable: false,
		isResizable: false,
		isRotatable: false,
	},
	useAppearanceStream: false,
};

const NATIVE_FREE_TEXT_FONT_PX = 12;

function freeTextAlign(
	align: PdfTextAlignment | undefined,
): "left" | "center" | "right" {
	if (align === PdfTextAlignment.Center) return "center";
	if (align === PdfTextAlignment.Right) return "right";
	return "left";
}

/**
 * Preview and WPS free-text boxes often have no appearance stream, and PDFium
 * reads their `/DA` size as 0. The built-in renderer then clips the line box.
 * Paint the wording ourselves, and let it extend past the rect. When an
 * appearance stream does exist, this layer stays invisible and the stream shows.
 */
export const PASSIVE_FREE_TEXT_RENDERER: BoxedAnnotationRenderer = {
	id: "freeText",
	matches: (annotation) =>
		annotation.type === PdfAnnotationSubtype.FREETEXT &&
		annotation.intent !== "FreeTextCallout",
	render: ({ currentObject, scale, onClick, appearanceActive }) => {
		const text = currentObject as PdfFreeTextAnnoObject;
		const fontSize =
			text.fontSize > 0 ? text.fontSize : NATIVE_FREE_TEXT_FONT_PX;
		return (
			<div
				style={{
					position: "absolute",
					width: text.rect.size.width * scale,
					height: text.rect.size.height * scale,
					pointerEvents: onClick ? "auto" : "none",
					zIndex: 2,
					opacity: appearanceActive ? 0 : 1,
				}}
				onPointerDown={onClick}
			>
				<span
					style={{
						display: "block",
						color: text.fontColor,
						fontSize: fontSize * scale,
						fontFamily: "ui-sans-serif, system-ui, sans-serif",
						textAlign: freeTextAlign(text.textAlign),
						lineHeight: 1.35,
						whiteSpace: "pre-wrap",
						overflow: "visible",
						width: "100%",
					}}
				>
					{text.contents}
				</span>
			</div>
		);
	},
	zIndex: 2,
	interactionDefaults: {
		isDraggable: false,
		isResizable: false,
		isRotatable: false,
	},
	useAppearanceStream: true,
};

export const READING_ANNOTATION_RENDERERS: BoxedAnnotationRenderer[] = [
	PASSIVE_HIGHLIGHT_RENDERER,
	PASSIVE_UNDERLINE_RENDERER,
	PASSIVE_LINK_RENDERER,
	PASSIVE_FREE_TEXT_RENDERER,
];
