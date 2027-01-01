import { enqueueTask } from "@/lib/jobs/tasks";
import type { ResourceRow } from "@/lib/paper/resources";
import { forcePaperLayoutAnalysis } from "@/lib/pdf/layout/enqueue-paper-layout";
import { joinVaultPath } from "@/lib/vault";
import { getVaultPath } from "@/lib/vault/store";
import { openPaper } from "@/lib/workspace/navigation";
import {
	downloadPaperAssetsAction,
	readPaper,
} from "@/lib/workspace/papers/assets";

export type PaperResourceAction =
	| "read"
	| "reread"
	| "download"
	| "translate"
	| "retranslate"
	| "continue"
	| "retryTranslation"
	| "view"
	| "analyze"
	| "retry";

export type CompletionKind = "translation" | "retranslate" | "notes" | "reread";

export function translationAction(row: ResourceRow) {
	if (row.layout.status === "no_pdf") return undefined;
	switch (row.translation) {
		case "ready":
		case "available":
			return "retranslate";
		case "partial":
			return "continue";
		case "missing":
			return "translate";
		case "failed":
			return "retryTranslation";
		default:
			return undefined;
	}
}

export function completionAction(kind: CompletionKind, row: ResourceRow) {
	if (kind === "notes") return row.reading || row.notes ? undefined : "read";
	if (kind === "reread")
		return row.reading || !row.notes ? undefined : "reread";
	const action = translationAction(row);
	// A batch may finish or change while it is being enqueued. Never upgrade a
	// gap-fill to a full retranslation without an explicit retranslate command.
	if ((kind === "retranslate") !== (action === "retranslate")) return undefined;
	return action;
}

export async function runPaperResourceAction(
	action: PaperResourceAction,
	row: ResourceRow,
) {
	const vaultPath = getVaultPath();
	if (!vaultPath) return;
	const path = row.path;
	const abs = joinVaultPath(vaultPath, path);
	switch (action) {
		case "read":
		case "reread":
			return readPaper({ path: abs });
		case "download":
			return downloadPaperAssetsAction({ path: abs });
		case "view":
			return openPaper(abs);
		case "retranslate":
		case "translate":
		case "continue":
		case "retryTranslation":
			await enqueueTask({
				kind: "layoutTranslate",
				vaultPath,
				path,
				lane: "focus",
				force: action === "retranslate",
				forceLayout:
					row.layout.status === "incomplete" || row.layout.status === "failed",
				purpose: action === "continue" ? "complete" : undefined,
			});
			return;
		case "analyze":
		case "retry":
			return forcePaperLayoutAnalysis({
				paperAbsPath: abs,
				paperRelPath: path,
			});
	}
}
