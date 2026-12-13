import { describe, expect, it } from "vitest";
import { getKatexHtml } from "@/lib/math/katex-cache";

const options = {
	throwOnError: true,
	errorColor: "#cc0000",
} as const;

describe("KaTeX mhchem", () => {
	it.each([
		String.raw`\ce{H2O}`,
		String.raw`\ce{CH3COOH <=> CH3COO- + H+}`,
		String.raw`\ce{2H2 + O2 -> 2H2O}`,
		String.raw`\ce{CH2=CH-CH2+ <-> +CH2-CH=CH2}`,
	])("renders %s without a KaTeX error", (tex) => {
		const html = getKatexHtml(tex, options);

		expect(html).toContain("katex");
		expect(html).not.toContain("katex-error");
	});

	it("renders chemical formulas through the shared KaTeX cache", () => {
		const tex = String.raw`\ce{H2O}`;

		expect(getKatexHtml(tex, options)).toBe(getKatexHtml(tex, options));
	});

	it("supports physical units through mhchem", () => {
		const html = getKatexHtml(String.raw`\pu{1.5 mL}`, options);

		expect(html).toContain("katex");
		expect(html).not.toContain("katex-error");
	});
});
