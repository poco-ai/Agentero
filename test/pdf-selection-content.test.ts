// @vitest-environment jsdom

import type {
	PdfEngine,
	PdfPageGeometry,
	PdfTextRectObject,
} from "@embedpdf/models";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import {
	type PdfPageText,
	type UsePdfPageTextOptions,
	usePdfPageText,
} from "@/components/viewer/pdf/hooks/use-pdf-page-text";
import { resolvePdfDragEndpoint } from "@/lib/pdf/drag-endpoint";
import { translationTextFromRange } from "@/lib/pdf/layout/layout-sentence-selection";
import {
	buildTightSelectionRects,
	isSelectionInsertionRegion,
	selectionInsertionExclusions,
	selectionTextSlices,
} from "@/lib/pdf/selection-appearance";
import {
	selectionMarginCandidates,
	selectionPageMargins,
} from "@/lib/pdf/selection-page-margins";

describe("selection content", () => {
	it.each([
		{ kind: "table" as const },
		{ kind: "figure_title" as const },
		{ kind: "formula" as const },
		{ kind: "formula_number" as const },
		{ kind: "text" as const, label: "vision_footnote" },
		{ kind: "text" as const, label: "footnote" },
		{ kind: "text" as const, label: "footer" },
		{ kind: "text" as const, label: "seal" },
		{ kind: "text" as const, label: "reference" },
		{ kind: "text" as const, label: "reference_content" },
		{ kind: "header" as const, text: "References" },
		{ kind: "header" as const, text: "Table 1: Results" },
	])(
		"skips an intervening $kind block but preserves deliberate selections of it",
		(insertion) => {
			const page: PdfPageGeometry = {
				runs: [100, 400, 600].map((y, row) => ({
					charStart: row * 3,
					rect: { x: 10, y, width: 30, height: 10 },
					glyphs: Array.from({ length: 3 }, (_, i) => ({
						x: 10 + i * 10,
						y,
						width: 10,
						height: 10,
						flags: 0,
					})),
				})),
			};
			const regions = [0, 1].map((pageIndex) => ({
				pageIndex,
				...insertion,
				rect: { x: 10, y: 400, w: 30, h: 10 },
			}));
			const cross = {
				start: { page: 0, index: 1 },
				end: { page: 1, index: 7 },
			};
			const excluded = selectionInsertionExclusions(
				{ 0: page, 1: page },
				cross,
				regions,
			);
			expect(selectionTextSlices(page, 1, 8, excluded.get(0) ?? [])).toEqual([
				{ start: 1, count: 2 },
				{ start: 6, count: 3 },
			]);
			expect(buildTightSelectionRects(page, cross, 1, excluded.get(1))).toEqual(
				[
					{ origin: { x: 10, y: 100 }, size: { width: 30, height: 10 } },
					{ origin: { x: 10, y: 600 }, size: { width: 20, height: 10 } },
				],
			);
			const startedInside = selectionInsertionExclusions(
				{ 0: page, 1: page },
				{ ...cross, start: { page: 0, index: 4 } },
				regions,
			);
			// A press inside a formula keeps that formula only. Other insertions
			// still come back in full when the drag starts on them.
			if (insertion.kind === "formula" || insertion.kind === "formula_number")
				expect(startedInside.size).toBe(1);
			else expect(startedInside.size).toBe(0);
			const captionEnd = { start: cross.start, end: { page: 1, index: 4 } };
			expect(
				selectionInsertionExclusions(
					{ 0: page, 1: page },
					captionEnd,
					regions,
					0,
				).size,
			).toBe(2);
			// Upward drags use the actual origin, not the sorted range's start.
			const upward = selectionInsertionExclusions(
				{ 0: page, 1: page },
				captionEnd,
				regions,
				1,
			);
			if (insertion.kind === "formula" || insertion.kind === "formula_number")
				expect(upward.size).toBe(1);
			else expect(upward.size).toBe(0);
			expect(
				selectionInsertionExclusions(
					{ 0: page, 1: page },
					{ start: { page: 0, index: 4 }, end: cross.end },
					regions,
					1,
				).size,
			).toBe(2);
			const samePage = selectionInsertionExclusions(
				{ 0: page },
				{ start: { page: 0, index: 1 }, end: { page: 0, index: 7 } },
				regions,
			);
			if (insertion.kind === "formula" || insertion.kind === "formula_number")
				expect(samePage.get(0)).toHaveLength(1);
			else expect(samePage.size).toBe(0);
		},
	);
	it("keeps prose references, section headings and inline formulas in the body flow", () => {
		for (const region of [
			{ kind: "text" as const, text: "Figure 1 shows the results." },
			{ kind: "header" as const, text: "4. Experiments" },
			{ kind: "header" as const, text: "Algorithm design" },
			{ kind: "formula" as const, label: "inline_formula" },
		]) {
			expect(
				isSelectionInsertionRegion({
					...region,
					pageIndex: 0,
					rect: { x: 10, y: 400, w: 30, h: 10 },
				}),
			).toBe(false);
		}
	});
	it("excludes a table superscript just outside the detector boundary", () => {
		const geometry: PdfPageGeometry = {
			runs: [
				{
					charStart: 0,
					rect: { x: 10, y: 100, width: 10, height: 10 },
					glyphs: [{ x: 10, y: 100, width: 10, height: 10, flags: 0 }],
				},
				{
					charStart: 1,
					rect: { x: 40, y: 400, width: 2, height: 4 },
					glyphs: [{ x: 40, y: 400, width: 2, height: 4, flags: 0 }],
				},
			],
		};
		const selection = {
			start: { page: 0, index: 0 },
			end: { page: 1, index: 0 },
		};
		const excluded = selectionInsertionExclusions({ 0: geometry }, selection, [
			{ pageIndex: 0, kind: "table", rect: { x: 10, y: 390, w: 30, h: 20 } },
		]);
		expect(selectionTextSlices(geometry, 0, 2, excluded.get(0) ?? [])).toEqual([
			{ start: 0, count: 1 },
		]);
		expect(
			buildTightSelectionRects(geometry, selection, 0, excluded.get(0)),
		).toHaveLength(1);
	});
	it("preserves formulas surrounded by prose on one line but excludes display formulas and their numbers", () => {
		const geometry: PdfPageGeometry = {
			runs: [
				{
					charStart: 0,
					rect: { x: 0, y: 100, width: 120, height: 10 },
					glyphs: Array.from({ length: 12 }, (_, i) => ({
						x: i * 10,
						y: 100,
						width: 10,
						height: 10,
						flags: 0,
					})),
				},
			],
		};
		const formula = {
			kind: "formula" as const,
			pageIndex: 0,
			rect: { x: 40, y: 100, w: 30, h: 10 },
		};
		const selection = {
			start: { page: 0, index: 0 },
			end: { page: 1, index: 0 },
		};
		expect(
			selectionInsertionExclusions({ 0: geometry }, selection, [formula]).size,
		).toBe(0);
		const number = {
			kind: "formula_number" as const,
			pageIndex: 0,
			rect: { x: 100, y: 100, w: 20, h: 10 },
		};
		const display: PdfPageGeometry = {
			runs: [
				{
					...geometry.runs[0],
					glyphs: geometry.runs[0].glyphs.map((glyph, i) =>
						(i >= 4 && i <= 6) || i >= 10 ? glyph : { ...glyph, y: 200 },
					),
				},
			],
		};
		expect(
			selectionInsertionExclusions({ 0: display }, selection, [
				formula,
				number,
			]).get(0),
		).toHaveLength(2);
		const tall: PdfPageGeometry = {
			runs: [
				{
					charStart: 0,
					rect: { x: 130, y: 100, width: 20, height: 10 },
					glyphs: [0, 1].map((i) => ({
						x: 130 + i * 10,
						y: 100,
						width: 10,
						height: 10,
						flags: 0,
					})),
				},
			],
		};
		expect(
			selectionInsertionExclusions({ 0: tall }, selection, [
				{
					kind: "formula" as const,
					pageIndex: 0,
					rect: { x: 40, y: 90, w: 50, h: 30 },
				},
			]).get(0),
		).toHaveLength(1);
		expect(
			selectionInsertionExclusions(
				{ 0: tall },
				{ start: { page: 0, index: 0 }, end: { page: 0, index: 1 } },
				[
					{
						kind: "formula" as const,
						pageIndex: 0,
						rect: { x: 40, y: 90, w: 50, h: 30 },
					},
				],
			).get(0),
		).toHaveLength(1);
	});
	it("trusts the detector's formula class over the neighbour heuristic", () => {
		const geometry: PdfPageGeometry = {
			runs: [
				{
					charStart: 0,
					rect: { x: 0, y: 100, width: 120, height: 10 },
					glyphs: Array.from({ length: 12 }, (_, i) => ({
						x: i * 10,
						y: 100,
						width: 10,
						height: 10,
						flags: 0,
					})),
				},
			],
		};
		const selection = {
			start: { page: 0, index: 0 },
			end: { page: 1, index: 0 },
		};
		// Inline math sits inside the text line: selectable even when the box
		// covers neighbouring glyphs and the heuristic finds no neighbour.
		const inline: PdfPageGeometry = {
			runs: [
				{
					...geometry.runs[0],
					glyphs: geometry.runs[0].glyphs.filter((glyph) => glyph.x >= 40),
				},
			],
		};
		const inlineRegion = {
			kind: "formula" as const,
			label: "inline_formula",
			pageIndex: 0,
			rect: { x: 0, y: 100, w: 70, h: 10 },
		};
		expect(
			selectionInsertionExclusions({ 0: inline }, selection, [inlineRegion])
				.size,
		).toBe(0);
		// A display label must not punch one word out of a prose line.
		expect(
			selectionInsertionExclusions({ 0: geometry }, selection, [
				{
					kind: "formula" as const,
					label: "display_formula",
					pageIndex: 0,
					rect: { x: 40, y: 100, w: 30, h: 10 },
				},
			]).size,
		).toBe(0);
		const alone: PdfPageGeometry = {
			runs: [
				{
					charStart: 0,
					rect: { x: 0, y: 40, width: 80, height: 10 },
					glyphs: Array.from({ length: 8 }, (_, i) => ({
						x: i * 10,
						y: 40,
						width: 10,
						height: 10,
						flags: 0,
					})),
				},
				{
					charStart: 8,
					rect: { x: 40, y: 100, width: 30, height: 10 },
					glyphs: [0, 1, 2].map((i) => ({
						x: 40 + i * 10,
						y: 100,
						width: 10,
						height: 10,
						flags: 0,
					})),
				},
			],
		};
		expect(
			selectionInsertionExclusions(
				{ 0: alone },
				{ start: { page: 0, index: 0 }, end: { page: 0, index: 10 } },
				[
					{
						kind: "formula" as const,
						label: "display_formula",
						pageIndex: 0,
						rect: { x: 40, y: 100, w: 30, h: 10 },
					},
				],
			).get(0),
		).toHaveLength(1);
	});
	it("keeps the pressed formula and still skips a later display formula", () => {
		function row(charStart: number, y: number) {
			return {
				charStart,
				rect: { x: 10, y, width: 30, height: 10 },
				glyphs: [0, 1, 2].map((i) => ({
					x: 10 + i * 10,
					y,
					width: 10,
					height: 10,
					flags: 0,
				})),
			};
		}
		const geometry: PdfPageGeometry = {
			runs: [row(0, 100), row(3, 200), row(6, 300), row(9, 400)],
		};
		const formulas = [100, 300].map((y) => ({
			kind: "formula" as const,
			label: "display_formula",
			pageIndex: 0,
			rect: { x: 10, y, w: 30, h: 10 },
		}));
		const selection = {
			start: { page: 0, index: 0 },
			end: { page: 0, index: 11 },
		};
		// Reading-order end is body, so the page alone still drops both formulas.
		expect(
			selectionInsertionExclusions({ 0: geometry }, selection, formulas, 0).get(
				0,
			),
		).toHaveLength(2);
		const pressed = selectionInsertionExclusions(
			{ 0: geometry },
			selection,
			formulas,
			0,
			"scan",
			0,
		);
		expect(pressed.get(0)).toEqual([
			{ origin: { x: 10, y: 300 }, size: { width: 30, height: 10 } },
		]);
		expect(
			selectionTextSlices(geometry, 0, 12, pressed.get(0) ?? []).some(
				(slice) => slice.start === 0,
			),
		).toBe(true);
		expect(
			selectionInsertionExclusions(
				{ 0: geometry },
				selection,
				formulas,
				0,
				"scan",
				9,
			).get(0),
		).toHaveLength(2);
	});
	it("skips centered and numbered display formulas that layout analysis missed", () => {
		function run(
			charStart: number,
			x: number,
			y: number,
			count: number,
			width = 8,
			height = 10,
		) {
			return {
				charStart,
				rect: { x, y, width: count * width, height },
				glyphs: Array.from({ length: count }, (_, index) => ({
					x: x + index * width,
					y,
					width,
					height,
					flags: 0,
				})),
			};
		}
		const geometry: PdfPageGeometry = {
			runs: [
				run(0, 40, 80, 40),
				run(40, 40, 100, 40),
				run(80, 40, 120, 40),
				run(120, 150, 160, 10),
				run(130, 336, 160, 3),
				run(133, 170, 152, 1, 4, 5),
				run(134, 40, 200, 40),
				run(174, 150, 240, 8),
				run(182, 40, 280, 6),
				run(188, 40, 320, 40),
				{
					...run(228, 70, 320, 1, 4, 5),
					glyphs: [{ x: 70, y: 312, width: 4, height: 5, flags: 0 }],
				},
				run(229, 160, 360, 8),
				run(237, 176, 352, 1, 4, 5),
			],
		};
		const right: PdfPageGeometry = {
			runs: [
				run(0, 40, 80, 30),
				run(30, 40, 100, 30),
				run(60, 40, 120, 30),
				run(90, 320, 80, 30),
				run(120, 320, 100, 30),
				run(150, 320, 120, 30),
				run(180, 90, 180, 8),
				run(188, 256, 180, 3),
				run(191, 320, 200, 30),
			],
		};
		const selection = {
			start: { page: 0, index: 0 },
			end: { page: 1, index: 0 },
		};
		const excluded = selectionInsertionExclusions(
			{ 0: geometry },
			selection,
			[],
		);
		const covered = new Set<number>();
		for (const slice of selectionTextSlices(
			geometry,
			0,
			238,
			excluded.get(0) ?? [],
		)) {
			for (let index = 0; index < slice.count; index++)
				covered.add(slice.start + index);
		}
		for (const index of [120, 130, 133, 229, 237])
			expect(covered.has(index)).toBe(false);
		for (const index of [0, 134, 174, 182, 188, 228])
			expect(covered.has(index)).toBe(true);
		const rightExcluded = selectionInsertionExclusions(
			{ 0: right },
			selection,
			[],
		);
		const rightCovered = new Set<number>();
		for (const slice of selectionTextSlices(
			right,
			0,
			221,
			rightExcluded.get(0) ?? [],
		)) {
			for (let index = 0; index < slice.count; index++)
				rightCovered.add(slice.start + index);
		}
		expect(rightCovered.has(180)).toBe(false);
		expect(rightCovered.has(188)).toBe(false);
		expect(rightCovered.has(191)).toBe(true);
		const samePage = {
			start: { page: 0, index: 0 },
			end: { page: 0, index: 237 },
		};
		const sameExcluded = selectionInsertionExclusions(
			{ 0: geometry },
			samePage,
			[],
		);
		const sameCovered = new Set<number>();
		for (const slice of selectionTextSlices(
			geometry,
			0,
			238,
			sameExcluded.get(0) ?? [],
		)) {
			for (let index = 0; index < slice.count; index++)
				sameCovered.add(slice.start + index);
		}
		expect(sameCovered.has(120)).toBe(false);
		expect(sameCovered.has(130)).toBe(false);
		expect(sameCovered.has(0)).toBe(true);
		const deliberate = selectionInsertionExclusions(
			{ 0: geometry },
			{ start: { page: 0, index: 120 }, end: { page: 0, index: 173 } },
			[],
		);
		const deliberateCovered = new Set<number>();
		for (const slice of selectionTextSlices(
			geometry,
			120,
			54,
			deliberate.get(0) ?? [],
		)) {
			for (let index = 0; index < slice.count; index++)
				deliberateCovered.add(slice.start + index);
		}
		expect(deliberateCovered.has(120)).toBe(true);
		expect(deliberateCovered.has(130)).toBe(true);
		expect(deliberateCovered.has(133)).toBe(true);
	});
	it("keeps a full prose line and a word in the middle of that line", () => {
		function run(
			charStart: number,
			x: number,
			y: number,
			count: number,
			width = 8,
			height = 10,
		) {
			return {
				charStart,
				rect: { x, y, width: count * width, height },
				glyphs: Array.from({ length: count }, (_, index) => ({
					x: x + index * width,
					y,
					width,
					height,
					flags: 0,
				})),
			};
		}
		const script = (charStart: number, x: number, y: number) => ({
			...run(charStart, x, y, 1, 4, 5),
			glyphs: [{ x, y, width: 4, height: 5, flags: 0 }],
		});
		const geometry: PdfPageGeometry = {
			runs: [
				run(0, 40, 80, 40),
				run(40, 40, 100, 40),
				run(80, 40, 120, 40),
				run(120, 40, 160, 34),
				run(154, 336, 160, 3),
				script(157, 80, 152),
				run(158, 40, 220, 8),
				run(166, 160, 220, 8),
				run(174, 280, 220, 8),
				script(182, 176, 212),
				run(183, 40, 280, 40),
			],
		};
		const excluded = selectionInsertionExclusions(
			{ 0: geometry },
			{ start: { page: 0, index: 0 }, end: { page: 1, index: 0 } },
			[],
		);
		const covered = new Set<number>();
		for (const slice of selectionTextSlices(
			geometry,
			0,
			223,
			excluded.get(0) ?? [],
		)) {
			for (let index = 0; index < slice.count; index++)
				covered.add(slice.start + index);
		}
		for (const index of [120, 140, 154, 157, 158, 166, 174, 182, 183])
			expect(covered.has(index)).toBe(true);
	});
	it("keeps prose when descenders and commas are split onto their own baseline", () => {
		const glyph = (x: number, tightY: number, tightHeight: number) => ({
			x,
			y: 96,
			width: 8,
			height: 12,
			tightX: x,
			tightY,
			tightWidth: 8,
			tightHeight,
			flags: 0,
		});
		const run = (
			charStart: number,
			x: number,
			tightY: number,
			tightHeight: number,
			count = 1,
		) => ({
			charStart,
			rect: { x, y: 96, width: 8 * count, height: 12 },
			glyphs: Array.from({ length: count }, (_, index) =>
				glyph(x + index * 8, tightY, tightHeight),
			),
		});
		const geometry: PdfPageGeometry = {
			runs: [
				run(0, 40, 40, 4, 30),
				run(30, 40, 60, 4, 30),
				run(60, 40, 80, 4, 30),
				run(90, 40, 100, 4, 10),
				run(100, 122, 102, 6),
				run(101, 132, 100, 4, 2),
				run(103, 150, 102, 6),
				run(104, 160, 98, 10),
				run(105, 170, 100, 4, 2),
				run(107, 188, 106, 3),
				run(108, 198, 100, 4, 8),
			],
		};
		const excluded = selectionInsertionExclusions(
			{ 0: geometry },
			{ start: { page: 0, index: 0 }, end: { page: 0, index: 115 } },
			[],
		);
		const covered = new Set<number>();
		for (const slice of selectionTextSlices(
			geometry,
			0,
			116,
			excluded.get(0) ?? [],
		)) {
			for (let index = 0; index < slice.count; index++)
				covered.add(slice.start + index);
		}
		for (const index of [90, 100, 101, 104, 107, 108])
			expect(covered.has(index)).toBe(true);
	});

	const size = { width: 600, height: 800 };
	function line(content: string, y = 45): PdfTextRectObject {
		return {
			content,
			rect: { origin: { x: 40, y }, size: { width: 400, height: 12 } },
		} as PdfTextRectObject;
	}

	it("skips a paper-title running header while retaining the first-page title and body headings", () => {
		const title =
			"AgentCompass: A Unified Evaluation Infrastructure for Agent Capabilities";
		const pages = new Map(
			[0, 1].map((page) => [
				page,
				selectionMarginCandidates(
					[line(title), line("3. Evaluation Method", 120)],
					size,
				),
			]),
		);
		const headers = selectionPageMargins(pages, title);
		expect(headers.has(0)).toBe(false);
		expect(headers.get(1)).toEqual([line(title).rect]);
	});

	it("recognizes repeated margin text without catalog metadata and keeps unique top headings", () => {
		const pages = new Map([
			[1, selectionMarginCandidates([line("A repeating running title")], size)],
			[
				2,
				selectionMarginCandidates(
					[line("A repeating running title"), line("4. Experiments", 78)],
					size,
				),
			],
		]);
		const headers = selectionPageMargins(pages);
		expect(headers.get(1)).toEqual([line("A repeating running title").rect]);
		expect(headers.get(2)).toHaveLength(1);
	});

	it("excludes numeric page footers while retaining body numbers and numeric text in prose", () => {
		const footer = line("4", 760);
		footer.rect.origin.x = 550;
		footer.rect.size.width = 8;
		const candidates = selectionMarginCandidates(
			[footer, line("42", 420), line("Accuracy 95", 720)],
			size,
		);
		expect(selectionPageMargins(new Map([[0, candidates]])).get(0)).toEqual([
			footer.rect,
		]);
	});
	it.each(["S3", "iv", "Page 3 of 10", "3/10", "第3页 共10页", "— 3 —"])(
		"excludes the margin page number %s while preserving the same text in the body",
		(content) => {
			const footer = line(content, 760);
			footer.rect.origin.x = 500;
			footer.rect.size.width = 90;
			const body = line(content, 420);
			const candidates = selectionMarginCandidates([footer, body], size);
			expect(selectionPageMargins(new Map([[0, candidates]])).get(0)).toEqual([
				footer.rect,
			]);
		},
	);
	it("filters repeated nonnumeric footers without removing unique body-like lines in the bottom margin", () => {
		const repeated = line("Journal of Research © 2026", 760);
		const unique = line("This sentence continues the body", 720);
		const pages = new Map([
			[0, selectionMarginCandidates([repeated, unique], size)],
			[1, selectionMarginCandidates([repeated], size)],
		]);
		expect(selectionPageMargins(pages).get(0)).toEqual([repeated.rect]);
		expect(selectionPageMargins(pages).get(1)).toEqual([repeated.rect]);
	});
	it("keeps a left-aligned section number at the top and filters a short right-aligned page number", () => {
		const section = line("IV", 70);
		section.rect.size.width = 20;
		const page = line("S3", 40);
		page.rect.origin.x = 550;
		page.rect.size.width = 20;
		expect(
			selectionPageMargins(
				new Map([[1, selectionMarginCandidates([section, page], size)]]),
			).get(1),
		).toEqual([page.rect]);
	});

	it("uses matching glyph ranges for highlight and translation", () => {
		const geometry: PdfPageGeometry = {
			runs: [10, 40].map((y, row) => ({
				charStart: row * 3,
				rect: { x: 10, y, width: 30, height: 10 },
				glyphs: Array.from({ length: 3 }, (_, index) => ({
					x: 10 + index * 10,
					y,
					width: 10,
					height: 10,
					flags: 0,
				})),
			})),
		};
		const excluded = [
			{ origin: { x: 10, y: 10 }, size: { width: 30, height: 10 } },
		];
		const cross = { start: { page: 0, index: 1 }, end: { page: 1, index: 5 } };
		expect(selectionTextSlices(geometry, 0, 6, excluded)).toEqual([
			{ start: 3, count: 3 },
		]);
		expect(buildTightSelectionRects(geometry, cross, 1, excluded)).toEqual([
			{ origin: { x: 10, y: 40 }, size: { width: 30, height: 10 } },
		]);
		expect(
			buildTightSelectionRects(
				geometry,
				{ start: { page: 1, index: 0 }, end: { page: 1, index: 2 } },
				1,
				excluded,
			),
		).toEqual([]);
	});
});

describe("page text loading", () => {
	it("shares pending prefetches with a cross-page selection and returns detected headers and page numbers", async () => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		const pending = new Map<number, (rects: PdfTextRectObject[]) => void>();
		const getPageTextRects = vi.fn((_doc, page: { index: number }) => ({
			toPromise: () =>
				new Promise<PdfTextRectObject[]>((resolve) =>
					pending.set(page.index, resolve),
				),
		}));
		const doc = {
			pages: [0, 1].map((index) => ({
				index,
				size: { width: 600, height: 800 },
			})),
		};
		const options = {
			engine: { getPageTextRects } as unknown as PdfEngine,
			docCap: { getDocument: () => doc },
			docId: "doc",
			totalPages: 2,
			currentPage: 1,
			paperTitle: "AgentCompass paper title",
			translates: [],
			threads: [],
			highlights: [],
			visualTraces: [],
		} as unknown as UsePdfPageTextOptions;
		let text!: PdfPageText;
		function Probe() {
			text = usePdfPageText(options);
			return null;
		}
		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);
		try {
			await act(() => root.render(createElement(Probe)));
			expect(getPageTextRects).toHaveBeenCalledTimes(2);
			const result = text.ensureSelectionTextExclusions([0, 1]);
			expect(getPageTextRects).toHaveBeenCalledTimes(2);
			await act(async () => {
				for (const [page, resolve] of pending)
					resolve([
						{
							content: options.paperTitle,
							rect: {
								origin: { x: 100, y: 40 },
								size: { width: 300, height: 12 },
							},
						},
						{
							content: String(page + 1),
							rect: {
								origin: { x: 550, y: 760 },
								size: { width: 10, height: 12 },
							},
						},
						...(page === 1
							? [
									{
										content: "Table 4: Recovered caption.",
										rect: {
											origin: { x: 40, y: 200 },
											size: { width: 300, height: 12 },
										},
									},
								]
							: []),
					] as PdfTextRectObject[]);
				const margins = await result;
				expect(margins.get(0)).toHaveLength(1);
				expect(margins.get(1)).toHaveLength(3);
				expect(margins.get(1)).toContainEqual({
					origin: { x: 40, y: 200 },
					size: { width: 300, height: 12 },
				});
			});
			await text.ensureSelectionTextExclusions([0, 1]);
			expect(getPageTextRects).toHaveBeenCalledTimes(2);
		} finally {
			await act(() => root.unmount());
			container.remove();
			vi.unstubAllGlobals();
		}
	});
});

describe("translation DOM text", () => {
	it("copies only translated page text across intervening comments and chrome", () => {
		const host = document.createElement("div");
		host.innerHTML = `<div><p data-layout-item="first">第一页译文</p><aside data-pdf-chrome><p>批注正文</p><textarea>编辑中的批注</textarea></aside></div><div><div data-pdf-chrome>页顶控件</div><p data-layout-item="second">第二页译文</p></div>`;
		document.body.append(host);
		try {
			const first = host.querySelector(
				'[data-layout-item="first"]',
			)?.firstChild;
			const second = host.querySelector(
				'[data-layout-item="second"]',
			)?.firstChild;
			if (!first || !second) throw new Error("Missing translated text");
			const range = document.createRange();
			range.setStart(first, 2);
			range.setEnd(second, 3);
			expect(range.toString()).toContain("批注正文");
			expect(translationTextFromRange(range, host)).toBe("页译文 第二页");
		} finally {
			host.remove();
		}
	});
});

describe("drag endpoints in a line of horizontal PDF text", () => {
	const make = (x: number, width: number, y = 0) => ({
		x,
		y,
		width,
		height: 11,
		flags: 0,
	});
	const glyphs = [
		make(79, 5),
		{ ...make(84, 3), tightX: 85, tightWidth: 1, tightY: 8, tightHeight: 1 },
		{ ...make(0, 0), flags: 2 },
		make(89, 6),
		make(95, 5),
	];
	const geo = {
		runs: [
			{
				charStart: 0,
				rect: { x: 79, y: 0, width: 8, height: 11 },
				glyphs: glyphs.slice(0, 3),
			},
			{
				charStart: 3,
				rect: { x: 89, y: 0, width: 11, height: 11 },
				glyphs: glyphs.slice(3),
			},
		],
	};
	it("puts the gap after the period on the selected side in either drag direction", () => {
		for (const hit of [0, 1, 3]) {
			expect(resolvePdfDragEndpoint(geo, hit, 88.5, true)).toBe(1);
			expect(resolvePdfDragEndpoint(geo, hit, 88.5, false)).toBe(3);
		}
		expect(resolvePdfDragEndpoint(geo, 1, 92.5, true)).toBe(3);
		expect(resolvePdfDragEndpoint(geo, 1, 84, true)).toBe(0);
	});
	it.each([
		{ fontSize: 8, tightHeight: 8 },
		{ fontSize: undefined, tightHeight: 8 },
		{ fontSize: undefined, tightHeight: undefined },
	])(
		"keeps both drag directions on the original baseline with padded boxes (font $fontSize, ink $tightHeight)",
		({ fontSize, tightHeight }) => {
			const runs = [0, 10].map((y, charStart) => {
				const x = charStart * 4;
				const rect = { x, y, width: 8, height: 30 };
				return {
					charStart,
					rect,
					fontSize,
					glyphs: [{ ...rect, flags: 0, tightY: y + 12, tightHeight }],
				};
			});
			const page = { runs };
			// Same x lies inside both loose boxes, but the visible ink is on different lines.
			expect(resolvePdfDragEndpoint(page, 0, 7, false)).toBe(0);
			expect(resolvePdfDragEndpoint(page, 1, 5, true)).toBe(1);
		},
	);
	it("keeps the endpoint on the hit line and respects descending reading order", () => {
		const geometry = (glyphs: (typeof geo.runs)[number]["glyphs"]) => ({
			runs: [
				{ charStart: 0, rect: { x: 0, y: 0, width: 100, height: 30 }, glyphs },
			],
		});
		expect(
			resolvePdfDragEndpoint(
				geometry([make(80, 5), make(83, 6, 15)]),
				0,
				88,
				true,
			),
		).toBe(0);
		expect(
			resolvePdfDragEndpoint(geometry([make(90, 6), make(80, 5)]), 1, 87, true),
		).toBe(0);
		expect(
			resolvePdfDragEndpoint(
				geometry([make(90, 6), make(80, 5)]),
				0,
				87,
				false,
			),
		).toBe(1);
	});
});
