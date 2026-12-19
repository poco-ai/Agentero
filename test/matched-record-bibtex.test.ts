import { describe, expect, it } from "vitest";
import {
	citationImportIdentifier,
	formatCitationAuditMarkdown,
	matchedRecordBibtex,
} from "@/lib/paper/refs";

describe("matchedRecordBibtex", () => {
	it("builds a conference entry from a conference venue", () => {
		const bib = matchedRecordBibtex({
			title: "ReCo: Retrieve and co-segment",
			authors: ["Gyungin Shin", "Weidi Xie"],
			year: 2022,
			venue: "CVPR",
			doi: "10.1109/CVPR52688.2022.01234",
			source: "s2",
		});
		expect(bib.startsWith("@inproceedings{shin2022,")).toBe(true);
		expect(bib).toContain("author = {Gyungin Shin and Weidi Xie}");
		expect(bib).toContain("booktitle = {CVPR}");
		expect(bib).toContain("doi = {10.1109/CVPR52688.2022.01234}");
	});

	it("preserves preferred bib key and handles Last, First authors", () => {
		const bib = matchedRecordBibtex(
			{
				title: "Attention Is All You Need",
				authors: ["Vaswani, Ashish"],
				year: 2017,
				venue: "Journal of Machine Learning Research",
				arxivId: "1706.03762",
				source: "openalex",
			},
			"vaswani2017attention",
		);
		expect(bib.startsWith("@article{vaswani2017attention,")).toBe(true);
		expect(bib).toContain("journal = {Journal of Machine Learning Research}");
		expect(bib).toContain("url = {https://arxiv.org/abs/1706.03762}");

		const autoKey = matchedRecordBibtex({
			title: "Attention Is All You Need",
			authors: ["Vaswani, Ashish"],
			year: 2017,
			source: "openalex",
		});
		expect(autoKey.startsWith("@article{vaswani2017,")).toBe(true);
	});

	it("omits fields the record does not carry", () => {
		const bib = matchedRecordBibtex({ title: "Untitled", source: "crossref" });
		expect(bib).toBe("@article{reference,\n  title = {Untitled}\n}");
	});
});

describe("citationImportIdentifier & formatCitationAuditMarkdown", () => {
	it("falls back to tier-1 matched identifiers for import", () => {
		const citation = {
			id: "c1",
			metadata: { title: "Attention Is All You Need" },
			source: "bbl",
			status: "resolved" as const,
		};
		expect(citationImportIdentifier(citation)).toBeNull();
		expect(
			citationImportIdentifier(citation, {
				title: "Attention Is All You Need",
				arxivId: "1706.03762",
				source: "openalex",
			}),
		).toBe("arXiv:1706.03762");
	});

	it("renders a concise Markdown audit report", () => {
		const report = formatCitationAuditMarkdown(
			[
				{
					id: "c1",
					display: "[1]",
					metadata: { title: "Hallucinated Paper" },
					source: "bib",
					status: "resolved",
				},
			],
			{
				schemaVersion: 1,
				generatedAt: "2026-12-18T00:00:00Z",
				summary: { total: 1, verified: 0, minor: 0, major: 1, failed: 0 },
				entries: [
					{
						citationId: "c1",
						status: "major",
						issues: [
							{ field: "not-found", message: "no matching record found" },
						],
					},
				],
				claims: [
					{
						claimId: "claim-1",
						sentence: "Models double accuracy [1].",
						citationId: "c1",
						verdict: "contradicted",
						rationale: "The cited work reports a decrease.",
						evidence: "Accuracy decreased by 3%.",
					},
				],
			},
		);
		expect(report).toContain("# Citation Audit Report");
		expect(report).toContain("**[MAJOR] [1]** Hallucinated Paper");
		expect(report).toContain("**[CONTRADICTED]** Models double accuracy [1].");
		expect(report).toContain("Rationale: The cited work reports a decrease.");
	});
});
