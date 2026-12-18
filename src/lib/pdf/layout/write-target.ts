import { commands, type LayoutWriteTarget } from "@/generated/bindings";
import { callCommand } from "@/lib/platform/ipc";
import { isTauri } from "@/lib/platform/tauri";

/** Bind sidecars before reading the source. A move can reuse the same path. */
export async function captureLayoutTarget(
	paper: string | null | undefined,
	jobId?: string,
): Promise<LayoutWriteTarget | undefined> {
	if (!paper || !isTauri() || paper.startsWith("remote:")) return;
	const identity = await callCommand(() => commands.layoutPaperIdentity(paper));
	return { identity, jobId: jobId ?? null };
}
