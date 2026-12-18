import { describe, expect, it } from "vitest";
import { claimFindQuery, evidenceFindQuery } from "@/lib/pdf/find-query";

describe("claimFindQuery", () => {
	it("drops cite markers and keeps a short leading fragment", () => {
		expect(
			claimFindQuery(
				"Deep models segment open vocabularies well [openseg; zsseg].",
			),
		).toBe("Deep models segment open vocabularies well");
	});

	it("never asks the find bar for more than a short window", () => {
		const sentence = `${"alpha beta gamma delta epsilon zeta eta theta ".repeat(4)}[key]`;
		const query = claimFindQuery(sentence);
		expect(query).not.toBeNull();
		expect((query ?? "").length).toBeLessThanOrEqual(60);
		expect((query ?? "").split(" ").length).toBeLessThanOrEqual(8);
	});

	it("gives up on text that cannot seed a search", () => {
		expect(claimFindQuery("[12]")).toBeNull();
		expect(claimFindQuery("   ")).toBeNull();
		expect(claimFindQuery("short")).toBeNull();
	});
});

describe("evidenceFindQuery", () => {
	it("keeps bracketed text that belongs to the quoted passage", () => {
		expect(evidenceFindQuery("We follow [12] and report a 3.2% gain.")).toBe(
			"We follow [12] and report a 3.2% gain",
		);
	});

	it("gives up on a passage too short to be a match", () => {
		expect(evidenceFindQuery("Fig. 3")).toBeNull();
	});
});
