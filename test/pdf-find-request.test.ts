import { afterEach, describe, expect, it, vi } from "vitest";
import { requestPdfFind, subscribePdfFind } from "@/lib/pdf/find-request";

const disposers: (() => void)[] = [];

function watch(paperPath?: string | null) {
	const listener = vi.fn();
	disposers.push(subscribePdfFind(listener, paperPath));
	return listener;
}

afterEach(() => {
	for (const dispose of disposers.splice(0)) dispose();
});

describe("requestPdfFind", () => {
	it("only reaches the viewer showing the paper it names", () => {
		const mine = watch("papers/a");
		const other = watch("papers/b");

		expect(requestPdfFind("segment anything", "papers/a")).toBe(true);
		expect(mine).toHaveBeenCalledTimes(1);
		expect(mine.mock.calls[0][0].query).toBe("segment anything");
		expect(other).not.toHaveBeenCalled();
	});

	it("reaches every viewer when the caller cannot name a paper", () => {
		const first = watch("papers/a");
		const second = watch("papers/b");

		expect(requestPdfFind("segment anything")).toBe(true);
		expect(first).toHaveBeenCalledTimes(1);
		expect(second).toHaveBeenCalledTimes(1);
	});

	it("waits for the viewer of a paper that is still opening", () => {
		expect(requestPdfFind("we follow prior work", "papers/cited")).toBe(false);

		const late = watch("papers/cited");
		expect(late).toHaveBeenCalledTimes(1);
		expect(late.mock.calls[0][0].query).toBe("we follow prior work");
	});

	it("never hands a queued request to an unrelated paper", () => {
		expect(requestPdfFind("we follow prior work", "papers/cited")).toBe(false);

		const other = watch("papers/mine");
		expect(other).not.toHaveBeenCalled();
		// The request survives for the viewer it was meant for.
		const late = watch("papers/cited");
		expect(late).toHaveBeenCalledTimes(1);
	});

	it("reports failure when nothing can answer and no paper is named", () => {
		expect(requestPdfFind("segment anything")).toBe(false);
		expect(requestPdfFind("   ")).toBe(false);
	});
});
