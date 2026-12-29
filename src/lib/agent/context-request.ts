/**
 * Anchors Quick Chat and the sidebar send to the host context resolver.
 * Attachments describe the material relevant to this question.
 */
import { isPlazaMentionPath } from "@/lib/agent/plaza-mention";
import { isVaultSelection } from "@/lib/agent/selection-source-kind";
import type { SelectionContext } from "@/lib/agent/selection-store";
import { capQuoteMath, quoteMathSegments } from "@/lib/math/quote-math";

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
	source?: number;
	passive?: boolean;
};

export type ContextRequest = {
	surface: ContextSurface;
	question: string;
	anchors: ContextAnchor[];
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

function resolveSelectionFilePath(selection: SelectionContext): string {
	if (
		selection.origin === "pdf" &&
		selection.sourcePdfKey?.startsWith("attachments/") &&
		selection.sourcePath &&
		!/\.pdf$/i.test(selection.sourcePath)
	) {
		return `${selection.sourcePath.replace(/\/+$/, "")}/${selection.sourcePdfKey}`;
	}
	return selection.sourcePath;
}

function selectionAnchor(
	selection: SelectionContext,
	annotation?: number,
): ContextAnchor {
	return {
		kind: "selection",
		filePath: resolveSelectionFilePath(selection),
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
	/** Inline `@` mention path → `[Source N]` ordinal. */
	sourceNumbers?: ReadonlyMap<string, number>;
	/** Passively auto-attached open file (not explicitly `@`-mentioned). */
	passiveFilePath?: string | null;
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
	const seenMentionPaths = new Set<string>();
	const numberedVaultMentions = [...(input.sourceNumbers?.entries() ?? [])]
		.filter(([path]) => path.trim() && !isPlazaMentionPath(path))
		.sort((a, b) => a[1] - b[1]);
	for (const [path, source] of numberedVaultMentions) {
		const trimmed = path.trim();
		if (!trimmed || seenMentionPaths.has(trimmed)) continue;
		seenMentionPaths.add(trimmed);
		anchors.push({ kind: "mention", filePath: trimmed, source });
	}
	const passivePath = input.passiveFilePath?.trim() || null;
	for (const path of input.contextPaths) {
		const trimmed = path.trim();
		if (
			!trimmed ||
			isPlazaMentionPath(trimmed) ||
			seenMentionPaths.has(trimmed)
		)
			continue;
		seenMentionPaths.add(trimmed);
		anchors.push({
			kind: "mention",
			filePath: trimmed,
			...(passivePath && trimmed === passivePath ? { passive: true } : {}),
		});
	}
	if (!anchors.length) return null;
	return {
		surface: "sidebar",
		question: "",
		anchors,
	};
}
