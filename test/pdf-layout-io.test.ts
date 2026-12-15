import { describe, expect, it } from "vitest";

import {
	LAYOUT_TEXT_ORDER_VERSION,
	layoutSidecarBlocksAnalysis,
	layoutSidecarNeedsTextLayer,
	layoutSidecarNeedsViewerReload,
	layoutSidecarPath,
	layoutSidecarWasReplaced,
	layoutTextBackfillSidecar,
	type PdfLayoutSidecar,
	parseLayoutSidecar,
	sameLayoutParse,
} from "@/lib/pdf/layout/io";

function region(): PdfLayoutSidecar["regions"][number] {
	return {
		id: "body",
		pageIndex: 0,
		kind: "text",
		label: "text",
		score: 0.9,
		readingOrder: 1,
		rect: { x: 10, y: 20, w: 30, h: 40 },
		bbox: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 },
	};
}

describe("layout sidecar", () => {
	it("backfills old MinerU captions once without invalidating the model parse", () => {
		const old: PdfLayoutSidecar = {
			schemaVersion: 3,
			source: {
				mode: "mineru-layout",
				generatedAt: "now",
				textLayerExtracted: true,
			},
			regions: [region()],
		};
		expect(layoutSidecarNeedsTextLayer(old)).toBe(true);
		const updated = layoutTextBackfillSidecar(old, old.regions);
		expect(layoutSidecarNeedsTextLayer(updated)).toBe(false);
		expect(updated.source.generatedAt).toBe("now");
		const parsed = parseLayoutSidecar(updated);
		expect(parsed && layoutSidecarNeedsTextLayer(parsed)).toBe(false);
	});
	it("round-trips source metrics after backfill without rerunning layout", () => {
		const old: PdfLayoutSidecar = {
			schemaVersion: 3,
			source: {
				mode: "embedpdf-layout",
				generatedAt: "now",
				formulaClasses: true,
			},
			regions: [region()],
		};
		const sourceStyle = { fontSize: 10 / 792, bold: false, italic: true };
		const updated = layoutTextBackfillSidecar(old, [
			{ ...region(), sourceStyle },
		]);
		const parsed = parseLayoutSidecar(JSON.parse(JSON.stringify(updated)));
		expect(parsed?.regions[0]?.sourceStyle).toEqual(sourceStyle);
		expect(parsed && layoutSidecarNeedsTextLayer(parsed)).toBe(false);
		expect(parsed?.source.generatedAt).toBe(old.source.generatedAt);
	});
	it("reloads an open viewer only when the sidecar parse is new", () => {
		expect(
			layoutSidecarNeedsViewerReload(null, {
				generatedAt: "t1",
				regionCount: 1,
			}),
		).toBe(true);
		expect(
			layoutSidecarNeedsViewerReload("t1", {
				generatedAt: "t1",
				regionCount: 4,
			}),
		).toBe(false);
		expect(
			layoutSidecarNeedsViewerReload("t1", {
				generatedAt: "t2",
				regionCount: 12,
			}),
		).toBe(true);
		expect(
			layoutSidecarNeedsViewerReload("t1", {
				generatedAt: "t2",
				regionCount: 0,
			}),
		).toBe(false);
		expect(layoutSidecarNeedsViewerReload("t1", null)).toBe(false);
		expect(layoutSidecarWasReplaced("t1", "t2")).toBe(true);
		expect(layoutSidecarWasReplaced("t1", "t1")).toBe(false);
		expect(layoutSidecarWasReplaced("t1", null)).toBe(false);
	});

	it("keeps a non-empty sidecar unless the caller forces a new parse", () => {
		const complete: PdfLayoutSidecar = {
			schemaVersion: 3,
			source: {
				mode: "embedpdf-layout",
				generatedAt: "now",
				textOrderVersion: LAYOUT_TEXT_ORDER_VERSION,
				completeness: {
					pageCount: 1,
					processedPages: [0],
					textLayerComplete: true,
					pageStats: [
						{
							pageIndex: 0,
							regionCount: 1,
							textChars: 100,
							translatableRegionCount: 1,
						},
					],
					warnings: [],
					contentRepairAttempted: false,
				},
			},
			regions: [region()],
		};
		expect(layoutSidecarBlocksAnalysis(false, complete)).toBe(true);
		expect(layoutSidecarBlocksAnalysis(undefined, complete)).toBe(true);
		expect(layoutSidecarBlocksAnalysis(true, complete)).toBe(false);
		expect(
			layoutSidecarBlocksAnalysis(false, {
				...complete,
				source: { mode: "embedpdf-layout", generatedAt: "old" },
			}),
		).toBe(false);
		// A complete parse with body text from an older reading-order pass only
		// needs the text-layer walk, so it must not short-circuit analysis.
		expect(
			layoutSidecarBlocksAnalysis(false, {
				...complete,
				source: { ...complete.source, textOrderVersion: undefined },
			}),
		).toBe(false);
		if (!complete.source.completeness) throw new Error("expected completeness");
		const warning = {
			...complete,
			source: {
				...complete.source,
				completeness: {
					...complete.source.completeness,
					warnings: [{ code: "content-gap" as const, pages: [0] }],
				},
			},
		};
		expect(layoutSidecarBlocksAnalysis(false, warning)).toBe(false);
		expect(
			layoutSidecarBlocksAnalysis(false, {
				...warning,
				source: {
					...warning.source,
					completeness: {
						...warning.source.completeness,
						contentRepairAttempted: true,
					},
				},
			}),
		).toBe(true);
	});

	it("stores under the paper source folder", () => {
		expect(layoutSidecarPath("/vault/papers/demo")).toBe(
			"/vault/papers/demo/source/layout.json",
		);
		expect(layoutSidecarPath("C:\\vault\\papers\\demo")).toBe(
			"C:\\vault\\papers\\demo\\source\\layout.json",
		);
	});

	it("parses raw text-enriched layout regions", () => {
		const sidecar = parseLayoutSidecar({
			schemaVersion: 3,
			source: {
				mode: "embedpdf-layout",
				generatedAt: "2026-08-07T00:00:00Z",
				formulaClasses: true,
			},
			regions: [
				{
					id: "cap",
					pageIndex: 0,
					kind: "figure_title",
					label: "figure_title",
					score: 0.9,
					readingOrder: 1,
					rect: { x: 10, y: 20, w: 30, h: 40 },
					bbox: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 },
					title: "Figure 1: Demo",
					captionRole: "figure_main",
				},
			],
		});

		expect(sidecar?.regions).toHaveLength(1);
		expect(sidecar?.regions[0]?.title).toBe("Figure 1: Demo");
		expect(sidecar?.regions[0]?.captionRole).toBe("figure_main");
	});

	it("accepts the llamaparse-layout source mode", () => {
		const sidecar = parseLayoutSidecar({
			schemaVersion: 3,
			source: {
				mode: "llamaparse-layout",
				generatedAt: "2026-12-15T00:00:00Z",
			},
			regions: [
				{
					id: "llamaparse-0-0",
					pageIndex: 0,
					kind: "image",
					label: "image",
					score: 1,
					readingOrder: 0,
					rect: { x: 10, y: 20, w: 30, h: 40 },
					bbox: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 },
				},
			],
		});
		expect(sidecar?.source.mode).toBe("llamaparse-layout");
		expect(sidecar?.regions).toHaveLength(1);
	});

	it("accepts the paddle-layout source mode", () => {
		const sidecar = parseLayoutSidecar({
			schemaVersion: 3,
			source: {
				mode: "paddle-layout",
				generatedAt: "2026-08-12T00:00:00Z",
			},
			regions: [
				{
					id: "paddle-0-0",
					pageIndex: 0,
					kind: "image",
					label: "image",
					score: 0.9,
					readingOrder: 0,
					rect: { x: 10, y: 20, w: 30, h: 40 },
					bbox: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 },
				},
			],
		});
		expect(sidecar?.source.mode).toBe("paddle-layout");
		expect(sidecar?.regions).toHaveLength(1);
	});

	it("re-analyzes local caches written before the formula-class split", () => {
		// PP-DocLayoutV3 names both formula classes "formula"; the local cache
		// only carries the split once formulaClasses is recorded.
		const legacy = {
			schemaVersion: 3,
			source: { mode: "embedpdf-layout", generatedAt: "old" },
			regions: [region()],
		};
		expect(parseLayoutSidecar(legacy)).toBeNull();
		expect(
			parseLayoutSidecar({
				...legacy,
				source: { ...legacy.source, formulaClasses: true },
			})?.source.formulaClasses,
		).toBe(true);
		// Hosted providers keep their own labels; their cached parses stay valid.
		expect(
			parseLayoutSidecar({
				...legacy,
				source: { mode: "paddle-layout", generatedAt: "old" },
			})?.source.mode,
		).toBe("paddle-layout");
	});

	it("records a finished text-layer walk and keeps the parse timestamp", () => {
		const sidecar = parseLayoutSidecar({
			schemaVersion: 3,
			source: {
				mode: "embedpdf-layout",
				generatedAt: "2026-08-07T00:00:00Z",
				textLayerExtracted: true,
				formulaClasses: true,
			},
			regions: [region()],
		});
		expect(sidecar?.source.textLayerExtracted).toBe(true);
		// Older text-only caches need a one-time style backfill, not a model run.
		expect(sidecar && layoutSidecarNeedsTextLayer(sidecar)).toBe(true);

		const stale = parseLayoutSidecar({
			schemaVersion: 3,
			source: {
				mode: "embedpdf-layout",
				generatedAt: "2026-08-07T00:00:00Z",
				formulaClasses: true,
			},
			regions: [
				{
					...region(),
					text: "Harbor-Index Our third contribution is",
				},
			],
		});
		expect(stale && layoutSidecarNeedsTextLayer(stale)).toBe(true);
		if (!stale) throw new Error("expected sidecar");
		const backfill = layoutTextBackfillSidecar(stale, [
			{ ...stale.regions[0], text: "Our third contribution is Harbor-Index" },
		]);
		expect(backfill.source.generatedAt).toBe("2026-08-07T00:00:00Z");
		expect(backfill.source.textLayerExtracted).toBe(true);
		expect(backfill.regions[0]?.text).toBe(
			"Our third contribution is Harbor-Index",
		);
		expect(sameLayoutParse(stale, stale)).toBe(true);
		expect(
			sameLayoutParse(stale, {
				...stale,
				source: { ...stale.source, generatedAt: "2026-08-08T00:00:00Z" },
			}),
		).toBe(false);
		expect(
			sameLayoutParse(stale, {
				...stale,
				regions: [{ ...stale.regions[0], bbox: { x: 0, y: 0, w: 1, h: 1 } }],
			}),
		).toBe(false);
	});

	it("round-trips page completeness metadata", () => {
		const sidecar = parseLayoutSidecar({
			schemaVersion: 3,
			source: {
				mode: "paddle-layout",
				generatedAt: "now",
				completeness: {
					pageCount: 1,
					processedPages: [0],
					textLayerComplete: true,
					pageStats: [
						{
							pageIndex: 0,
							regionCount: 1,
							textChars: 321,
							translatableRegionCount: 1,
							excludedTextChars: 0,
							visualArea: 0,
						},
					],
					warnings: [{ code: "content-gap", pages: [0] }],
					contentRepairAttempted: true,
				},
			},
			regions: [region()],
		});
		expect(sidecar?.source.completeness).toMatchObject({
			pageCount: 1,
			textLayerComplete: true,
			contentRepairAttempted: true,
			warnings: [{ code: "content-gap", pages: [0] }],
		});
	});

	it("rejects stale schema or malformed regions", () => {
		expect(
			parseLayoutSidecar({
				schemaVersion: 0,
				source: {
					mode: "embedpdf-layout",
					generatedAt: "now",
					formulaClasses: true,
				},
				regions: [],
			}),
		).toBeNull();
		expect(
			parseLayoutSidecar({
				schemaVersion: 3,
				source: {
					mode: "embedpdf-layout",
					generatedAt: "now",
					formulaClasses: true,
				},
				regions: [{ id: "x", kind: "unknown" }],
			}),
		).toBeNull();
		// v1 caches predate abstract + full label map — force re-analysis.
		expect(
			parseLayoutSidecar({
				schemaVersion: 1,
				source: {
					mode: "embedpdf-layout",
					generatedAt: "now",
					formulaClasses: true,
				},
				regions: [],
			}),
		).toBeNull();
	});
});
