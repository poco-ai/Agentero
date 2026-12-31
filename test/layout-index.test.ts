import { beforeEach, describe, expect, it, vi } from "vitest";

import {
	buildLayoutIndexItems,
	buildLayoutIndexSidecar,
	buildLayoutRegionMarkdownMap,
	formatLayoutRegionMarkdownImage,
	isValidRegionImageRel,
	parseLayoutIndexSidecar,
	regionImageRelPath,
	slugFromTitle,
} from "@/lib/pdf/layout/layout-index";
import type { PdfLayoutRegion } from "@/lib/pdf/layout/types";

vi.mock("@/lib/vault", () => ({
	joinVaultPath: (parent: string, name: string) => `${parent}/${name}`,
	readVaultFile: vi.fn(),
	writeVaultFile: vi.fn(),
}));

function region(
	partial: Partial<PdfLayoutRegion> &
		Pick<PdfLayoutRegion, "id" | "pageIndex" | "kind">,
): PdfLayoutRegion {
	return {
		label: partial.kind,
		score: 0.9,
		readingOrder: 0,
		rect: { x: 0, y: 0, w: 100, h: 100 },
		bbox: { x: 0.1, y: 0.2, w: 0.5, h: 0.3 },
		...partial,
	};
}

describe("slugFromTitle", () => {
	it("parses figure / table / algorithm numbers", () => {
		expect(slugFromTitle("Figure 3: Attention", "figure")).toBe("figure-3");
		expect(slugFromTitle("Fig. 2", "figure")).toBe("figure-2");
		expect(slugFromTitle("Table 1: Results", "table")).toBe("table-1");
		expect(slugFromTitle("Algorithm 4", "algorithm")).toBe("algorithm-4");
	});
});

describe("buildLayoutIndexItems", () => {
	it("keeps sidebar kinds and assigns CLI ids", () => {
		const items = buildLayoutIndexItems([
			region({
				id: "r1",
				pageIndex: 1,
				kind: "image",
				title: "Figure 3: Heads",
				score: 0.95,
				readingOrder: 2,
			}),
			region({
				id: "r2",
				pageIndex: 0,
				kind: "table",
				title: "Table 1: Metrics",
				score: 0.88,
				readingOrder: 1,
			}),
			region({
				id: "r3",
				pageIndex: 2,
				kind: "formula",
				score: 0.8,
				readingOrder: 5,
				titleBbox: { x: 0.8, y: 0.4, w: 0.05, h: 0.02 },
			}),
			region({
				id: "noise",
				pageIndex: 0,
				kind: "text",
				score: 0.99,
			}),
			region({
				id: "low",
				pageIndex: 0,
				kind: "image",
				score: 0.1,
			}),
		]);

		expect(items.map((i) => i.id)).toEqual([
			"figure-3",
			"table-1",
			expect.stringMatching(/^formula-p3-/),
		]);
		expect(items[0]?.page).toBe(2);
		expect(items[0]?.section).toBe("figure");
		expect(items[1]?.page).toBe(1);
		expect(items[1]?.section).toBe("table");
		expect(items[2]?.page).toBe(3);
		expect(items[2]?.section).toBe("formula");
		expect(items.every((i) => i.bbox.w > 0)).toBe(true);
	});

	it("round-trips through parseLayoutIndexSidecar", () => {
		const items = buildLayoutIndexItems([
			region({
				id: "a1",
				pageIndex: 0,
				kind: "algorithm",
				title: "Algorithm 2: Train",
				score: 0.91,
			}),
		]);
		const sidecar = {
			schemaVersion: 1 as const,
			source: {
				mode: "sidebar" as const,
				from: "layout.json" as const,
				generatedAt: "2026-01-01T00:00:00.000Z",
				minScore: 0.3,
			},
			items,
		};
		const parsed = parseLayoutIndexSidecar(sidecar);
		expect(parsed?.items).toHaveLength(1);
		expect(parsed?.items[0]?.id).toBe("algorithm-2");
	});
});

describe("writeLayoutIndex skip-if-unchanged", () => {
	const regions = [
		region({
			id: "fig1",
			pageIndex: 0,
			kind: "image",
			title: "Figure 1: Overview",
			score: 0.9,
			readingOrder: 1,
		}),
	];

	beforeEach(async () => {
		const vault = await import("@/lib/vault");
		vi.mocked(vault.readVaultFile).mockReset();
		vi.mocked(vault.writeVaultFile).mockReset();
	});

	it("skips the write when the existing index matches", async () => {
		const vault = await import("@/lib/vault");
		const { writeLayoutIndex } = await import("@/lib/pdf/layout/io");
		const existing = buildLayoutIndexSidecar(regions);
		existing.source.generatedAt = "2020-01-01T00:00:00.000Z";
		vi.mocked(vault.readVaultFile).mockResolvedValue(JSON.stringify(existing));

		await writeLayoutIndex("/vault/paper", regions);

		expect(vault.writeVaultFile).not.toHaveBeenCalled();
	});

	it("writes when no index exists yet", async () => {
		const vault = await import("@/lib/vault");
		const { writeLayoutIndex } = await import("@/lib/pdf/layout/io");
		vi.mocked(vault.readVaultFile).mockRejectedValue(new Error("not found"));

		await writeLayoutIndex("/vault/paper", regions);

		expect(vault.writeVaultFile).toHaveBeenCalledTimes(1);
	});

	it("writes when the existing index differs", async () => {
		const vault = await import("@/lib/vault");
		const { writeLayoutIndex } = await import("@/lib/pdf/layout/io");
		const existing = buildLayoutIndexSidecar(regions);
		existing.items = [];
		vi.mocked(vault.readVaultFile).mockResolvedValue(JSON.stringify(existing));

		await writeLayoutIndex("/vault/paper", regions);

		expect(vault.writeVaultFile).toHaveBeenCalledTimes(1);
	});
});

describe("layout region markdown image helpers", () => {
	it("mirrors Rust region_image_rel and path validation", () => {
		expect(regionImageRelPath("figure", "Figure-1")).toBe(
			"images/figures/figure-1.png",
		);
		expect(regionImageRelPath("table", "Table 2")).toBe(
			"images/tables/table-2.png",
		);
		expect(regionImageRelPath("algorithm", "alg_1")).toBe(
			"images/algorithms/alg_1.png",
		);
		expect(regionImageRelPath("formula", "formula-p3-0100_0200")).toBe(
			"images/formulas/formula-p3-0100_0200.png",
		);
		expect(isValidRegionImageRel("images/figures/figure-1.png")).toBe(true);
		expect(isValidRegionImageRel("images/figures/../secret.png")).toBe(false);
		expect(isValidRegionImageRel("images/figures/figure-1.jpg")).toBe(false);
		expect(isValidRegionImageRel("images/other/figure-1.png")).toBe(false);
	});

	it("escapes alt text brackets and wraps destinations with spaces or parens", () => {
		expect(
			formatLayoutRegionMarkdownImage({
				paperRelPath: "papers/demo/",
				imageRel: "images/figures/figure-1.png",
				alt: "Figure 1:\n[a] overview",
			}),
		).toBe(
			"![Figure 1: \\[a\\] overview](papers/demo/images/figures/figure-1.png)",
		);
		expect(
			formatLayoutRegionMarkdownImage({
				paperRelPath: "papers/My Paper (2026)",
				imageRel: "images/tables/table-1.png",
				alt: "Table 1",
			}),
		).toBe("![Table 1](<papers/My Paper (2026)/images/tables/table-1.png>)");
		expect(
			formatLayoutRegionMarkdownImage({
				paperRelPath: null,
				imageRel: "images/figures/figure-1.png",
				alt: "Figure 1",
			}),
		).toBeNull();
	});

	it("maps regions preferring layout-index image paths with IoU fallback", () => {
		const r1 = region({
			id: "r1",
			pageIndex: 1,
			kind: "image",
			title: "Figure 1: Overview",
			bbox: { x: 0.1, y: 0.2, w: 0.6, h: 0.3 },
		});
		const r2 = region({
			id: "r2",
			pageIndex: 2,
			kind: "formula",
			bbox: { x: 0.2, y: 0.4, w: 0.5, h: 0.05 },
		});
		const text = region({ id: "t1", pageIndex: 0, kind: "text" });
		const index = buildLayoutIndexSidecar([
			{
				...r1,
				id: "other-merged-id",
				bbox: { x: 0.1, y: 0.2, w: 0.6, h: 0.28 },
			},
		]);
		if (index.items[0]) {
			index.items[0].image = "images/figures/figure-1-custom.png";
		}

		const map = buildLayoutRegionMarkdownMap({
			paperRelPath: "papers/dlite",
			regions: [r1, r2, text],
			layoutIndex: index,
			fallbackAlt: (item, n) => `${item.section} ${n}`,
		});

		expect(map.get("r1")).toBe(
			"![Figure 1: Overview](papers/dlite/images/figures/figure-1-custom.png)",
		);
		expect(map.get("r2")).toMatch(
			/^!\[formula 1\]\(papers\/dlite\/images\/formulas\/formula-p3-.*\.png\)$/,
		);
		expect(map.has("t1")).toBe(false);
		expect(
			buildLayoutRegionMarkdownMap({
				paperRelPath: null,
				regions: [r1],
			}).size,
		).toBe(0);
	});
});
