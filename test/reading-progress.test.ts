import { describe, expect, it } from "vitest";
import {
	type PaperReadingProgress,
	readingFraction,
	readingSortValue,
	readingState,
} from "@/lib/paper/reading-progress";

const progress = (
	over: Partial<PaperReadingProgress> = {},
): PaperReadingProgress => ({
	currentPage: 0,
	furthestPage: 0,
	pageCount: 0,
	finished: false,
	updatedAt: "",
	...over,
});

describe("readingState", () => {
	it("is unread until the reader gets past the first page", () => {
		expect(readingState(undefined)).toBe("unread");
		expect(readingState(progress())).toBe("unread");
		expect(readingState(progress({ furthestPage: 1, pageCount: 30 }))).toBe(
			"unread",
		);
	});

	it("is reading once a later page was reached", () => {
		expect(readingState(progress({ furthestPage: 2, pageCount: 30 }))).toBe(
			"reading",
		);
	});

	it("is read when the reader marked it finished, pages or not", () => {
		expect(readingState(progress({ finished: true }))).toBe("read");
		expect(
			readingState(
				progress({ finished: true, furthestPage: 3, pageCount: 30 }),
			),
		).toBe("read");
	});
});

describe("readingFraction", () => {
	it("reports the share of the paper reached", () => {
		expect(readingFraction(progress({ furthestPage: 12, pageCount: 40 }))).toBe(
			0.3,
		);
	});

	it("counts a finished paper as fully read", () => {
		expect(readingFraction(progress({ finished: true }))).toBe(1);
		expect(
			readingFraction(
				progress({ finished: true, furthestPage: 2, pageCount: 40 }),
			),
		).toBe(1);
	});

	it("stays at zero without a page count and never exceeds one", () => {
		expect(readingFraction(progress({ furthestPage: 5 }))).toBe(0);
		expect(readingFraction(progress({ furthestPage: 50, pageCount: 40 }))).toBe(
			1,
		);
	});
});

describe("readingSortValue", () => {
	it("orders finished above reading above unread", () => {
		const unread = readingSortValue(undefined);
		const reading = readingSortValue(
			progress({ furthestPage: 10, pageCount: 40 }),
		);
		const finished = readingSortValue(progress({ finished: true }));
		expect(reading).toBeGreaterThan(unread);
		expect(finished).toBeGreaterThan(reading);
	});
});
