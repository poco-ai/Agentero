import { describe, expect, it } from "vitest";
import {
	DEFAULT_EASY_SCHOLAR_RANKS,
	isDefaultEasyScholarRanks,
	normalizeEasyScholarRanks,
	reorderEasyScholarRanks,
	toggleEasyScholarRank,
} from "@/lib/settings/easy-scholar-ranks";

describe("easy-scholar-ranks", () => {
	it("preserves user order while deduping, lowercasing, and dropping unknown ids", () => {
		expect(
			normalizeEasyScholarRanks([
				"sci",
				"if",
				"bogus",
				"sciUp",
				"if5",
				"sci",
				123,
			]),
		).toEqual(["sci", "if", "sciup", "if5"]);
		expect(normalizeEasyScholarRanks([])).toEqual([]);
		expect(normalizeEasyScholarRanks(null)).toEqual([]);
	});

	it("toggles ranks while preserving existing order", () => {
		expect(toggleEasyScholarRank(["sci", "if", "if5"], "if")).toEqual([
			"sci",
			"if5",
		]);
		expect(toggleEasyScholarRank(["sci", "if5"], "ccf")).toEqual([
			"sci",
			"if5",
			"ccf",
		]);
	});

	it("reorders ranks both upward and downward including list edges", () => {
		expect(reorderEasyScholarRanks(["if", "if5", "sci"], "sci", "if")).toEqual([
			"sci",
			"if",
			"if5",
		]);
		expect(reorderEasyScholarRanks(["if", "if5", "sci"], "if", "sci")).toEqual([
			"if5",
			"sci",
			"if",
		]);
		expect(reorderEasyScholarRanks(["if", "if5", "sci"], "if", "if5")).toEqual([
			"if5",
			"if",
			"sci",
		]);
		expect(reorderEasyScholarRanks(["if", "if5", "sci"], "if", "if")).toEqual([
			"if",
			"if5",
			"sci",
		]);
		expect(reorderEasyScholarRanks(["if", "if5"], "ccf", "if")).toEqual([
			"if",
			"if5",
		]);
	});

	it("detects default state by both membership and order", () => {
		expect(isDefaultEasyScholarRanks(DEFAULT_EASY_SCHOLAR_RANKS)).toBe(true);
		const swapped = reorderEasyScholarRanks(
			DEFAULT_EASY_SCHOLAR_RANKS,
			"sci",
			"if",
		);
		expect(isDefaultEasyScholarRanks(swapped)).toBe(false);
		expect(isDefaultEasyScholarRanks(["if", "if5", "sci"])).toBe(false);
	});
});
