import { describe, expect, it } from "vitest";
import { claimFindQuery, matchedRecordBibtex } from "@/lib/paper/refs";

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

describe("matchedRecordBibtex", () => {
	it("builds an entry from the matched record", () => {
		const bib = matchedRecordBibtex({
			title: "ReCo: Retrieve and co-segment",
			authors: ["Gyungin Shin", "Weidi Xie"],
			year: 2022,
			venue: "CVPR",
			doi: "10.1109/CVPR52688.2022.01234",
			source: "s2",
		});
		expect(bib.startsWith("@article{shin2022,")).toBe(true);
		expect(bib).toContain("author = {Gyungin Shin and Weidi Xie}");
		expect(bib).toContain("journal = {CVPR}");
		expect(bib).toContain("doi = {10.1109/CVPR52688.2022.01234}");
	});

	it("omits fields the record does not carry", () => {
		const bib = matchedRecordBibtex({ title: "Untitled", source: "crossref" });
		expect(bib).toBe("@article{reference,\n  title = {Untitled}\n}");
	});
});
