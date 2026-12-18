import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type PdfFindScope,
	requestPdfFind,
	subscribePdfFind,
} from "@/lib/pdf/find-request";

const disposers: (() => void)[] = [];

function watch(scope?: PdfFindScope) {
	const listener = vi.fn();
	disposers.push(subscribePdfFind(listener, scope));
	return listener;
}

afterEach(() => {
	for (const dispose of disposers.splice(0)) dispose();
});

describe("requestPdfFind", () => {
	it("only reaches the viewer showing the paper it names", () => {
		const mine = watch({ paperPath: "papers/a" });
		const other = watch({ paperPath: "papers/b" });

		expect(requestPdfFind("segment anything", { paperPath: "papers/a" })).toBe(
			true,
		);
		expect(mine).toHaveBeenCalledTimes(1);
		expect(mine.mock.calls[0][0].query).toBe("segment anything");
		expect(other).not.toHaveBeenCalled();
	});

	it("only reaches the viewer showing the file it names", () => {
		const file = watch({
			paperPath: "papers/a",
			filePath: "/v/papers/a/x.pdf",
		});
		const sibling = watch({
			paperPath: "papers/a",
			filePath: "/v/papers/a/paper.pdf",
		});

		expect(
			requestPdfFind("we follow prior work", {
				filePath: "/v/papers/a/x.pdf",
			}),
		).toBe(true);
		expect(file).toHaveBeenCalledTimes(1);
		expect(sibling).not.toHaveBeenCalled();
	});

	it("reaches every viewer when the caller cannot name a document", () => {
		const first = watch({ paperPath: "papers/a" });
		const second = watch({ paperPath: "papers/b" });

		expect(requestPdfFind("segment anything")).toBe(true);
		expect(first).toHaveBeenCalledTimes(1);
		expect(second).toHaveBeenCalledTimes(1);
	});

	it("waits for the viewer of a paper that is still opening", () => {
		expect(
			requestPdfFind("we follow prior work", { paperPath: "papers/cited" }),
		).toBe(false);

		const late = watch({ paperPath: "papers/cited" });
		expect(late).toHaveBeenCalledTimes(1);
		expect(late.mock.calls[0][0].query).toBe("we follow prior work");
	});

	it("waits for the viewer of a file that is still opening", () => {
		expect(
			requestPdfFind("we follow prior work", {
				filePath: "/v/papers/a/source/agentero-claim-evidence/cite-1.pdf",
			}),
		).toBe(false);

		const samePaperOtherFile = watch({
			paperPath: "papers/a",
			filePath: "/v/papers/a/paper.pdf",
		});
		expect(samePaperOtherFile).not.toHaveBeenCalled();

		const late = watch({
			paperPath: "papers/a",
			filePath: "/v/papers/a/source/agentero-claim-evidence/cite-1.pdf",
		});
		expect(late).toHaveBeenCalledTimes(1);
	});

	it("never hands a queued request to an unrelated paper", () => {
		expect(
			requestPdfFind("we follow prior work", { paperPath: "papers/cited" }),
		).toBe(false);

		const other = watch({ paperPath: "papers/mine" });
		expect(other).not.toHaveBeenCalled();
		// The request survives for the viewer it was meant for.
		const late = watch({ paperPath: "papers/cited" });
		expect(late).toHaveBeenCalledTimes(1);
	});

	it("reports failure when nothing can answer and no document is named", () => {
		expect(requestPdfFind("segment anything")).toBe(false);
		expect(requestPdfFind("   ")).toBe(false);
	});
});
