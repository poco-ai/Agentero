import { errorText } from "@/lib/core/error";
import { enqueueTask } from "@/lib/jobs/tasks";
import { paperResources, type ResourceRow } from "@/lib/paper/resources";
import type { PaperLibraryRow } from "@/lib/paper/types";
import { forcePaperLayoutAnalysis } from "@/lib/pdf/layout/enqueue-paper-layout";
import { notifyError } from "@/lib/platform/notify";
import { joinVaultPath } from "@/lib/vault";
import { currentVaultSession, getVaultPath } from "@/lib/vault/store";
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

export function translationCommand(
	papers: readonly PaperLibraryRow[],
	rows: ReadonlyMap<string, ResourceRow>,
) {
	let result: ReturnType<typeof translationAction>;
	for (const paper of papers) {
		if (!paper.path || paper.type === "html") continue;
		const row = rows.get(paper.path);
		if (!row) continue;
		const action = translationAction(row);
		if (!action) continue;
		// Prefer filling missing translations over replacing completed ones.
		if (!result || result === "retranslate") result = action;
		else if (action !== "retranslate" && action !== result) return "translate";
		if (result === "translate") return result;
	}
	return result;
}

// A mixed selection fills gaps without rewriting the notes that already exist.
export function readingCommand(
	papers: readonly PaperLibraryRow[],
	rows: ReadonlyMap<string, ResourceRow>,
) {
	let allHaveNotes = true;
	let canReread = false;
	for (const paper of papers) {
		if (!paper.path || paper.type === "html") continue;
		const row = rows.get(paper.path);
		if (!row?.notes) allHaveNotes = false;
		if (!row || row.reading) continue;
		if (!row.notes) return "notes";
		canReread = true;
	}
	return allHaveNotes && canReread ? "reread" : undefined;
}

export async function completePaperResources(
	kind: CompletionKind,
	papers: readonly PaperLibraryRow[],
) {
	const session = currentVaultSession();
	if (!session.vaultPath) return;
	for (const paper of papers) {
		if (!session.isActive()) return;
		if (!paper.path || paper.type === "html") continue;
		const row = paperResources.getState().rows.get(paper.path);
		if (!row) continue;
		const action = completionAction(kind, row);
		if (!action) continue;
		try {
			await runPaperResourceAction(action, row);
		} catch (error) {
			notifyError(errorText(error));
		}
	}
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
