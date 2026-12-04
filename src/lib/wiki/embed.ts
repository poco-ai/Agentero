import {
	type ResolvedLink,
	resolveWikiTarget,
	splitAnnotationSugar,
	type WikiEmbedResponse,
	wikiFragmentSuffix,
} from "@/lib/wiki";

export const MAX_WIKI_EMBED_DEPTH = 4;

export type WikiEmbedResponseKind =
	| "ready"
	| "missing"
	| "ambiguous"
	| "invalidFragment"
	| "unsupported";

export function wikiEmbedKey(link: ResolvedLink): string {
	return `${link.targetPath ?? link.occurrence.targetRaw}${wikiFragmentSuffix(link.occurrence.fragment)}`;
}

export function wikiEmbedResponseKind(
	response: WikiEmbedResponse,
): WikiEmbedResponseKind {
	if (response.link.status !== "resolved") return response.link.status;
	if (
		response.contentKind === "markdown" &&
		typeof response.content === "string"
	) {
		return "ready";
	}
	return response.contentKind === "image" ||
		response.contentKind === "pdf" ||
		response.contentKind === "annotation"
		? "ready"
		: "unsupported";
}

export function wikiEmbedBoundary(
	ancestry: readonly string[],
	key: string,
	maxDepth = MAX_WIKI_EMBED_DEPTH,
): "ready" | "cycle" | "depth" {
	if (ancestry.includes(key)) return "cycle";
	if (ancestry.length >= maxDepth) return "depth";
	return "ready";
}

/**
 * When Host resolve returns `missing` for a `path@annotId` token (cold-start
 * race, escaped id, or path-like relative mishap), recover via client sugar
 * parse + vault file list so annotation embeds still open.
 */
export function recoverAnnotationEmbed(
	target: string,
	files: string[],
	sourcePath: string,
): WikiEmbedResponse | null {
	const sugar = splitAnnotationSugar(target);
	if (!sugar) return null;
	const targetPath =
		resolveWikiTarget(sugar.target, files) ||
		// same-note form: resolve to the source file when listed
		(sugar.target === ""
			? files.find(
					(f) =>
						f.replace(/\\/g, "/").toLowerCase() ===
						sourcePath.replace(/\\/g, "/").toLowerCase(),
				) || null
			: null);
	if (!targetPath && sugar.target !== "") return null;
	const path =
		targetPath ||
		sourcePath
			.replace(/\\/g, "/")
			.replace(/^.*\/(?=papers\/|notes\/)/i, "") // best-effort vault-rel
			.replace(/^\//, "");
	if (!path) return null;
	return {
		link: {
			occurrence: {
				source: sourcePath,
				targetRaw: sugar.target,
				syntax: "wikilink",
				embed: true,
				fragment: { kind: "annotation", id: sugar.id },
				sourceRange: { start: 0, end: 0 },
				line: 1,
			},
			status: "resolved",
			targetPath: path,
		},
		contentKind: "annotation",
	};
}
