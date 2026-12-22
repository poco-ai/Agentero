import { describe, expect, it } from "vitest";
import { plainTexTitle } from "@/lib/core/plain-title";
import { texTokenClass } from "@/lib/tex/highlight";
import { latexFromClipboard } from "@/lib/tex/html-to-latex";
import { texRequirements } from "@/lib/tex/requirements";
import {
	bibliographyFilePath,
	bibliographyKind,
	declaredTexBibliographies,
} from "@/lib/tex/source";

describe("plain tex titles", () => {
	it("keeps unknown commands and decodes accents", () => {
		expect(plainTexTitle("\\faGraduationCap\\ 教育背景")).toBe(
			"\\faGraduationCap\\ 教育背景",
		);
		expect(plainTexTitle("R\\'esum\\'e").normalize("NFC")).toBe("Résumé");
		expect(plainTexTitle("\\textbf{\\emph{Hello}}")).toBe("Hello");
		expect(plainTexTitle(String.raw`Schr\"{o}dinger`).normalize("NFC")).toBe(
			"Schrödinger",
		);
	});
});

describe("bibliography paths", () => {
	it("keeps project-relative bib files and drops urls and parent escapes", () => {
		expect(bibliographyFilePath("refs")).toBe("refs.bib");
		expect(bibliographyFilePath("chapters/refs.bib")).toBe("chapters/refs.bib");
		expect(bibliographyFilePath("../shared.bib")).toBeNull();
		expect(bibliographyFilePath("https://example.com/a.bib")).toBeNull();
		expect(bibliographyFilePath("/tmp/a.bib")).toBeNull();
		expect(
			declaredTexBibliographies("\\bibliography{refs, ../no, notes.bib}"),
		).toEqual(["refs.bib", "notes.bib"]);
		expect(
			bibliographyKind("\\usepackage{biblatex}\n\\addbibresource{refs.bib}"),
		).toBe("biblatex");
		expect(bibliographyKind("\\bibliography{refs}")).toBe("bibtex");
	});
});

describe("tex requirements", () => {
	it("notices external tools and ignores commented packages", () => {
		expect(texRequirements("% \\usepackage{minted}\nHello")).toEqual([]);
		expect(texRequirements("\\usepackage{minted}\n\\write18{ls}")).toEqual([
			{ id: "minted", line: 1 },
			{ id: "shellEscape", line: 2 },
		]);
		expect(
			texRequirements("\\usepackage{glossaries}\n\\usepackage{pythontex}"),
		).toEqual([
			{ id: "glossaries", line: 1 },
			{ id: "pythontex", line: 2 },
		]);
	});
});

describe("html clipboard", () => {
	it("returns null without a DOM parser", () => {
		expect(latexFromClipboard("<p>Hello</p>", "Hello")).toBeNull();
	});
});

describe("tex source highlight roles", () => {
	it("splits commands that the grammar paints as one keyword", () => {
		expect(texTokenClass("SectionCtrlSeq")).toBe("cm-tex-heading");
		expect(texTokenClass("TextBoldCtrlSeq")).toBe(
			"cm-tex-format cm-tex-format-bold",
		);
		expect(texTokenClass("EmphasisCtrlSeq")).toBe(
			"cm-tex-format cm-tex-format-italic",
		);
		expect(texTokenClass("CiteCtrlSeq")).toBe("cm-tex-ref");
		expect(texTokenClass("RefStarrableCtrlSeq")).toBe("cm-tex-ref");
		expect(texTokenClass("Begin")).toBe("cm-tex-env");
		expect(texTokenClass("TikzPictureEnvName")).toBe("cm-tex-env");
		expect(texTokenClass("UsePackageCtrlSeq")).toBe("cm-tex-structure");
		expect(texTokenClass("HrefCtrlSeq")).toBe("cm-tex-link");
		expect(texTokenClass("MathChar")).toBe("cm-tex-math");
		expect(texTokenClass("IncludeGraphicsCtrlSeq")).toBe("cm-tex-cmd");
		expect(texTokenClass("Comment")).toBeNull();
	});
});
