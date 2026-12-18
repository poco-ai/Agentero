import { describe, expect, it } from "vitest";
import { matchedRecordBibtex } from "@/lib/paper/refs";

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
