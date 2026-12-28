/**
 * Anchors Quick Chat and the sidebar send to the host context resolver.
 * The host writes the minimum evidence and decides whether this session may
 * expand it. These surfaces no longer paste paper paths or quotes into the prompt.
 */
import { isPlazaMentionPath } from "@/lib/agent/plaza-mention";
import { isVaultSelection } from "@/lib/agent/selection-source-kind";
import type { SelectionContext } from "@/lib/agent/selection-store";
import { capQuoteMath, quoteMathSegments } from "@/lib/math/quote-math";

export type ContextSurface = "quick_chat" | "sidebar";

export type ContextMode = "read_only" | "workspace";

export type ContextAnchorKind = "selection" | "paper" | "mention";

export type ContextAnchor = {
	kind: ContextAnchorKind;
	paperPath?: string;
	filePath?: string;
	page?: number;
	section?: string;
	quote?: string;
	comment?: string;
	lineFrom?: number;
	lineTo?: number;
	before?: string;
	after?: string;
	translation?: string;
	annotation?: number;
};

export type ContextRequest = {
	surface: ContextSurface;
	question: string;
	anchors: ContextAnchor[];
	mode?: ContextMode;
};

/** The Host clips a quote to this many characters (`PROMPT_QUOTE_CHARS`). */
const HOST_QUOTE_CHARS = 1200;

/**
 * A quote the Host can clip without cutting a formula in half: an unclosed `$$`
 * would swallow the rest of the prompt. The result stays over the limit, so the
 * Host still tells the agent that the quote is truncated.
 */
export function hostQuote(text: string): string {
	const chars = Array.from(text.trim());
	if (chars.length <= HOST_QUOTE_CHARS) return text;
	const clipped = chars.slice(0, HOST_QUOTE_CHARS).join("");
	const whole = capQuoteMath(chars.join(""), clipped.length);
	if (whole === clipped) return text;
	if (whole.length < clipped.length / 2) {
		// One formula is most of the quote. Its bare TeX keeps more of it, and has
		// no delimiter to leave open.
		return quoteMathSegments(text)
			.map((part) => (part.kind === "math" ? part.tex : part.value))
			.join("");
	}
	return `${whole}${" ".repeat(HOST_QUOTE_CHARS - Array.from(whole).length)}…`;
}

function selectionAnchor(
	selection: SelectionContext,
	annotation?: number,
): ContextAnchor {
	return {
		kind: "selection",
		filePath: selection.sourcePath,
		page: selection.page,
		section: selection.context?.heading,
		quote: hostQuote(selection.quoteMarkdown ?? selection.text),
		comment: selection.comment,
		lineFrom: selection.lineFrom,
		lineTo: selection.lineTo,
		before: selection.context?.before,
		after: selection.context?.after,
		translation: selection.context?.translation,
		annotation,
	};
}

/** A PDF formula sent as a crop. The appendix already carries its raw text. */
export type FormulaCropAnchor = {
	paperPath: string;
	page: number;
	annotation?: number;
};

/** Vault text Quick Chat. Web and plaza items are not vault sources. */
export function textAskContextRequest(
	thread: { anchor: { quote?: string } },
	filePath: string,
): ContextRequest {
	return {
		surface: "quick_chat",
		question: "",
		mode: "read_only",
		anchors: [
			{
				kind: "selection",
				filePath,
				quote: thread.anchor.quote && hostQuote(thread.anchor.quote),
			},
		],
	};
}

/**
 * Sidebar turn. The caller passes selection annotation numbers; this module
 * does not plan them, so the request stays outside the annotation import cycle.
 * @ mentions and the focused file are source anchors. Plaza mentions stay on
 * the prompt path.
 */
export function sidebarContextRequest(input: {
	contextPaths: string[];
	selections: SelectionContext[];
	selectionAnnotations?: ReadonlyMap<string, number>;
	formulaCrops?: readonly FormulaCropAnchor[];
	mode?: ContextMode;
}): ContextRequest | null {
	const anchors: ContextAnchor[] = input.selections
		.filter(isVaultSelection)
		.map((selection) =>
			selectionAnchor(selection, input.selectionAnnotations?.get(selection.id)),
		);
	for (const crop of input.formulaCrops ?? []) {
		if (!crop.paperPath.trim()) continue;
		anchors.push({
			kind: "selection",
			filePath: crop.paperPath,
			page: crop.page,
			annotation: crop.annotation,
		});
	}
	for (const path of input.contextPaths) {
		if (!path.trim() || isPlazaMentionPath(path)) continue;
		anchors.push({ kind: "mention", filePath: path });
	}
	if (!anchors.length) return null;
	return {
		surface: "sidebar",
		question: "",
		mode: input.mode ?? "workspace",
		anchors,
	};
}
