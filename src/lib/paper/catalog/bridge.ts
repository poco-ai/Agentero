import type { PaperRecord_Serialize } from "@/generated/bindings";
import { bridgeRpc } from "@/lib/bridge/client";
import { matchesCatalogPaper } from "@/lib/paper/paths";
import type { PaperMetadata, PaperTagInput } from "@/lib/paper/types";
import { rawPaperFromWire } from "@/lib/paper/wire";

// Preserve the host's exact tag order, colors and uncolored strings. The
// optimistic write below compares them with cached snapshots and expectedTags.
function bridgePaper(record: PaperRecord_Serialize, expectedPath?: string) {
	if (
		typeof record?.id !== "string" ||
		!record.id.trim() ||
		typeof record.path !== "string" ||
		!record.path.trim()
	)
		throw new Error("Invalid catalog");
	if (
		expectedPath !== undefined &&
		!matchesCatalogPaper(record, { path: expectedPath })
	)
		throw new Error("paper_conflict");
	return rawPaperFromWire(record);
}

export async function listBridgePapers(): Promise<PaperMetadata[]> {
	const rows = await bridgeRpc<PaperRecord_Serialize[]>("paper_list");
	if (!Array.isArray(rows)) throw new Error("Invalid catalog");
	return rows.map((row) => bridgePaper(row));
}

export async function getBridgePaper(path: string): Promise<PaperMetadata> {
	return bridgePaper(
		await bridgeRpc<PaperRecord_Serialize>("paper_get", { path }),
		path,
	);
}

export type PaperChange = { isRead: boolean } | { tags: PaperTagInput[] };

export async function editPaper(
	paper: PaperMetadata,
	change: PaperChange,
	signal: AbortSignal,
) {
	const path = paper.path;
	const current = await getBridgePaper(path);
	signal.throwIfAborted();
	const tags = "tags" in change;
	// Also check before sending for hosts without conditional updates.
	if (
		current.id !== paper.id ||
		(tags
			? JSON.stringify(current.tags) !== JSON.stringify(paper.tags)
			: current.is_read !== paper.is_read)
	)
		throw new Error("paper_conflict");
	const updated = await bridgeRpc<PaperRecord_Serialize>(
		tags ? "paper_set_tags" : "paper_set_is_read",
		{
			path,
			expectedId: paper.id,
			...change,
			...(tags
				? { expectedTags: current.tags }
				: { expectedIsRead: current.is_read }),
		},
	);
	if (updated?.id !== paper.id) throw new Error("paper_conflict");
	return bridgePaper(updated, path);
}
