import katex from "katex";

const entities: Record<string, string> = {
	"&#123;": "{",
	"&#125;": "}",
	"&lt;": "<",
	"&gt;": ">",
	"&amp;": "&",
};

function renders(tex: string, displayMode: boolean): boolean {
	try {
		katex.renderToString(tex, {
			displayMode,
			throwOnError: true,
			trust: false,
			strict: "ignore",
		});
		return true;
	} catch {
		return false;
	}
}

/** Repair a historically escaped equation only when one decoding pass turns
 * a KaTeX failure into a valid formula. Prose and literal examples never enter here. */
export function repairNoteEquation(tex: string, displayMode: boolean): string {
	if (!tex.includes("&")) return tex;
	const candidate = tex.replace(
		/(?<!\\)&(?:#123|#125|lt|gt|amp);/g,
		(entity) => entities[entity],
	);
	if (
		candidate === tex ||
		renders(tex, displayMode) ||
		!renders(candidate, displayMode)
	)
		return tex;
	return candidate;
}
