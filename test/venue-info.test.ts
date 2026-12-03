import { describe, expect, it } from "vitest";
import { formatEasyScholarMetric, venueInfo } from "@/lib/paper/venue-info";

describe("venueInfo", () => {
	it("prefers a real publication and exposes metrics below it", () => {
		const info = venueInfo({
			publication:
				"IEEE/CVF Conference on Computer Vision and Pattern Recognition",
			tags: [
				"#easyscholar:if=25.6",
				"#easyscholar:rank=CCF=A",
				"#easyscholar:journal=CVPR",
				"nlp",
			],
		});
		expect(info.status).toBe("published");
		expect(info.name).toContain("Computer Vision");
		expect(info.metrics).toEqual(["CCF-A", "IF 25.6"]);
	});

	it("shows a template submission target when no real venue exists", () => {
		const info = venueInfo({
			publication: "arXiv (Cornell University)",
			tags: ["#submitted:AAAI 2027", "#easyscholar:if=9.9"],
		});
		expect(info.status).toBe("submitted");
		expect(info.name).toBe("AAAI 2027");
		expect(info.inferred).toBe(true);
		// Metrics are only valid for a published venue.
		expect(info.metrics).toEqual([]);
	});

	it("labels a repository-only paper as a preprint", () => {
		const info = venueInfo({ publication: "bioRxiv", tags: [] });
		expect(info.status).toBe("preprint");
		expect(info.name).toBe("bioRxiv");
	});

	it("returns an empty venue when nothing is known", () => {
		expect(venueInfo({ publication: "", tags: ["nlp"] }).status).toBe("none");
	});

	it("uses the stored short name only for a published venue and keeps the full tooltip", () => {
		const paper = {
			publication: "Physical Review B",
			journal_abbreviation: "Phys. Rev. B",
			tags: ["#easyscholar:if=3.2"],
		};
		expect(venueInfo(paper)).toMatchObject({
			name: "Physical Review B",
			metrics: ["IF 3.2"],
		});
		expect(venueInfo(paper, ["if"], "short")).toMatchObject({
			name: "Phys. Rev. B",
			fullName: "Physical Review B",
			metrics: ["IF 3.2"],
		});
		expect(
			venueInfo({ publication: paper.publication }, undefined, "short").name,
		).toBe("Physical Review B");
		expect(
			venueInfo({ ...paper, publication: "arXiv" }, undefined, "short").name,
		).toBe("arXiv");
		expect(
			venueInfo(
				{ ...paper, publication: "arXiv", tags: ["#submitted:NeurIPS"] },
				undefined,
				"short",
			).name,
		).toBe("NeurIPS");
	});

	it("orders and filters metrics according to the configured rank list", () => {
		const paper = {
			publication: "Nature",
			tags: [
				"#easyscholar:if=56.1",
				"#easyscholar:if5=56.7",
				"#easyscholar:rank=SCI=Q1",
				"#easyscholar:rank=CCF=A",
			],
		};
		expect(venueInfo(paper, ["sci", "if", "if5"]).metrics).toEqual([
			"SCI Q1",
			"IF 56.1",
			"IF5 56.7",
		]);
		expect(venueInfo(paper, ["if5", "ccf", "if"]).metrics).toEqual([
			"IF5 56.7",
			"CCF-A",
			"IF 56.1",
		]);
		expect(venueInfo(paper, []).metrics).toEqual([]);
		expect(
			venueInfo(
				{ ...paper, journal_abbreviation: "Nat." },
				["if5", "ccf", "if"],
				"short",
			),
		).toMatchObject({
			name: "Nat.",
			fullName: "Nature",
			metrics: ["IF5 56.7", "CCF-A", "IF 56.1"],
		});
	});
});

describe("formatEasyScholarMetric", () => {
	it.each([
		["#easyscholar:if=25.6", "IF 25.6"],
		["#easyscholar:if5=30", "IF5 30"],
		["#easyscholar:jci=1.2", "JCI 1.2"],
		["#easyscholar:rank=CCF=A", "CCF-A"],
		["#easyscholar:rank=SCI=Q1", "SCI Q1"],
		["#easyscholar:rank=FMS=A(T1)", "FMS A(T1)"],
		["#easyscholar:rank=UTD24", "UTD24"],
		["#easyscholar:journal=CVPR", null],
	])("formats %s", (name, expected) => {
		expect(formatEasyScholarMetric(name)).toBe(expected);
	});
});
