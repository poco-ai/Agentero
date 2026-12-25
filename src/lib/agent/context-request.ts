/**
 * Anchors Quick Chat and the sidebar send to the host context resolver.
 * The host writes the minimum evidence and decides whether this session may
 * expand it. These surfaces no longer paste paper paths or quotes into the prompt.
 */
import { isPlazaMentionPath } from "@/lib/agent/plaza-mention";
import { isVaultSelection } from "@/lib/agent/selection-source-kind";
import type { SelectionContext } from "@/lib/agent/selection-store";

export type ContextSurface = "quick_chat" | "sidebar";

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
	mode?: "read_only";
};

function selectionAnchor(
	selection: SelectionContext,
	annotation?: number,
): ContextAnchor {
	return {
		kind: "selection",
		filePath: selection.sourcePath,
		page: selection.page,
		section: selection.context?.heading,
		quote: selection.quoteMarkdown ?? selection.text,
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
				quote: thread.anchor.quote,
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
		mode: "read_only",
		anchors,
	};
}
