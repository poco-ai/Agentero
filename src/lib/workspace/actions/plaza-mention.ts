import { plazaMentionSource } from "@/lib/agent/plaza-mention";
import { PLAZA_SOURCES } from "@/lib/plaza/sources";
import { openPlazaSource } from "@/lib/workspace/navigation";

/** Open the Plaza source / item behind a plaza mention path. */
export function openPlazaMentionPath(path: string | null | undefined): void {
	const sourceId = plazaMentionSource(path);
	if (!sourceId) return;
	const source = PLAZA_SOURCES.find((candidate) => candidate.id === sourceId);
	if (source) openPlazaSource(source);
}
