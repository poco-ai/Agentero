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

/**
 * Clamp high-opacity highlight fills down to the reader's highlight weight.
 * Native highlights (Preview, WPS, PDF Studio, Acrobat) commonly write `/CA 1`
 * or high alpha (`0.7`–`1`) and rely on Multiply blending for translucency.
 * Keeping lighter opacities intact preserves sentence hints (`0.14`) and
 * palette-specific weights (`0.35`).
 */
export function resolveHighlightOpacity(opacity: number | undefined): number {
	if (opacity === undefined || !Number.isFinite(opacity)) {
		return HIGHLIGHT_OPACITY;
	}
	if (opacity <= 0) return 0;
	return Math.min(opacity, HIGHLIGHT_OPACITY);
}

/**
 * Layer slot above paper rasters, citation hits (z-2) and translation cover
 * paper (z-3), and below text selection (z-5) and translated glyphs (z-6).
 * Setting zIndex on each AnnotationContainer instead of on an outer wrapper
 * lets light-paper `mix-blend-mode: multiply` blend directly with the page
 * rasters.
 */
const READING_ANNOTATION_Z_INDEX = 4;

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
							opacity: resolveHighlightOpacity(highlight.opacity),
							pointerEvents: "none",
						}}
					/>
				))}
			</>
		);
	},
	zIndex: READING_ANNOTATION_Z_INDEX,
	defaultBlendMode: PdfBlendMode.Multiply,
	containerStyle: (annotation) =>
		annotation.blendMode === undefined ||
		annotation.blendMode === PdfBlendMode.Normal
			? { mixBlendMode: "multiply" }
			: {},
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
	zIndex: READING_ANNOTATION_Z_INDEX,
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
					zIndex: READING_ANNOTATION_Z_INDEX,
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
	zIndex: READING_ANNOTATION_Z_INDEX,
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

const SUPPRESSIBLE_RENDERER_IDS = new Set([
	PASSIVE_HIGHLIGHT_RENDERER.id,
	PASSIVE_UNDERLINE_RENDERER.id,
]);

/**
 * Build the page's reading annotation renderers, hiding source highlights and
 * underlines already projected onto the translation overlay while preserving
 * links and native free-text boxes.
 */
export function readingAnnotationRenderers(
	hiddenSourceIds?: ReadonlySet<string>,
): BoxedAnnotationRenderer[] {
	if (!hiddenSourceIds || hiddenSourceIds.size === 0) {
		return READING_ANNOTATION_RENDERERS;
	}
	return READING_ANNOTATION_RENDERERS.map((renderer) => {
		if (!SUPPRESSIBLE_RENDERER_IDS.has(renderer.id)) return renderer;
		return {
			...renderer,
			render: (props) => {
				if (hiddenSourceIds.has(props.currentObject.id)) {
					return (
						<span className="pointer-events-none hidden" aria-hidden="true" />
					);
				}
				return renderer.render(props);
			},
		};
	});
}
