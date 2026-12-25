import { isPaperAssetPath, isUnderPapers } from "@/lib/paper/paths";

/** Whether an external vault change can affect the cached paper catalog. */
export function payloadAffectsLibrary(
	kind: string,
	paths: readonly string[],
): boolean {
	return paths.some((path) => {
		if (!isUnderPapers(path) || isPaperAssetPath(path)) return false;
		if (kind !== "modify") return true;
		return path.replace(/\\/g, "/").toLowerCase().endsWith("/metadata.json");
	});
}
