import { commands } from "@/generated/bindings";
import type { PaperLibraryRow, PaperMetadata } from "@/lib/paper/types";
import { paperFromWire } from "@/lib/paper/wire";
import { callCommand } from "@/lib/platform/ipc";
import { perfOp } from "@/lib/platform/perf";
import { isTauri } from "@/lib/platform/tauri";

export async function listPapers(
	vaultPath: string,
): Promise<PaperLibraryRow[]> {
	if (!isTauri()) return [];
	return perfOp("paper_list", async () => {
		const remote = await import("@/lib/vault/remote/remote-vault");
		if (remote.isRemoteVaultHandle(vaultPath)) {
			const sessionId = remote.remoteSessionIdFromHandle(vaultPath);
			if (!sessionId) return [];
			// The mirror lists every path. No PDF probe means unknown, not missing.
			const rows = await remote.remotePaperList(sessionId);
			return rows.map((row) => ({ ...paperFromWire(row), has_pdf: undefined }));
		}
		const rows = await callCommand(() => commands.paperList({ vaultPath }), {
			fallback: "paper_list failed",
		});
		return rows.map((row) => ({ ...paperFromWire(row), has_pdf: row.has_pdf }));
	});
}

export async function getPaperByPath(
	vaultPath: string,
	path: string,
): Promise<PaperMetadata | null> {
	if (!isTauri()) return null;
	const remote = await import("@/lib/vault/remote/remote-vault");
	if (remote.isRemoteVaultHandle(vaultPath)) {
		const sessionId = remote.remoteSessionIdFromHandle(vaultPath);
		if (!sessionId) return null;
		return paperFromWire(await remote.remotePaperGet(sessionId, { path }));
	}
	return paperFromWire(
		await callCommand(() => commands.paperGet({ vaultPath, path })),
	);
}
