import { PluginRegistry, startLoadingDocument } from "@embedpdf/core";
import {
	PdfAnnotationSubtype,
	type PdfEngine,
	type PdfHighlightAnnoObject,
	type PdfLinkAnnoObject,
	type PdfUnderlineAnnoObject,
} from "@embedpdf/models";
import type { AnnotationTransferItem } from "@embedpdf/plugin-annotation";
import {
	AnnotationPlugin,
	AnnotationPluginPackage,
} from "@embedpdf/plugin-annotation";
import { InteractionManagerPluginPackage } from "@embedpdf/plugin-interaction-manager";
import { SelectionPluginPackage } from "@embedpdf/plugin-selection";
import { describe, expect, it } from "vitest";
import {
	adoptionTombstone,
	applyNativeAdoption,
	compactNativeAnnotationCopies,
	dedupeAnnotationItems,
	filterAnnotationItemsForPdf,
	patchesAnnotationContent,
	planAnnotationItemImport,
	reviveAnnotationDates,
	shouldRecordAnnotationEvent,
	stampAnnotationSourcePdfKey,
} from "@/lib/pdf/highlight/annotation-items";

function link(id: string, pageIndex = 0): AnnotationTransferItem {
	return {
		annotation: {
			id,
			pageIndex,
			type: PdfAnnotationSubtype.LINK,
			rect: { origin: { x: 10, y: 20 }, size: { width: 30, height: 10 } },
			target: { type: "destination", destination: { pageIndex: 2, view: [] } },
			contents: "",
		} as PdfLinkAnnoObject,
	};
}

function highlight(
	id: string,
	overrides: Partial<PdfHighlightAnnoObject> = {},
): AnnotationTransferItem {
	return {
		annotation: {
			id,
			pageIndex: 0,
			type: PdfAnnotationSubtype.HIGHLIGHT,
			rect: { origin: { x: 10, y: 20 }, size: { width: 30, height: 10 } },
			strokeColor: "#fcd34d",
			color: "#fcd34d",
			opacity: 0.4,
			contents: "",
			...overrides,
		} as PdfHighlightAnnoObject,
	};
}

function underline(
	id: string,
	overrides: Partial<PdfUnderlineAnnoObject> = {},
): AnnotationTransferItem {
	return {
		annotation: {
			id,
			pageIndex: 0,
			type: PdfAnnotationSubtype.UNDERLINE,
			rect: { origin: { x: 10, y: 20 }, size: { width: 30, height: 10 } },
			segmentRects: [
				{ origin: { x: 10, y: 20 }, size: { width: 30, height: 10 } },
			],
			strokeColor: "#fcd34d",
			color: "#fcd34d",
			opacity: 1,
			contents: "",
			...overrides,
		} as PdfUnderlineAnnoObject,
	};
}

function foreignNote(
	id: string,
	type: PdfAnnotationSubtype = PdfAnnotationSubtype.FREETEXT,
): AnnotationTransferItem {
	return {
		annotation: {
			id,
			pageIndex: 0,
			type,
			rect: { origin: { x: 10, y: 20 }, size: { width: 80, height: 24 } },
			contents: "预览里的文本框",
		} as AnnotationTransferItem["annotation"],
	};
}

describe("annotation transfer deduplication", () => {
	it("collapses repeated native links with fresh ids and different key order", () => {
		const original = link("first");
		const { target, ...rest } = link("second").annotation;
		const reordered = { annotation: { target, ...rest } };
		const input = [original, reordered, link("third")];
		expect(dedupeAnnotationItems(input)).toEqual([original]);
		expect(input).toHaveLength(3);
	});

	it("preserves different targets, positions, styles and metadata", () => {
		const items = [link("original"), link("page", 1)];
		for (const patch of [
			{
				target: {
					type: "destination",
					destination: { pageIndex: 3, view: [] },
				},
			},
			{ rect: { origin: { x: 11, y: 20 }, size: { width: 30, height: 10 } } },
			{ strokeColor: "#ff0000" },
			{ contents: "different note" },
			{ custom: { id: "target-reference" } },
		]) {
			const item = link(`different-${items.length}`);
			items.push({
				annotation: { ...item.annotation, ...patch },
			} as AnnotationTransferItem);
		}
		expect(dedupeAnnotationItems(items)).toEqual(items);
	});

	it("preserves transfer contexts without comparing binary data as JSON", () => {
		const items = [link("context-a"), link("context-b")].map((item, i) => ({
			...item,
			ctx: { data: new Uint8Array([i]).buffer, mimeType: "image/png" as const },
		}));
		expect(dedupeAnnotationItems(items)).toEqual(items);
	});

	it("does not collapse separate user highlights at the same position", () => {
		const items = [link("note-one"), link("note-two")].map((item) => ({
			annotation: { ...item.annotation, type: PdfAnnotationSubtype.HIGHLIGHT },
		})) as AnnotationTransferItem[];
		expect(dedupeAnnotationItems(items)).toEqual(items);
		expect(dedupeAnnotationItems([items[0], items[0]])).toEqual([items[0]]);
	});

	it("skips native links already loaded in the current document", () => {
		const native = link("pdfium-id").annotation;
		const imported = link("persisted-id");
		expect(dedupeAnnotationItems([imported], [native])).toEqual([]);
	});

	it("stays bounded across export and reopen instead of accumulating native copies", () => {
		let saved = Array.from({ length: 100 }, (_, index) => link(`old-${index}`));
		for (let open = 0; open < 3; open++) {
			const native = link(`native-${open}`);
			const incoming = dedupeAnnotationItems(saved, [native.annotation]);
			expect(incoming).toHaveLength(0);
			saved = dedupeAnnotationItems([native, ...saved]);
			expect(saved).toHaveLength(1);
		}
	});

	it("restores saved highlight overrides instead of re-importing the same native id", () => {
		const native = highlight("stable-highlight", {
			contents: "",
			strokeColor: "#ffff00",
			color: "#ffff00",
			custom: { paletteKey: "yellow", quote: "selection" },
		}).annotation;
		const saved = highlight("stable-highlight", {
			contents: "saved note",
			strokeColor: "#ef4444",
			color: "#ef4444",
			custom: { paletteKey: "red", quote: "selection" },
		});

		const plan = planAnnotationItemImport([saved], [native]);

		expect(plan.imports).toEqual([]);
		expect(plan.annotationOverrides).toHaveLength(1);
		expect(plan.annotationOverrides[0]).toMatchObject({
			pageIndex: 0,
			id: "stable-highlight",
			patch: {
				contents: "saved note",
				strokeColor: "#ef4444",
				color: "#ef4444",
				custom: { paletteKey: "red", quote: "selection" },
			},
		});
	});

	it("restores saved underline overrides by matching shape, not only id", () => {
		const native = underline("stable-underline", {
			strokeColor: "#fcd34d",
			color: "#fcd34d",
			custom: { paletteKey: "yellow", quote: "selection" },
		}).annotation;
		const saved = underline("stable-underline", {
			contents: "saved note",
			strokeColor: "#7dd3fc",
			color: "#7dd3fc",
			custom: { paletteKey: "blue", quote: "selection" },
		});

		const plan = planAnnotationItemImport([saved], [native]);

		expect(plan.imports).toEqual([]);
		expect(plan.annotationOverrides).toHaveLength(1);
		expect(plan.annotationOverrides[0]).toMatchObject({
			pageIndex: 0,
			id: "stable-underline",
			patch: {
				contents: "saved note",
				strokeColor: "#7dd3fc",
				color: "#7dd3fc",
				custom: { paletteKey: "blue", quote: "selection" },
			},
		});
	});

	it("matches a sidecar copy whose id went stale by its geometry", () => {
		// PDFium assigns a fresh id to a native annotation without /NM on every
		// open, so the copy saved last session no longer shares the id.
		const native = highlight("pdfium-fresh-id", {
			author: "Preview",
			custom: { paletteKey: "yellow", quote: "" },
		}).annotation;
		const saved = highlight("stale-session-id", {
			author: "Preview",
			contents: "note added in Agentero",
			strokeColor: "#ef4444",
			color: "#ef4444",
			custom: { paletteKey: "red", quote: "" },
		});

		const plan = planAnnotationItemImport([saved], [native]);

		expect(plan.imports).toEqual([]);
		expect(plan.annotationOverrides).toHaveLength(1);
		expect(plan.annotationOverrides[0]).toMatchObject({
			id: "pdfium-fresh-id",
			patch: {
				contents: "note added in Agentero",
				strokeColor: "#ef4444",
				color: "#ef4444",
				custom: { paletteKey: "red", quote: "" },
			},
		});
	});

	it("collapses repeated stale-id copies onto one native annotation", () => {
		const native = highlight("pdfium-fresh-id", {
			author: "Preview",
		}).annotation;
		const copies = Array.from({ length: 40 }, (_, index) =>
			highlight(`stale-${index}`, { author: "Preview" }),
		);

		const plan = planAnnotationItemImport(copies, [native]);

		expect(plan.imports).toEqual([]);
		// Every copy carries the same values as the PDF, so none produces a patch.
		expect(plan.annotationOverrides).toEqual([]);
	});

	it("keeps importing a highlight that only looks like a native one on another page", () => {
		const native = highlight("native-on-page-0").annotation;
		const saved = highlight("saved-on-page-1", { pageIndex: 1 });

		const plan = planAnnotationItemImport([saved], [native]);

		expect(plan.imports).toEqual([saved]);
		expect(plan.annotationOverrides).toEqual([]);
	});

	it("does not let a native highlight swallow an imported one at the same spot", () => {
		// Zotero / alphaXiv / CLI imports carry the app marker and have no native
		// counterpart; an identical native highlight must not absorb them.
		const native = highlight("native-at-spot", {
			author: "Preview",
		}).annotation;
		const imported = highlight("zotero-HLKEY001", {
			custom: { app: "agentero", quote: "imported note" },
		});

		const plan = planAnnotationItemImport([imported], [native]);

		expect(plan.imports).toEqual([imported]);
		expect(plan.annotationOverrides).toEqual([]);
	});

	it("does not update an identical native highlight or append a second page id", () => {
		const native = highlight("stable-highlight", {
			custom: { paletteKey: "yellow", quote: "selection" },
		}).annotation;
		const saved = highlight("stable-highlight", {
			custom: { quote: "selection", paletteKey: "yellow" },
		});

		const plan = planAnnotationItemImport([saved], [native]);

		expect(plan.imports).toEqual([]);
		expect(plan.annotationOverrides).toEqual([]);
	});

	it("still imports a new highlight while suppressing redundant native links", () => {
		const native = link("native-link").annotation;
		const savedLink = link("saved-link");
		const savedHighlight = highlight("new-highlight");

		const plan = planAnnotationItemImport(
			[savedLink, savedHighlight],
			[native],
		);

		expect(plan.imports).toEqual([savedHighlight]);
		expect(plan.annotationOverrides).toEqual([]);
	});

	it("updates the real plugin store without appending a duplicate page id", async () => {
		const registry = new PluginRegistry({} as PdfEngine);
		registry.registerPlugin(InteractionManagerPluginPackage);
		registry.registerPlugin(SelectionPluginPackage);
		registry.registerPlugin(AnnotationPluginPackage, { autoCommit: false });
		try {
			await registry.initialize();
			const docId = "stable-highlight";
			registry.getStore().dispatchToCore(startLoadingDocument(docId));
			registry.getStore().dispatchToPlugin(AnnotationPlugin.id, {
				type: "ANNOTATION/SET_ANNOTATIONS",
				payload: {
					documentId: docId,
					annotations: {
						0: [highlight("native-highlight").annotation],
					},
				},
			});

			const plugin = registry.getPlugin<AnnotationPlugin>(AnnotationPlugin.id);
			if (!plugin) throw new Error("Annotation plugin did not initialize");
			const scope = plugin.provides().forDocument(docId);
			const saved = highlight("native-highlight", {
				contents: "saved note",
				strokeColor: "#ef4444",
				color: "#ef4444",
			});
			const plan = planAnnotationItemImport(
				[saved],
				scope.getAnnotations().map(({ object }) => object),
			);

			scope.updateAnnotations(plan.annotationOverrides);

			const annotations = scope.getAnnotations();
			expect(annotations).toHaveLength(1);
			expect(annotations[0]?.object).toMatchObject({
				id: "native-highlight",
				contents: "saved note",
				strokeColor: "#ef4444",
			});
		} finally {
			await registry.destroy();
		}
	});
});

describe("annotation content patches", () => {
	it("treats move, resize and rotate as geometry-only", () => {
		const rect = {
			origin: { x: 30, y: 40 },
			size: { width: 50, height: 10 },
		};
		for (const patch of [
			{ rect },
			{ rect, unrotatedRect: rect },
			{ rect, rotation: 90 },
			{ rect, inkList: [{ points: [{ x: 1, y: 2 }] }] },
			{ rect, linePoints: { start: { x: 1, y: 2 }, end: { x: 3, y: 4 } } },
			// The plugin stamps the author onto every update.
			{ rect, author: "Agentero" },
		])
			expect(patchesAnnotationContent(patch)).toBe(false);
	});

	it("treats note, colour and metadata changes as content", () => {
		for (const patch of [
			{ contents: "note" },
			{ strokeColor: "#ef4444" },
			{ color: "#ef4444" },
			{ opacity: 0.5 },
			{ custom: { paletteKey: "red" } },
			{ modified: new Date() },
			{
				rect: { origin: { x: 0, y: 0 }, size: { width: 1, height: 1 } },
				contents: "x",
			},
		])
			expect(patchesAnnotationContent(patch)).toBe(true);
		expect(patchesAnnotationContent(undefined)).toBe(false);
	});
});

describe("native annotation sidecar compaction", () => {
	it("keeps one copy of each native markup geometry and drops the rest", () => {
		// Older builds exported the whole engine state on close; a native
		// highlight without /NM came back with a fresh id every open.
		const copies = Array.from({ length: 40 }, (_, index) =>
			highlight(`stale-${index}`, { author: "Preview" }),
		);
		const kept = compactNativeAnnotationCopies(copies);

		expect(kept).toHaveLength(1);
		expect(kept[0]?.annotation.id).toBe("stale-0");
		expect(copies).toHaveLength(40);
	});

	it("never drops Agentero's own annotations, even at the same geometry", () => {
		const own = Array.from({ length: 3 }, (_, index) =>
			highlight(`own-${index}`, {
				custom: { app: "agentero", quote: "same line" },
			}),
		);
		// Zotero / alphaXiv / CLI imports carry the app marker too, and the PDF
		// has no native counterpart for them.
		const imported = highlight("zotero-HLKEY", {
			custom: { app: "agentero", quote: "imported" },
		});
		expect(compactNativeAnnotationCopies([...own, imported])).toEqual([
			...own,
			imported,
		]);
	});

	it("keeps native copies apart when their geometry differs", () => {
		const items = [
			highlight("native-a", { author: "Preview" }),
			highlight("native-b", {
				author: "Preview",
				rect: { origin: { x: 11, y: 20 }, size: { width: 30, height: 10 } },
			}),
			highlight("native-c", {
				author: "Preview",
				pageIndex: 1,
			}),
		];
		expect(compactNativeAnnotationCopies(items)).toEqual(items);
	});

	it("carries a later copy's note onto the kept entry", () => {
		// The note was written in an earlier session onto what was then the
		// current id; that copy now sorts after an empty one.
		const items = [
			highlight("empty-first", { author: "Preview" }),
			highlight("noted-later", {
				author: "Preview",
				contents: "note from an earlier session",
			}),
		];

		const kept = compactNativeAnnotationCopies(items);

		expect(kept).toHaveLength(1);
		expect(kept[0]?.annotation.id).toBe("empty-first");
		expect(kept[0]?.annotation.contents).toBe("note from an earlier session");
	});

	it("carries a later copy's recolour onto the kept entry", () => {
		const items = [
			highlight("default-first", { author: "Preview" }),
			highlight("recoloured-later", {
				author: "Preview",
				strokeColor: "#ef4444",
				color: "#ef4444",
				custom: { paletteKey: "red", quote: "" },
			}),
		];

		const kept = compactNativeAnnotationCopies(items);

		expect(kept).toHaveLength(1);
		expect(kept[0]?.annotation.id).toBe("default-first");
		expect(kept[0]?.annotation).toMatchObject({
			strokeColor: "#ef4444",
			color: "#ef4444",
		});
		expect(kept[0]?.annotation.custom).toMatchObject({ paletteKey: "red" });
	});

	it("lets the later copy's quote replace an empty earlier one", () => {
		const items = [
			highlight("first", {
				author: "Preview",
				custom: { paletteKey: "yellow", quote: "" },
			}),
			highlight("second", {
				author: "Preview",
				custom: { paletteKey: "yellow", quote: "the quoted text" },
			}),
		];

		const kept = compactNativeAnnotationCopies(items);

		expect(kept[0]?.annotation.custom).toMatchObject({
			paletteKey: "yellow",
			quote: "the quoted text",
		});
	});

	it("keeps paint and palette consistent when both copies carry a recolour", () => {
		const items = [
			highlight("red-first", {
				author: "Preview",
				strokeColor: "#ef4444",
				color: "#ef4444",
				custom: { paletteKey: "red", quote: "" },
			}),
			highlight("blue-later", {
				author: "Preview",
				strokeColor: "#7dd3fc",
				color: "#7dd3fc",
				custom: { paletteKey: "blue", quote: "" },
			}),
		];

		const kept = compactNativeAnnotationCopies(items);

		// The picker reads `paletteKey` and the renderer reads `strokeColor`;
		// they must come from the same copy or the two disagree on screen.
		expect(kept[0]?.annotation).toMatchObject({
			strokeColor: "#7dd3fc",
			color: "#7dd3fc",
			custom: { paletteKey: "blue" },
		});
	});

	it("keeps same-geometry entries that belong to different PDFs", () => {
		const main = highlight("main-copy", {
			author: "Preview",
			custom: { sourcePdfKey: "main" },
		});
		const supplement = highlight("supp-copy", {
			author: "Preview",
			custom: { sourcePdfKey: "attachments/supp.pdf" },
		});

		expect(compactNativeAnnotationCopies([main, supplement])).toEqual([
			main,
			supplement,
		]);
	});

	it("leaves links and transfer contexts alone", () => {
		const items = [
			link("native-link"),
			link("native-link-copy"),
			{
				...highlight("with-context"),
				ctx: {
					data: new Uint8Array([1]).buffer,
					mimeType: "image/png" as const,
				},
			},
		];
		expect(compactNativeAnnotationCopies(items)).toEqual(items);
	});
});

describe("annotation transfer dates", () => {
	const savedAt = "2026-10-09T02:49:36.400Z";

	it("restores dates that JSON.stringify turned into ISO strings", () => {
		const saved = JSON.parse(
			JSON.stringify([
				highlight("saved", {
					created: new Date(savedAt),
					modified: new Date(savedAt),
				}),
			]),
		) as AnnotationTransferItem[];

		const savedItem = saved.at(0);
		if (!savedItem) throw new Error("saved highlight missing");
		const revived = reviveAnnotationDates(savedItem);

		expect(revived.annotation.created).toBeInstanceOf(Date);
		expect(revived.annotation.modified).toBeInstanceOf(Date);
		expect(revived.annotation.created?.toISOString()).toBe(savedAt);
		expect(revived.annotation.modified?.toISOString()).toBe(savedAt);
		expect(saved[0]?.annotation.created).toBe(savedAt);
	});

	it("keeps Date instances and drops values that cannot be parsed", () => {
		const created = new Date(savedAt);
		const dated = highlight("dated", { created });
		expect(reviveAnnotationDates(dated)).toBe(dated);

		const invalid = highlight("invalid", {
			created: "not-a-date" as unknown as Date,
		});
		expect(reviveAnnotationDates(invalid).annotation.created).toBeUndefined();
	});
});

describe("annotation source PDF scoping", () => {
	const supp = "attachments/supp.pdf";

	it("imports only text markup created on the opened PDF, keeping legacy on main", () => {
		const items = [
			highlight("legacy"),
			highlight("main", { custom: { sourcePdfKey: "main" } }),
			highlight("supp", { custom: { sourcePdfKey: supp } }),
			underline("supp-underline", { custom: { sourcePdfKey: supp } }),
			link("native-link"),
		];
		const ids = (list: AnnotationTransferItem[]) =>
			list.map((item) => item.annotation.id);

		expect(ids(filterAnnotationItemsForPdf(items, "main"))).toEqual([
			"legacy",
			"main",
			"native-link",
		]);
		expect(ids(filterAnnotationItemsForPdf(items, supp))).toEqual([
			"supp",
			"supp-underline",
			"native-link",
		]);
	});

	it("stamps missing source keys on exported text markup only", () => {
		const legacy = highlight("legacy");
		const keyed = highlight("supp", { custom: { sourcePdfKey: supp } });
		const stamped = stampAnnotationSourcePdfKey([legacy, keyed], supp);

		expect(stamped[0]?.annotation.custom).toMatchObject({
			sourcePdfKey: supp,
		});
		expect(stamped[1]).toBe(keyed);
		expect(legacy.annotation.custom).toBeUndefined();
	});
});

describe("native notes and free text", () => {
	it("folds copied notes and drops widgets, keeping links and owned highlights", () => {
		const keptLink = link("native-link");
		const own = highlight("own", { custom: { app: "agentero", quote: "q" } });
		const items = [
			foreignNote("free-text"),
			foreignNote("free-text-copy"),
			foreignNote("sticky", PdfAnnotationSubtype.TEXT),
			foreignNote("widget", PdfAnnotationSubtype.WIDGET),
			keptLink,
			own,
		];
		const compacted = compactNativeAnnotationCopies(items);
		expect(compacted.map((item) => item.annotation.id)).toEqual([
			"free-text",
			"sticky",
			"native-link",
			"own",
		]);
	});

	it("does not import a free-text copy onto a native box with a new id", () => {
		const live = foreignNote("pdfium-fresh").annotation;
		const plan = planAnnotationItemImport(
			[foreignNote("stale-id"), highlight("own-highlight")],
			[live],
		);
		expect(plan.imports.map((item) => item.annotation.id)).toEqual([
			"own-highlight",
		]);
		expect(plan.annotationOverrides).toEqual([]);
	});

	it("records an edit only after the annotation is adopted or created here", () => {
		const highlightObject = highlight("native").annotation;
		const freeText = foreignNote("free-text").annotation;
		expect(
			shouldRecordAnnotationEvent(highlightObject, false, "update", {
				contents: "note",
			}),
		).toBe(false);
		expect(
			shouldRecordAnnotationEvent(freeText, true, "update", { contents: "x" }),
		).toBe(true);
		expect(
			shouldRecordAnnotationEvent(
				highlight("own", { custom: { app: "agentero" } }).annotation,
				false,
				"create",
				undefined,
			),
		).toBe(true);
	});

	it("adopts PDF annotations once and rebinds a fresh id without duplicating", () => {
		const liveA = highlight("id-a", { author: "Preview" }).annotation;
		const first = applyNativeAdoption([], [liveA], "main");
		expect(first.changed).toBe(true);
		expect(first.items).toHaveLength(1);
		expect(first.items[0]?.annotation.custom).toMatchObject({
			app: "agentero",
			origin: "pdf",
		});

		const edited = {
			...first.items[0],
			annotation: { ...first.items[0]?.annotation, contents: "note" },
		} as (typeof first.items)[number];
		const liveB = highlight("id-b", { author: "Preview" }).annotation;
		const second = applyNativeAdoption([edited], [liveB], "main");
		expect(second.items).toHaveLength(1);
		expect(second.items[0]?.annotation.id).toBe("id-b");
		expect(second.items[0]?.annotation.contents).toBe("note");
		expect(second.hidden).toEqual([]);

		const plan = planAnnotationItemImport(second.items, [liveB], "main");
		expect(plan.imports).toEqual([]);
		expect(plan.annotationOverrides).toHaveLength(1);
		expect(plan.annotationOverrides[0]?.id).toBe("id-b");
		expect(plan.annotationOverrides[0]?.patch.contents).toBe("note");
	});

	it("keeps a deleted PDF annotation hidden on the next open", () => {
		const adopted = applyNativeAdoption(
			[],
			[highlight("id-a", { author: "Preview" }).annotation],
			"main",
		).items[0];
		if (!adopted) throw new Error("missing adoption");
		const tombstone = adoptionTombstone(adopted.annotation, "main");
		if (!tombstone) throw new Error("missing tombstone");
		const next = applyNativeAdoption(
			[tombstone],
			[highlight("id-c", { author: "Preview" }).annotation],
			"main",
		);
		expect(next.items).toHaveLength(1);
		expect(next.items[0]?.annotation.custom).toMatchObject({ deleted: true });
		expect(next.hidden).toEqual([{ pageIndex: 0, id: "id-c" }]);
	});

	it("adopts a free-text box and leaves links and widgets alone", () => {
		const plan = applyNativeAdoption(
			[],
			[
				foreignNote("box").annotation,
				foreignNote("widget", PdfAnnotationSubtype.WIDGET).annotation,
				link("native-link").annotation,
			],
			"main",
		);
		expect(plan.items.map((item) => item.annotation.id)).toEqual(["box"]);
		expect(plan.items[0]?.annotation.custom).toMatchObject({ origin: "pdf" });
	});
});
