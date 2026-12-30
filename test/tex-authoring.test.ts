import { describe, expect, it } from "vitest";
import { parseTexTitle, plainTexTitle } from "@/lib/core/plain-title";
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
		expect(
			plainTexTitle(String.raw`Solving $\mathbf{x} = \mathrm{argmin}_x f(x)$`),
		).toBe(String.raw`Solving $\mathbf{x} = \mathrm{argmin}_x f(x)$`);
		expect(
			plainTexTitle(
				String.raw`\texorpdfstring{Complexity $\mathcal{O}(n \log n)$}{Complexity O(n log n)}`,
			),
		).toBe("Complexity O(n log n)");
		expect(plainTexTitle(String.raw`Using \texttt{foo\_bar}`)).toBe(
			"Using foo_bar",
		);
	});

	it("parses math, inline code, verbatim, and texorpdfstring into segments", () => {
		expect(
			parseTexTitle(
				String.raw`Comparing \texttt{foo\_bar} and $\mathbf{x} = \mathrm{GELU}(z)$`,
			),
		).toEqual([
			{ kind: "text", value: "Comparing " },
			{ kind: "code", value: "foo_bar" },
			{ kind: "text", value: " and " },
			{ kind: "math", value: String.raw`\mathbf{x} = \mathrm{GELU}(z)` },
		]);
		expect(
			parseTexTitle(
				String.raw`\texorpdfstring{The \(\mathcal{O}(n \log n)\) Bound}{O(n log n)}`,
			),
		).toEqual([
			{ kind: "text", value: "The " },
			{ kind: "math", value: String.raw`\mathcal{O}(n \log n)` },
			{ kind: "text", value: " Bound" },
		]);
		expect(
			parseTexTitle(
				String.raw`API \verb|$HOME| and \lstinline{a_b} and \mintinline{py}{f(x)}`,
			),
		).toEqual([
			{ kind: "text", value: "API " },
			{ kind: "code", value: "$HOME" },
			{ kind: "text", value: " and " },
			{ kind: "code", value: "a_b" },
			{ kind: "text", value: " and " },
			{ kind: "code", value: "f(x)" },
		]);
		expect(parseTexTitle(String.raw`Cost \$100 for $k$-means`)).toEqual([
			{ kind: "text", value: "Cost $100 for " },
			{ kind: "math", value: "k" },
			{ kind: "text", value: "-means" },
		]);
		expect(
			parseTexTitle(String.raw`\texttt{$PATH} and \code{run\_all}`),
		).toEqual([
			{ kind: "code", value: "$PATH" },
			{ kind: "text", value: " and " },
			{ kind: "code", value: "run_all" },
		]);
		expect(
			parseTexTitle(String.raw`\textbf{Why $\mathbf{x}_1$ Fails}`),
		).toEqual([
			{ kind: "text", value: "Why " },
			{ kind: "math", value: String.raw`\mathbf{x}_1` },
			{ kind: "text", value: " Fails" },
		]);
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
