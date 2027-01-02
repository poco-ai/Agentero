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
	PdfBlendMode,
	type PdfDocumentObject,
	type PdfEngine,
	type PdfFreeTextAnnoObject,
	type PdfHighlightAnnoObject,
	type PdfInkAnnoObject,
	type PdfSquareAnnoObject,
	PdfTaskHelper,
	type PdfTextAnnoObject,
	Task,
} from "@embedpdf/models";
import { InteractionManagerPluginPackage } from "@embedpdf/plugin-interaction-manager";
import { SelectionPluginPackage } from "@embedpdf/plugin-selection";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type PdfHighlights,
	usePdfHighlights,
} from "@/components/viewer/pdf/hooks/use-pdf-highlights";
import { HighlightAnnotationMenu } from "@/components/viewer/pdf/layers/highlight-annotation-menu";
import {
	PASSIVE_FREE_TEXT_RENDERER,
	PASSIVE_HIGHLIGHT_RENDERER,
	readingAnnotationRenderers,
	resolveHighlightOpacity,
} from "@/components/viewer/pdf/layers/reading-annotation-renderers";
import {
	type PdfAnnotationPlugin,
	PdfAnnotationPluginPackage,
} from "@/lib/pdf/highlight/annotation-plugin";
import {
	isLiveAnnotation,
	loadAnnotationItems,
	saveAnnotationItems,
} from "@/lib/pdf/highlight/annotation-store";
import {
	type PdfHistoryCapability,
	PdfHistoryPluginPackage,
} from "@/lib/pdf/highlight/history";
import { HIGHLIGHT_OPACITY } from "@/lib/pdf/highlight/palette";

const mocks = vi.hoisted(() => ({
	history: null as PdfHistoryCapability | null,
	annotation: null as ReturnType<PdfAnnotationPlugin["provides"]> | null,
	notifyError: vi.fn(),
}));

vi.mock("@embedpdf/core/react", () => ({
	useCapability: () => ({ provides: mocks.history }),
}));
vi.mock("@embedpdf/plugin-annotation/react", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@embedpdf/plugin-annotation/react")>();
	return {
		...actual,
		useAnnotationCapability: () => ({ provides: mocks.annotation }),
	};
});
vi.mock("react-i18next", () => ({
	useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/lib/platform/notify", () => ({ notifyError: mocks.notifyError }));
vi.mock("@/lib/vault/file-change-gate", () => ({
	listenVaultFileChangedGated: () => () => {},
}));

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	mocks.history = null;
	mocks.annotation = null;
	mocks.notifyError.mockClear();
});

afterEach(() => {
	mocks.history = null;
	mocks.annotation = null;
	vi.unstubAllGlobals();
});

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

/** A highlight saved by an earlier session, as `marks/annotations.json` holds it. */
const savedHighlight: PdfHighlightAnnoObject = {
	id: "saved-note",
	pageIndex: 0,
	type: PdfAnnotationSubtype.HIGHLIGHT,
	rect: { origin: { x: 10, y: 20 }, size: { width: 50, height: 10 } },
	segmentRects: [{ origin: { x: 10, y: 20 }, size: { width: 50, height: 10 } }],
	strokeColor: "#f9cd59",
	opacity: 1,
	contents: "written earlier",
	custom: { app: "agentero", quote: "quote" },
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
	registry.registerPlugin(PdfAnnotationPluginPackage);
	await registry.initialize();
	const annotationCap = registry
		.getPlugin<PdfAnnotationPlugin>("annotation")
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
	registry.registerPlugin(PdfAnnotationPluginPackage);
	await registry.initialize();
	const annotationCap = registry
		.getPlugin<PdfAnnotationPlugin>("annotation")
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

it("imports saved highlights when the engine finished reading before the viewer opened", async () => {
	const registry = new PluginRegistry({
		getAllAnnotations: () => PdfTaskHelper.resolve({}),
		createPageAnnotation: () => PdfTaskHelper.resolve(true),
		updatePageAnnotation: () => PdfTaskHelper.resolve(true),
		removePageAnnotation: () => PdfTaskHelper.resolve(true),
	} as unknown as PdfEngine);
	registry.registerPlugin(InteractionManagerPluginPackage);
	registry.registerPlugin(SelectionPluginPackage);
	registry.registerPlugin(PdfAnnotationPluginPackage);
	await registry.initialize();
	const annotationCap = registry
		.getPlugin<PdfAnnotationPlugin>("annotation")
		?.provides();
	if (!annotationCap) throw new Error("Missing annotations");
	const docId = "sidecar-read-first";
	const doc = {
		id: docId,
		pageCount: 1,
		pages: [{ index: 0, size: { width: 600, height: 800 } }],
	} as PdfDocumentObject;
	// The PDF has no annotations of its own and the engine has already said
	// so: nothing is left in the scope, nor any `loaded` event, to tell the
	// viewer that the read is over.
	registry.getStore().dispatchToCore(startLoadingDocument(docId));
	registry.getStore().dispatchToCore(setDocumentLoaded(docId, doc));
	const paperAbsPath = "/test-vault/papers/sidecar-read-first";
	await saveAnnotationItems(paperAbsPath, [{ annotation: savedHighlight }]);
	const docCap = {
		getDocument: () => doc,
	} as unknown as Parameters<typeof usePdfHighlights>[0]["docCap"];
	const onHighlightsChangeRef = { current: vi.fn() };
	let hooks: PdfHighlights | undefined;
	const Viewer = () => {
		hooks = usePdfHighlights({
			annotationCap,
			docCap,
			docId,
			paperAbsPath,
			paperKey: "papers/sidecar-read-first",
			vaultPath: null,
			totalPages: 1,
			onHighlightsChangeRef,
		});
		return null;
	};
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	try {
		await act(async () => root.render(createElement(Viewer)));
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		expect(hooks?.highlights.map((item) => [item.id, item.comment])).toEqual([
			["saved-note", "written earlier"],
		]);
		expect(hooks?.isSidecarAnnotation("saved-note")).toBe(true);
		expect(hooks?.highlights[0]?.readOnly).toBeUndefined();
	} finally {
		await act(async () => root.unmount());
		container.remove();
		await registry.destroy();
	}
});

it("keeps deleted native annotations hidden across reopen without polluting undo history or failing on retry", async () => {
	let reopenCount = 0;
	let failNextRemove = false;
	const removeCalls: string[] = [];
	const registry = new PluginRegistry({
		getAllAnnotations: () => {
			reopenCount += 1;
			return PdfTaskHelper.resolve({
				0: [
					{
						...nativeHighlight,
						id: `pdfium-open-${reopenCount}`,
					},
				],
			});
		},
		createPageAnnotation: () => PdfTaskHelper.resolve(true),
		updatePageAnnotation: () => PdfTaskHelper.resolve(true),
		removePageAnnotation: (_doc, _page, anno) => {
			removeCalls.push(anno.id);
			if (failNextRemove) {
				failNextRemove = false;
				const task = new Task<boolean, Error>();
				queueMicrotask(() =>
					task.reject(new Error("transient remove failure")),
				);
				return task;
			}
			return PdfTaskHelper.resolve(true);
		},
	} as unknown as PdfEngine);
	registry.registerPlugin(InteractionManagerPluginPackage);
	registry.registerPlugin(SelectionPluginPackage);
	registry.registerPlugin(PdfHistoryPluginPackage);
	registry.registerPlugin(PdfAnnotationPluginPackage);
	await registry.initialize();
	mocks.history = registry
		.getPlugin("history")
		?.provides() as PdfHistoryCapability;
	const annotationCap = registry
		.getPlugin<PdfAnnotationPlugin>("annotation")
		?.provides();
	if (!annotationCap || !mocks.history) throw new Error("Missing capabilities");
	const paperAbsPath = "/test-vault/papers/native-delete-reopen-undo";
	const docs = new Map<string, PdfDocumentObject>();
	const openDoc = (id: string) => {
		const doc = {
			id,
			pageCount: 1,
			pages: [{ index: 0, size: { width: 600, height: 800 } }],
		} as PdfDocumentObject;
		docs.set(id, doc);
		registry.getStore().dispatchToCore(startLoadingDocument(id));
		registry.getStore().dispatchToCore(setDocumentLoaded(id, doc));
		return doc;
	};
	const docCap = {
		getDocument: (id: string) => docs.get(id),
	} as Parameters<typeof usePdfHighlights>[0]["docCap"];
	const onHighlightsChangeRef = { current: vi.fn() };
	const hooks = new Map<string, PdfHighlights>();
	function Viewer({ id }: { id: string }) {
		hooks.set(
			id,
			usePdfHighlights({
				annotationCap,
				docCap,
				docId: id,
				paperAbsPath,
				paperKey: "papers/native-delete-reopen-undo",
				vaultPath: null,
				totalPages: 1,
				onHighlightsChangeRef,
			}),
		);
		return null;
	}
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	try {
		openDoc("session-1");
		await act(async () =>
			root.render(createElement(Viewer, { id: "session-1" })),
		);
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 30));
		});
		expect(hooks.get("session-1")?.highlights.map((h) => h.id)).toEqual([
			"pdfium-open-1",
		]);
		expect(hooks.get("session-1")?.isSidecarAnnotation("pdfium-open-1")).toBe(
			true,
		);

		// Delete via deleteQueue and flush the immediate tombstone save.
		await act(async () => {
			hooks.get("session-1")?.deleteHighlightAnnotation(0, "pdfium-open-1");
			await new Promise((resolve) => setTimeout(resolve, 40));
		});
		expect(hooks.get("session-1")?.highlights).toEqual([]);
		await act(async () => root.render(null));

		const persisted = await loadAnnotationItems(paperAbsPath);
		expect(persisted).toHaveLength(1);
		expect(persisted[0]?.annotation.custom).toMatchObject({
			app: "agentero",
			origin: "pdf",
			deleted: true,
		});

		// Reopen with a fresh PDFium id and force a transient remove failure to
		// verify deleteQueue retries inside history.withoutRecording.
		failNextRemove = true;
		openDoc("session-2");
		await act(async () =>
			root.render(createElement(Viewer, { id: "session-2" })),
		);
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 50));
		});
		expect(hooks.get("session-2")?.highlights).toEqual([]);
		expect(
			annotationCap
				.forDocument("session-2")
				.getAnnotations()
				.filter(isLiveAnnotation),
		).toEqual([]);
		expect(removeCalls.filter((id) => id === "pdfium-open-2").length).toBe(2);
		expect(mocks.notifyError).not.toHaveBeenCalled();

		// Undo on the reopened document must NOT resurrect the tombstoned mark.
		expect(mocks.history.forDocument("session-2").canUndo()).toBe(false);
		await act(async () => {
			hooks.get("session-2")?.replayAnnotationHistory(false);
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		expect(hooks.get("session-2")?.highlights).toEqual([]);
		expect(
			annotationCap
				.forDocument("session-2")
				.getAnnotations()
				.filter(isLiveAnnotation),
		).toEqual([]);
	} finally {
		await act(async () => root.unmount());
		container.remove();
		await registry.destroy();
	}
});

it("synthesizes a fallback geometric tombstone when deleting a legacy migrated mark lacking origin/adoptionKey", async () => {
	let openCount = 0;
	const registry = new PluginRegistry({
		getAllAnnotations: () => {
			openCount += 1;
			return PdfTaskHelper.resolve({
				0: [
					{
						...nativeHighlight,
						// First open matches legacy id (/NM); reopen returns a fresh id.
						id: openCount === 1 ? "legacy-migrated-id" : "pdfium-reopen-id",
					},
				],
			});
		},
		createPageAnnotation: () => PdfTaskHelper.resolve(true),
		updatePageAnnotation: () => PdfTaskHelper.resolve(true),
		removePageAnnotation: () => PdfTaskHelper.resolve(true),
	} as unknown as PdfEngine);
	registry.registerPlugin(InteractionManagerPluginPackage);
	registry.registerPlugin(SelectionPluginPackage);
	registry.registerPlugin(PdfHistoryPluginPackage);
	registry.registerPlugin(PdfAnnotationPluginPackage);
	await registry.initialize();
	mocks.history = registry
		.getPlugin("history")
		?.provides() as PdfHistoryCapability;
	const annotationCap = registry
		.getPlugin<PdfAnnotationPlugin>("annotation")
		?.provides();
	if (!annotationCap) throw new Error("Missing annotations");
	const paperAbsPath = "/test-vault/papers/legacy-tombstone-fallback";
	// Legacy sidecar mark carrying custom.app === "agentero" without origin/adoptionKey.
	await saveAnnotationItems(paperAbsPath, [
		{
			annotation: {
				...savedHighlight,
				id: "legacy-migrated-id",
				custom: { app: "agentero", quote: "legacy quote" },
			},
		},
	]);
	const docs = new Map<string, PdfDocumentObject>();
	const openDoc = (id: string) => {
		const doc = {
			id,
			pageCount: 1,
			pages: [{ index: 0, size: { width: 600, height: 800 } }],
		} as PdfDocumentObject;
		docs.set(id, doc);
		registry.getStore().dispatchToCore(startLoadingDocument(id));
		registry.getStore().dispatchToCore(setDocumentLoaded(id, doc));
	};
	const docCap = {
		getDocument: (id: string) => docs.get(id),
	} as Parameters<typeof usePdfHighlights>[0]["docCap"];
	const onHighlightsChangeRef = { current: vi.fn() };
	const hooks = new Map<string, PdfHighlights>();
	function Viewer({ id }: { id: string }) {
		hooks.set(
			id,
			usePdfHighlights({
				annotationCap,
				docCap,
				docId: id,
				paperAbsPath,
				paperKey: "papers/legacy-tombstone-fallback",
				vaultPath: null,
				totalPages: 1,
				onHighlightsChangeRef,
			}),
		);
		return null;
	}
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	try {
		openDoc("legacy-1");
		await act(async () =>
			root.render(createElement(Viewer, { id: "legacy-1" })),
		);
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 30));
		});
		expect(hooks.get("legacy-1")?.highlights.map((h) => h.id)).toEqual([
			"legacy-migrated-id",
		]);
		await act(async () => {
			hooks.get("legacy-1")?.deleteHighlightAnnotation(0, "legacy-migrated-id");
			await new Promise((resolve) => setTimeout(resolve, 40));
		});
		await act(async () => root.render(null));

		const saved = await loadAnnotationItems(paperAbsPath);
		expect(saved).toHaveLength(1);
		expect(saved[0]?.annotation.custom).toMatchObject({
			app: "agentero",
			origin: "pdf",
			deleted: true,
		});

		openDoc("legacy-2");
		await act(async () =>
			root.render(createElement(Viewer, { id: "legacy-2" })),
		);
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 30));
		});
		expect(hooks.get("legacy-2")?.highlights).toEqual([]);
		expect(
			annotationCap
				.forDocument("legacy-2")
				.getAnnotations()
				.filter(isLiveAnnotation),
		).toEqual([]);
	} finally {
		await act(async () => root.unmount());
		container.remove();
		await registry.destroy();
	}
});

it("adopts, deletes, and keeps non-markup native subtypes hidden and offers delete in the page menu", async () => {
	let openCount = 0;
	const nativeFreeText: PdfFreeTextAnnoObject = {
		id: "ft-1",
		pageIndex: 0,
		type: PdfAnnotationSubtype.FREETEXT,
		rect: { origin: { x: 20, y: 40 }, size: { width: 120, height: 24 } },
		contents: "Free text box",
		fontSize: 12,
		fontColor: "#111111",
	} as PdfFreeTextAnnoObject;
	const nativeSquare: PdfSquareAnnoObject = {
		id: "sq-1",
		pageIndex: 0,
		type: PdfAnnotationSubtype.SQUARE,
		rect: { origin: { x: 40, y: 90 }, size: { width: 80, height: 40 } },
		strokeColor: "#ef4444",
	} as PdfSquareAnnoObject;
	const nativeInk: PdfInkAnnoObject = {
		id: "ink-1",
		pageIndex: 0,
		type: PdfAnnotationSubtype.INK,
		rect: { origin: { x: 10, y: 150 }, size: { width: 60, height: 30 } },
		inkList: [
			{
				points: [
					{ x: 10, y: 150 },
					{ x: 70, y: 180 },
				],
			},
		],
	} as PdfInkAnnoObject;
	const nativeSticky: PdfTextAnnoObject = {
		id: "txt-1",
		pageIndex: 0,
		type: PdfAnnotationSubtype.TEXT,
		rect: { origin: { x: 180, y: 40 }, size: { width: 20, height: 20 } },
		contents: "Sticky note",
	} as PdfTextAnnoObject;

	const registry = new PluginRegistry({
		getAllAnnotations: () => {
			openCount += 1;
			return PdfTaskHelper.resolve({
				0: [
					{ ...nativeFreeText, id: `ft-${openCount}` },
					{ ...nativeSquare, id: `sq-${openCount}` },
					{ ...nativeInk, id: `ink-${openCount}` },
					{ ...nativeSticky, id: `txt-${openCount}` },
				],
			});
		},
		createPageAnnotation: () => PdfTaskHelper.resolve(true),
		updatePageAnnotation: () => PdfTaskHelper.resolve(true),
		removePageAnnotation: () => PdfTaskHelper.resolve(true),
	} as unknown as PdfEngine);
	registry.registerPlugin(InteractionManagerPluginPackage);
	registry.registerPlugin(SelectionPluginPackage);
	registry.registerPlugin(PdfHistoryPluginPackage);
	registry.registerPlugin(PdfAnnotationPluginPackage);
	await registry.initialize();
	mocks.history = registry
		.getPlugin("history")
		?.provides() as PdfHistoryCapability;
	const annotationCap = registry
		.getPlugin<PdfAnnotationPlugin>("annotation")
		?.provides();
	if (!annotationCap) throw new Error("Missing annotations");
	mocks.annotation = annotationCap;

	const paperAbsPath = "/test-vault/papers/non-markup-native-delete";
	const docs = new Map<string, PdfDocumentObject>();
	const openDoc = (id: string) => {
		const doc = {
			id,
			pageCount: 1,
			pages: [{ index: 0, size: { width: 600, height: 800 } }],
		} as PdfDocumentObject;
		docs.set(id, doc);
		registry.getStore().dispatchToCore(startLoadingDocument(id));
		registry.getStore().dispatchToCore(setDocumentLoaded(id, doc));
	};
	const docCap = {
		getDocument: (id: string) => docs.get(id),
	} as Parameters<typeof usePdfHighlights>[0]["docCap"];
	const onHighlightsChangeRef = { current: vi.fn() };
	const hooks = new Map<string, PdfHighlights>();
	function Viewer({ id }: { id: string }) {
		hooks.set(
			id,
			usePdfHighlights({
				annotationCap,
				docCap,
				docId: id,
				paperAbsPath,
				paperKey: "papers/non-markup-native-delete",
				vaultPath: null,
				totalPages: 1,
				onHighlightsChangeRef,
			}),
		);
		return null;
	}
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const menuContainer = document.createElement("div");
	document.body.append(menuContainer);
	const menuRoot = createRoot(menuContainer);
	try {
		openDoc("non-markup-1");
		await act(async () =>
			root.render(createElement(Viewer, { id: "non-markup-1" })),
		);
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 30));
		});
		const hook = hooks.get("non-markup-1");
		for (const id of ["ft-1", "sq-1", "ink-1", "txt-1"]) {
			expect(hook?.isSidecarAnnotation(id)).toBe(true);
		}

		// Verify HighlightAnnotationMenu exposes enabled delete action for each
		// adopted non-markup subtype and keeps unadopted marks read-only.
		const onDelete = vi.fn();
		const renderMenu = async (
			obj:
				| PdfFreeTextAnnoObject
				| PdfSquareAnnoObject
				| PdfInkAnnoObject
				| PdfTextAnnoObject,
			editable: boolean,
		) => {
			await act(async () =>
				menuRoot.render(
					createElement(HighlightAnnotationMenu, {
						docId: "non-markup-1",
						selected: true,
						context: {
							type: "annotation",
							pageIndex: 0,
							annotation: { object: obj, commitState: "synced" },
						},
						rect: { origin: { x: 0, y: 0 }, size: { width: 100, height: 20 } },
						menuWrapperProps: {
							ref: () => {},
							style: {},
						},
						placement: { suggestTop: true, spaceAbove: 100, spaceBelow: 100 },
						onEdit: vi.fn(),
						onDelete,
						onChangeColor: vi.fn(),
						isSidecarAnnotation: () => editable,
					} as never),
				),
			);
		};

		for (const obj of [nativeFreeText, nativeSquare, nativeInk, nativeSticky]) {
			onDelete.mockClear();
			await renderMenu(obj, true);
			const deleteBtn = document.body.querySelector(
				'button[aria-label="selection.removeHighlight"]',
			) as HTMLButtonElement | null;
			expect(deleteBtn).not.toBeNull();
			expect(deleteBtn?.disabled).toBe(false);
			expect(
				document.body.querySelector(
					'button[aria-label="selection.nativeAnnotation"]',
				),
			).toBeNull();
			await act(async () => {
				deleteBtn?.click();
			});
			expect(onDelete).toHaveBeenCalledWith(0, obj.id);
		}

		await renderMenu(nativeSquare, false);
		const readOnlyBtn = document.body.querySelector(
			'button[aria-label="selection.nativeAnnotation"]',
		) as HTMLButtonElement | null;
		expect(readOnlyBtn?.disabled).toBe(true);
		expect(
			document.body.querySelector(
				'button[aria-label="selection.removeHighlight"]',
			),
		).toBeNull();
		await act(async () => menuRoot.render(null));

		// Delete all four adopted non-markup annotations and verify reopen hides them.
		await act(async () => {
			hook?.deleteHighlightAnnotation(0, "ft-1");
			hook?.deleteHighlightAnnotation(0, "sq-1");
			hook?.deleteHighlightAnnotation(0, "ink-1");
			hook?.deleteHighlightAnnotation(0, "txt-1");
			await new Promise((resolve) => setTimeout(resolve, 40));
		});
		await act(async () => root.render(null));

		openDoc("non-markup-2");
		await act(async () =>
			root.render(createElement(Viewer, { id: "non-markup-2" })),
		);
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 30));
		});
		expect(
			annotationCap
				.forDocument("non-markup-2")
				.getAnnotations()
				.filter(isLiveAnnotation),
		).toEqual([]);
		expect(mocks.history.forDocument("non-markup-2").canUndo()).toBe(false);
	} finally {
		await act(async () => menuRoot.unmount());
		await act(async () => root.unmount());
		menuContainer.remove();
		container.remove();
		await registry.destroy();
	}
});

it("preserves PASSIVE_FREE_TEXT_RENDERER when translated view hides source highlights and enforces multiply + opacity clamping", () => {
	const renderers = readingAnnotationRenderers(new Set(["hidden-hl"]));
	expect(renderers.map((r) => r.id)).toEqual([
		"highlight",
		"underline",
		"link",
		"freeText",
	]);
	const freeTextRenderer = renderers.find((r) => r.id === "freeText");
	expect(freeTextRenderer).toBe(PASSIVE_FREE_TEXT_RENDERER);

	const highlightRenderer = renderers.find((r) => r.id === "highlight");
	if (!highlightRenderer) throw new Error("highlight renderer missing");

	const makeProps = (id: string, opacity: number) => ({
		annotation: {
			object: { ...nativeHighlight, id, opacity },
			commitState: "synced" as const,
		},
		currentObject: { ...nativeHighlight, id, opacity },
		scale: 1,
		isSelected: false,
		isEditing: false,
		pageIndex: 0,
		documentId: "doc",
		appearanceActive: false,
	});

	// Hidden source highlight is suppressed in translated view.
	const suppressedHtml = renderToStaticMarkup(
		highlightRenderer.render(makeProps("hidden-hl", 1) as never),
	);
	expect(suppressedHtml).toContain("hidden");

	// Non-hidden high-opacity native highlight (even < 0.99, e.g. 0.85) is clamped.
	const visibleHtml = renderToStaticMarkup(
		highlightRenderer.render(makeProps("visible-hl", 0.85) as never),
	);
	expect(visibleHtml).toContain(`opacity:${HIGHLIGHT_OPACITY}`);
	expect(resolveHighlightOpacity(1)).toBe(HIGHLIGHT_OPACITY);
	expect(resolveHighlightOpacity(0.85)).toBe(HIGHLIGHT_OPACITY);
	expect(resolveHighlightOpacity(0.25)).toBe(0.25);
	expect(resolveHighlightOpacity(0.14)).toBe(0.14);

	// Multiply blend mode is forced even when native object reports Normal (0).
	expect(
		PASSIVE_HIGHLIGHT_RENDERER.containerStyle?.({
			...nativeHighlight,
			blendMode: PdfBlendMode.Normal,
		}),
	).toEqual({ mixBlendMode: "multiply" });
	expect(
		PASSIVE_HIGHLIGHT_RENDERER.containerStyle?.({
			...nativeHighlight,
			blendMode: undefined,
		}),
	).toEqual({ mixBlendMode: "multiply" });
	expect(PASSIVE_HIGHLIGHT_RENDERER.zIndex).toBe(4);
});

it("synthesizes a fallback tombstone for a different-id legacy mark sharing geometry with a native PDF highlight", async () => {
	let openCount = 0;
	const registry = new PluginRegistry({
		getAllAnnotations: () => {
			openCount += 1;
			return PdfTaskHelper.resolve({
				0: [
					{
						...nativeHighlight,
						id: `pdfium-native-diff-${openCount}`,
					},
				],
			});
		},
		createPageAnnotation: () => PdfTaskHelper.resolve(true),
		updatePageAnnotation: () => PdfTaskHelper.resolve(true),
		removePageAnnotation: () => PdfTaskHelper.resolve(true),
	} as unknown as PdfEngine);
	registry.registerPlugin(InteractionManagerPluginPackage);
	registry.registerPlugin(SelectionPluginPackage);
	registry.registerPlugin(PdfHistoryPluginPackage);
	registry.registerPlugin(PdfAnnotationPluginPackage);
	await registry.initialize();
	mocks.history = registry
		.getPlugin("history")
		?.provides() as PdfHistoryCapability;
	const annotationCap = registry
		.getPlugin<PdfAnnotationPlugin>("annotation")
		?.provides();
	if (!annotationCap) throw new Error("Missing annotations");
	const paperAbsPath = "/test-vault/papers/legacy-diff-id-tombstone";
	await saveAnnotationItems(paperAbsPath, [
		{
			annotation: {
				...savedHighlight,
				id: "migrated-legacy-different-id",
				custom: { app: "agentero", quote: "migrated quote" },
			},
		},
	]);
	const docs = new Map<string, PdfDocumentObject>();
	const openDoc = (id: string) => {
		const doc = {
			id,
			pageCount: 1,
			pages: [{ index: 0, size: { width: 600, height: 800 } }],
		} as PdfDocumentObject;
		docs.set(id, doc);
		registry.getStore().dispatchToCore(startLoadingDocument(id));
		registry.getStore().dispatchToCore(setDocumentLoaded(id, doc));
	};
	const docCap = {
		getDocument: (id: string) => docs.get(id),
	} as Parameters<typeof usePdfHighlights>[0]["docCap"];
	const onHighlightsChangeRef = { current: vi.fn() };
	const hooks = new Map<string, PdfHighlights>();
	function Viewer({ id }: { id: string }) {
		hooks.set(
			id,
			usePdfHighlights({
				annotationCap,
				docCap,
				docId: id,
				paperAbsPath,
				paperKey: "papers/legacy-diff-id-tombstone",
				vaultPath: null,
				totalPages: 1,
				onHighlightsChangeRef,
			}),
		);
		return null;
	}
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	try {
		openDoc("diff-1");
		await act(async () => root.render(createElement(Viewer, { id: "diff-1" })));
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 30));
		});
		// Delete the legacy migrated mark (different id, same geometry as native).
		await act(async () => {
			hooks
				.get("diff-1")
				?.deleteHighlightAnnotation(0, "migrated-legacy-different-id");
			await new Promise((resolve) => setTimeout(resolve, 40));
		});
		await act(async () => root.render(null));

		const saved = await loadAnnotationItems(paperAbsPath);
		expect(
			saved.some(
				(item) =>
					(item.annotation.custom as { deleted?: boolean } | undefined)
						?.deleted === true,
			),
		).toBe(true);

		// Reopen must hide the native PDF highlight at that geometry.
		openDoc("diff-2");
		await act(async () => root.render(createElement(Viewer, { id: "diff-2" })));
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 30));
		});
		expect(hooks.get("diff-2")?.highlights).toEqual([]);
		expect(
			annotationCap
				.forDocument("diff-2")
				.getAnnotations()
				.filter(isLiveAnnotation),
		).toEqual([]);
	} finally {
		await act(async () => root.unmount());
		container.remove();
		await registry.destroy();
	}
});
