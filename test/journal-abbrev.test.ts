import { describe, expect, it } from "vitest";
import { abbreviatePublication } from "@/lib/paper/journal-abbrev";

describe("abbreviatePublication", () => {
	it.each([
		["Physics Reports", "Phys. Rep."],
		["Nature", "Nature"],
		["Science", "Science"],
		["Cell", "Cell"],
		["Physical Review B", "Phys. Rev. B"],
		["Physical Review Letters", "Phys. Rev. Lett."],
		["PRX Intelligence", "PRX Intell."],
		["PRX Quantum", "PRX Quantum"],
		["Nature Communications", "Nat. Commun."],
		["Nature Machine Intelligence", "Nat. Mach. Intell."],
		["Nature Physics", "Nat. Phys."],
		["Reviews of Modern Physics", "Rev. Mod. Phys."],
		["Journal of the American Chemical Society", "J. Am. Chem. Soc."],
		[
			"Proceedings of the National Academy of Sciences of the United States of America",
			"PNAS",
		],
		["Journal of High Energy Physics", "JHEP"],
		["Advances in Neural Information Processing Systems", "NeurIPS"],
		[
			"Proceedings of the 2024 IEEE/CVF Conference on Computer Vision and Pattern Recognition (CVPR)",
			"CVPR",
		],
		[
			"Proceedings of the 38th AAAI Conference on Artificial Intelligence",
			"AAAI",
		],
		["The Astrophysical Journal", "Astrophys. J."],
	])("abbreviates curated venue %s -> %s", (input, expected) => {
		expect(abbreviatePublication(input)).toBe(expected);
	});

	it.each([
		["Journal of Computational Physics", "J. Comput. Phys."],
		["International Journal of Quantum Information", "Int. J. Quantum Inf."],
		["IEEE Transactions on Quantum Engineering", "IEEE Trans. Quantum Eng."],
		["European Physical Journal C", "Eur. Phys. J. C"],
		[
			"Journal of Physics A: Mathematical and Theoretical",
			"J. Phys. A: Math. Theor.",
		],
		["Journal of Bio-Medical Optics", "J. Bio-Med. Opt."],
		["npj Quantum Materials", "npj Quantum Mater."],
	])("abbreviates general title via ISO 4 rules: %s -> %s", (input, expected) => {
		expect(abbreviatePublication(input)).toBe(expected);
	});

	it("extracts trailing acronym for conference proceedings", () => {
		expect(
			abbreviatePublication(
				"Proceedings of the 2025 International Symposium on Quantum Systems (ISQS)",
			),
		).toBe("ISQS");
	});

	it("treats prototype property names as ordinary publication text", () => {
		expect(abbreviatePublication("constructor")).toBe("constructor");
		expect(abbreviatePublication("constructor of things")).toBe(
			"constructor things",
		);
	});

	it("leaves already-abbreviated, single-word, and non-Latin titles untouched", () => {
		expect(abbreviatePublication("Phys. Rev. B")).toBe("Phys. Rev. B");
		expect(abbreviatePublication("Nat. Commun.")).toBe("Nat. Commun.");
		expect(abbreviatePublication("Optica")).toBe("Optica");
		expect(abbreviatePublication("物理学报")).toBe("物理学报");
		expect(abbreviatePublication("   ")).toBe("");
	});
});
