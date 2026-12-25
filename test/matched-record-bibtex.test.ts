import { describe, expect, it } from "vitest";
import {
	citationImportIdentifier,
	formatCitationAuditMarkdown,
	matchedRecordBibtex,
} from "@/lib/writing/citation-audit";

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

	it("escapes BibTeX special characters in text fields without mangling URLs or DOIs", () => {
		const bib = matchedRecordBibtex(
			{
				title: "100% Fast & Safe_Model #1 {unbalanced\nTitle",
				authors: ["A & B"],
				year: 2024,
				venue: "Proc. of ML & Vision",
				doi: "10.1000/a_b%20c",
				source: "crossref",
			},
			"safe2024",
		);
		expect(bib).toContain(
			"title = {100\\% Fast \\& Safe\\_Model \\#1 \\{unbalanced Title}",
		);
		expect(bib).toContain("booktitle = {Proc. of ML \\& Vision}");
		expect(bib).toContain("doi = {10.1000/a_b%20c}");
		expect(bib).toContain("url = {https://doi.org/10.1000/a_b%20c}");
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
			source: "bib",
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

	it("renders a concise Markdown audit report including hygiene findings", () => {
		const report = formatCitationAuditMarkdown({
			texPath: "thesis/demo/main.tex",
			projectPath: "thesis/demo",
			standaloneBib: false,
			citations: [
				{
					id: "c1",
					rawKey: "hallucinated2025",
					metadata: { title: "Hallucinated Paper" },
					source: "bib",
					status: "resolved",
				},
			],
			sidecar: {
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
						path: "thesis/demo/sections/intro.tex",
						line: 14,
					},
				],
			},
			structure: [
				{
					kind: "missing-key",
					severity: "error",
					key: "ghost2026",
					message: "missing key",
					path: "thesis/demo/main.tex",
					line: 9,
				},
			],
			entrySites: [
				{ key: "hallucinated2025", path: "thesis/demo/refs.bib", line: 1 },
			],
		});
		expect(report).toContain("# Citation Audit Report");
		expect(report).toContain("**[MAJOR] hallucinated2025** Hallucinated Paper");
		expect(report).toContain(
			"**[CONTRADICTED]** Models double accuracy [1]. *(thesis/demo/sections/intro.tex:14)*",
		);
		expect(report).toContain("Rationale: The cited work reports a decrease.");
		expect(report).toContain("## Bibliography Hygiene");
		expect(report).toContain("ghost2026");
	});
});
