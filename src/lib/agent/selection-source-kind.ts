const TEX_SOURCE_RE = /\.(?:tex|ltx|sty|cls|bib)(?=$|[\s)])/i;

/** Shared budget for the public discussion used by both Agent entry points. */
export const OPENREVIEW_CONTEXT_CHARS = 48_000;

/**
 * Quotes of source code or log output, where `$…$` is what the reader selected.
 * `source` covers reloaded messages, which keep the path but not the surface.
 */
export function quotesSourceText(
	surface: string | undefined,
	source: string | undefined,
): boolean {
	return (
		surface === "text" ||
		surface === "build-log" ||
		TEX_SOURCE_RE.test(source ?? "")
	);
}

/** Only file-backed quotes belong in the Host's Vault context resolver. */
export function isVaultSelection(selection: {
	origin: string;
	sourcePath: string;
	sourceUrl?: string;
}): boolean {
	return (
		selection.origin !== "chat" &&
		!selection.sourceUrl &&
		!/^(?:https?:|agentero:|feed:)/i.test(selection.sourcePath)
	);
}
