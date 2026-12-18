import { commands, type LayoutWriteTarget } from "@/lib/core/bindings";
import { callCommand } from "@/lib/core/ipc";
import { isTauri } from "@/lib/core/tauri";

/** Bind sidecars before reading the source. A move can reuse the same path. */
export async function captureLayoutTarget(
	paper: string | null | undefined,
	jobId?: string,
): Promise<LayoutWriteTarget | undefined> {
	if (!paper || !isTauri() || paper.startsWith("remote:")) return;
	const identity = await callCommand(() => commands.layoutPaperIdentity(paper));
	return { identity, jobId: jobId ?? null };
}
