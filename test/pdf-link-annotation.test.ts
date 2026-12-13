import { PluginRegistry, startLoadingDocument } from "@embedpdf/core";
import {
	PdfActionType,
	PdfAnnotationBorderStyle,
	PdfAnnotationSubtype,
	type PdfEngine,
	type PdfFreeTextAnnoObject,
	type PdfHighlightAnnoObject,
	type PdfLinkAnnoObject,
} from "@embedpdf/models";
import {
	AnnotationPlugin,
	AnnotationPluginPackage,
} from "@embedpdf/plugin-annotation";
import { InteractionManagerPluginPackage } from "@embedpdf/plugin-interaction-manager";
import { SelectionPluginPackage } from "@embedpdf/plugin-selection";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
	PASSIVE_LINK_RENDERER,
	PDF_LINK_ANNOTATION_CONFIG,
} from "@/components/viewer/pdf/layers/link-annotation";
import {
	PASSIVE_FREE_TEXT_RENDERER,
	PASSIVE_HIGHLIGHT_RENDERER,
} from "@/components/viewer/pdf/layers/reading-annotation-renderers";
import { HIGHLIGHT_OPACITY } from "@/lib/pdf/highlight/palette";

const rect = { origin: { x: 10, y: 20 }, size: { width: 100, height: 12 } };
const link: PdfLinkAnnoObject = {
	id: "link",
	type: PdfAnnotationSubtype.LINK,
	pageIndex: 0,
	rect,
	target: {
		type: "action",
		action: { type: PdfActionType.URI, uri: "https://example.com" },
	},
};
const highlight: PdfHighlightAnnoObject = {
	id: "highlight",
	type: PdfAnnotationSubtype.HIGHLIGHT,
	pageIndex: 0,
	rect,
	segmentRects: [rect],
	strokeColor: "#fcd34d",
};

describe("PDF reading link annotations", () => {
	it("blocks link selection in EmbedPDF while retaining editable highlights", async () => {
		// No PDFium calls: exercise the real plugin/store with auto-commit off.
		const registry = new PluginRegistry({} as PdfEngine);
		registry.registerPlugin(InteractionManagerPluginPackage);
		registry.registerPlugin(SelectionPluginPackage);
		registry.registerPlugin(AnnotationPluginPackage, {
			...PDF_LINK_ANNOTATION_CONFIG,
			autoCommit: false,
		});
		try {
			await registry.initialize();
			const plugin = registry.getPlugin<AnnotationPlugin>(AnnotationPlugin.id);
			if (!plugin) throw new Error("Annotation plugin did not initialize");
			for (const docId of ["original", "reloaded"]) {
				registry.getStore().dispatchToCore(startLoadingDocument(docId));
				const scope = plugin.provides().forDocument(docId);
				scope.createAnnotation(0, link);
				scope.createAnnotation(0, { ...link, id: "orphan", target: undefined });
				scope.createAnnotation(0, highlight);
				expect(scope.getAnnotations()).toHaveLength(3);
				expect(scope.isAnnotationInteractive(link)).toBe(false);
				expect(scope.isAnnotationInteractive(highlight)).toBe(true);
				scope.selectAnnotation(0, "link");
				scope.toggleSelection(0, "orphan");
				expect(scope.getSelectedAnnotationIds()).toEqual([]);
				scope.selectAnnotation(0, "highlight");
				expect(scope.getSelectedAnnotationIds()).toEqual(["highlight"]);
				scope.updateAnnotation(0, "highlight", { strokeColor: "#ff0000" });
				expect(scope.getAnnotationById("highlight")?.object.strokeColor).toBe(
					"#ff0000",
				);
				if (!link.target) throw new Error("Link fixture has no target");
				const result = await scope.navigateTarget(link.target).toPromise();
				expect(result).toEqual({ outcome: "uri", uri: "https://example.com" });
			}
		} finally {
			await registry.destroy();
		}
	});

	it("retains link borders in locked mode without rendering a navigation hit area", () => {
		const bordered = {
			...link,
			strokeStyle: PdfAnnotationBorderStyle.DASHED,
			strokeWidth: 1,
			strokeDashArray: [3, 2],
		};
		const props = {
			annotation: { object: bordered, commitState: "synced" as const },
			currentObject: bordered,
			scale: 2,
			isSelected: false,
			isEditing: false,
			pageIndex: 0,
			documentId: "original",
			appearanceActive: false,
		};
		const html = renderToStaticMarkup(
			PASSIVE_LINK_RENDERER.renderLocked?.(props),
		);
		expect(html).toContain("pointer-events-none");
		expect(html).toContain('stroke-dasharray="3,2"');
		expect(html).toContain('width="200"');
		expect(html).not.toContain("button");
		expect(html).not.toContain('fill="transparent"');
	});
});

describe("PDF native highlight paint", () => {
	const props = (overrides: Partial<PdfHighlightAnnoObject>) => ({
		annotation: {
			object: { ...highlight, ...overrides },
			commitState: "synced" as const,
		},
		currentObject: { ...highlight, ...overrides },
		scale: 1,
		isSelected: false,
		isEditing: false,
		pageIndex: 0,
		documentId: "original",
		appearanceActive: false,
	});

	it("paints an opaque native highlight at the reader's own weight", () => {
		// Preview / WPS write `/CA 1` and put the translucency in the
		// appearance stream's Multiply blend. PDFium rasterises that blend into
		// an opaque fill, so the highlight is normalised here or it hides the
		// glyphs under it.
		const html = renderToStaticMarkup(
			PASSIVE_HIGHLIGHT_RENDERER.render(props({ opacity: 1 }) as never),
		);
		expect(html).toContain(`opacity:${HIGHLIGHT_OPACITY}`);
	});

	it("keeps an already translucent highlight at its stored opacity", () => {
		const html = renderToStaticMarkup(
			PASSIVE_HIGHLIGHT_RENDERER.render(props({ opacity: 0.25 }) as never),
		);
		expect(html).toContain("opacity:0.25");
	});
});

describe("PDF native free text", () => {
	const freeText = {
		id: "free-text",
		type: PdfAnnotationSubtype.FREETEXT,
		pageIndex: 0,
		rect,
		contents: "中文文本框底部不该被裁掉",
		fontSize: 0,
		fontColor: "#111111",
	} as PdfFreeTextAnnoObject;

	it("paints a zero-size free-text box without clipping it", () => {
		const html = renderToStaticMarkup(
			PASSIVE_FREE_TEXT_RENDERER.render({
				annotation: { object: freeText, commitState: "synced" },
				currentObject: freeText,
				scale: 2,
				isSelected: false,
				isEditing: false,
				pageIndex: 0,
				documentId: "original",
				appearanceActive: false,
			}),
		);
		expect(html).toContain("overflow:visible");
		expect(html).toContain("font-size:24px");
		expect(html).toContain("中文文本框底部不该被裁掉");
		expect(html).not.toContain("contenteditable");
	});

	it("hides its own text when the appearance stream is showing", () => {
		const html = renderToStaticMarkup(
			PASSIVE_FREE_TEXT_RENDERER.render({
				annotation: { object: freeText, commitState: "synced" },
				currentObject: freeText,
				scale: 1,
				isSelected: false,
				isEditing: false,
				pageIndex: 0,
				documentId: "original",
				appearanceActive: true,
			}),
		);
		expect(html).toContain("opacity:0");
	});

	it("does not let a native free-text box be dragged", async () => {
		const registry = new PluginRegistry({} as PdfEngine);
		registry.registerPlugin(InteractionManagerPluginPackage);
		registry.registerPlugin(SelectionPluginPackage);
		registry.registerPlugin(AnnotationPluginPackage, {
			...PDF_LINK_ANNOTATION_CONFIG,
			autoCommit: false,
		});
		try {
			await registry.initialize();
			const plugin = registry.getPlugin<AnnotationPlugin>(AnnotationPlugin.id);
			if (!plugin) throw new Error("Annotation plugin did not initialize");
			registry.getStore().dispatchToCore(startLoadingDocument("notes"));
			const scope = plugin.provides().forDocument("notes");
			const tool = scope.findToolForAnnotation(freeText);
			expect(tool?.interaction.isDraggable).toBe(false);
			expect(tool?.interaction.isResizable).toBe(false);
			expect(scope.isAnnotationInteractive(highlight)).toBe(true);
		} finally {
			await registry.destroy();
		}
	});
});
