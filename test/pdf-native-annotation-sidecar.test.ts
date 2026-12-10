// @vitest-environment happy-dom

/**
 * PDF annotations are copied into `marks/annotations.json` so they can be
 * edited. The PDF file is not written. The copy keeps the position key,
 * because PDFium's id changes every open when the file has no `/NM`.
 */
import {
	PluginRegistry,
	setDocumentLoaded,
	startLoadingDocument,
} from "@embedpdf/core";
import {
	PdfAnnotationSubtype,
	type PdfDocumentObject,
	type PdfEngine,
	PdfTaskHelper,
} from "@embedpdf/models";
import {
	type AnnotationPlugin,
	AnnotationPluginPackage,
} from "@embedpdf/plugin-annotation";
import { InteractionManagerPluginPackage } from "@embedpdf/plugin-interaction-manager";
import { SelectionPluginPackage } from "@embedpdf/plugin-selection";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import {
	type PdfHighlights,
	usePdfHighlights,
} from "@/components/viewer/pdf/hooks/use-pdf-highlights";
import { loadAnnotationItems } from "@/lib/pdf/highlight/annotation-store";

vi.mock("@/lib/core/notify", () => ({ notifyError: vi.fn() }));
vi.mock("@/lib/vault/file-change-gate", () => ({
	listenVaultFileChangedGated: () => () => {},
}));

const nativeHighlight = {
	id: "pdfium-native-id",
	pageIndex: 0,
	type: PdfAnnotationSubtype.HIGHLIGHT,
	rect: { origin: { x: 10, y: 20 }, size: { width: 50, height: 10 } },
	segmentRects: [{ origin: { x: 10, y: 20 }, size: { width: 50, height: 10 } }],
	strokeColor: "#f9cd59",
	color: "#f9cd59",
	opacity: 1,
	author: "Preview",
	contents: "",
};

it("adopts a PDF highlight into the sidecar and keeps the edited note", async () => {
	const registry = new PluginRegistry({
		getAllAnnotations: () => PdfTaskHelper.resolve({ 0: [nativeHighlight] }),
		createPageAnnotation: () => PdfTaskHelper.resolve(true),
		updatePageAnnotation: () => PdfTaskHelper.resolve(true),
		removePageAnnotation: () => PdfTaskHelper.resolve(true),
	} as unknown as PdfEngine);
	registry.registerPlugin(InteractionManagerPluginPackage);
	registry.registerPlugin(SelectionPluginPackage);
	registry.registerPlugin(AnnotationPluginPackage);
	await registry.initialize();
	const annotationCap = registry
		.getPlugin<AnnotationPlugin>("annotation")
		?.provides();
	if (!annotationCap) throw new Error("Missing annotations");
	const docId = "native-sidecar";
	const doc = {
		id: docId,
		pageCount: 1,
		pages: [{ index: 0, size: { width: 600, height: 800 } }],
	} as PdfDocumentObject;
	registry.getStore().dispatchToCore(startLoadingDocument(docId));
	registry.getStore().dispatchToCore(setDocumentLoaded(docId, doc));
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 20));
	});
	const paperAbsPath = "/test-vault/papers/native-sidecar";
	const docCap = {
		getDocument: () => doc,
	} as Parameters<typeof usePdfHighlights>[0]["docCap"];
	const onHighlightsChangeRef = { current: vi.fn() };
	let hooks: PdfHighlights | undefined;
	function Viewer() {
		hooks = usePdfHighlights({
			annotationCap,
			docCap,
			docId,
			paperAbsPath,
			paperKey: "papers/native-sidecar",
			totalPages: 1,
			onHighlightsChangeRef,
		});
		return null;
	}
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	try {
		await act(async () => root.render(createElement(Viewer)));
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		expect(hooks?.highlights.map((item) => item.id)).toEqual([
			"pdfium-native-id",
		]);
		expect(hooks?.isSidecarAnnotation("pdfium-native-id")).toBe(true);
		expect(hooks?.highlights[0]?.readOnly).toBeUndefined();

		await act(async () => {
			hooks?.updateHighlightComment(0, "pdfium-native-id", "my note");
		});
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 30));
		});
		await act(async () => root.unmount());
		const saved = await loadAnnotationItems(paperAbsPath);
		expect(saved).toHaveLength(1);
		expect(saved[0]?.annotation).toMatchObject({
			id: "pdfium-native-id",
			contents: "my note",
			custom: { app: "agentero", origin: "pdf" },
		});
	} finally {
		await act(async () => root.unmount());
		container.remove();
		await registry.destroy();
	}
});

it("adopts a PDF highlight that arrives after the viewer is already open", async () => {
	let release: (() => void) | undefined;
	const registry = new PluginRegistry({
		getAllAnnotations: () => ({
			wait(resolved: (value: { 0: (typeof nativeHighlight)[] }) => void) {
				release = () => resolved({ 0: [nativeHighlight] });
			},
		}),
		createPageAnnotation: () => PdfTaskHelper.resolve(true),
		updatePageAnnotation: () => PdfTaskHelper.resolve(true),
		removePageAnnotation: () => PdfTaskHelper.resolve(true),
	} as unknown as PdfEngine);
	registry.registerPlugin(InteractionManagerPluginPackage);
	registry.registerPlugin(SelectionPluginPackage);
	registry.registerPlugin(AnnotationPluginPackage);
	await registry.initialize();
	const annotationCap = registry
		.getPlugin<AnnotationPlugin>("annotation")
		?.provides();
	if (!annotationCap) throw new Error("Missing annotations");
	const docId = "native-sidecar-late";
	const doc = {
		id: docId,
		pageCount: 1,
		pages: [{ index: 0, size: { width: 600, height: 800 } }],
	} as PdfDocumentObject;
	registry.getStore().dispatchToCore(startLoadingDocument(docId));
	registry.getStore().dispatchToCore(setDocumentLoaded(docId, doc));
	const paperAbsPath = "/test-vault/papers/native-sidecar-late";
	const docCap = {
		getDocument: () => doc,
	} as Parameters<typeof usePdfHighlights>[0]["docCap"];
	const onHighlightsChangeRef = { current: vi.fn() };
	let hooks: PdfHighlights | undefined;
	function Viewer() {
		hooks = usePdfHighlights({
			annotationCap,
			docCap,
			docId,
			paperAbsPath,
			paperKey: "papers/native-sidecar-late",
			totalPages: 1,
			onHighlightsChangeRef,
		});
		return null;
	}
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	try {
		await act(async () => root.render(createElement(Viewer)));
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		expect(hooks?.isSidecarAnnotation("pdfium-native-id")).toBe(false);
		if (!release) throw new Error("annotation load was not requested");
		await act(async () => {
			release?.();
		});
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 30));
		});
		expect(hooks?.highlights.map((item) => item.id)).toEqual([
			"pdfium-native-id",
		]);
		expect(hooks?.isSidecarAnnotation("pdfium-native-id")).toBe(true);
		expect(hooks?.highlights[0]?.readOnly).toBeUndefined();
		await act(async () => {
			hooks?.updateHighlightComment(0, "pdfium-native-id", "late note");
		});
		await act(async () => root.unmount());
		const saved = await loadAnnotationItems(paperAbsPath);
		expect(saved[0]?.annotation).toMatchObject({
			id: "pdfium-native-id",
			contents: "late note",
			custom: { app: "agentero", origin: "pdf" },
		});
	} finally {
		await act(async () => root.unmount());
		container.remove();
		await registry.destroy();
	}
});
