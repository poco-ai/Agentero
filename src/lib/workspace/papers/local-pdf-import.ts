import i18n from "@/i18n";
import {
	reportTaskPhase,
	type TaskExecutorContext,
	throwIfTaskCancelled,
} from "@/lib/jobs/tasks";
import { refreshLibrary } from "@/lib/paper/library-store";
import { importLocalPdfs, type LocalPdfImportEntry } from "@/lib/paper/lookup";
import { enqueuePaperLayoutAnalysis } from "@/lib/pdf/layout/enqueue-paper-layout";
import { notifySuccess, notifyWarning } from "@/lib/platform/notify";
/** Executor body of a local-PDF (`mode: "localPdf"`) import job. */
export async function runLocalPdfImportJob(
	ctx: TaskExecutorContext,
): Promise<void> {
	const result = await importLocalPdfs({
		vaultRoot: ctx.vaultPath,
		parentDir: ctx.paperPath || "papers",
		entries: localPdfJobEntries(ctx.params),
		// The job id doubles as the Host parse-phase progress task id.
		progressTaskId: ctx.jobId,
	});
	// The user closed the picker: nothing imported, nothing to report.
	if (!result) return;
	throwIfTaskCancelled(ctx);
	await refreshLibrary();

	const merged = result.papers.filter((p) => p.status === "deduped");
	const created = result.papers.length - merged.length;
	await reportTaskPhase(
		ctx,
		created > 0
			? i18n.t("sidebar:papersLibrary.importPdfDone", { count: created })
			: merged.length === 1
				? i18n.t("sidebar:papersLibrary.importPdfMerged", {
						title: merged[0].title,
					})
				: i18n.t("sidebar:papersLibrary.importPdfMergedMany", {
						count: merged.length,
					}),
	);
	// Tree / wiki / library refresh runs via the paper:imported handler.
	for (const paper of result.papers) {
		if (paper.recognizePending) {
			// The RecognizeMetadata runner owns the follow-ups so they
			// run against the paper's final (post-rename) path.
			continue;
		}
		if (paper.paperDir) {
			enqueuePaperLayoutAnalysis({
				paperAbsPath: paper.paperDir.replace(/[\\/]+$/, ""),
				paperLabel: paper.title?.trim() || paper.path,
				autoTranslate: true,
			});
		}
	}
	if (merged.length === 1) {
		notifySuccess(
			i18n.t("sidebar:papersLibrary.importPdfMerged", {
				title: merged[0].title,
			}),
		);
	} else if (merged.length > 1) {
		notifySuccess(
			i18n.t("sidebar:papersLibrary.importPdfMergedMany", {
				count: merged.length,
			}),
		);
	}
	if (result.errors.length) {
		const doneText =
			created > 0
				? `${i18n.t("sidebar:papersLibrary.importPdfDone", { count: created })}; `
				: "";
		notifyWarning(`${doneText}${result.errors.slice(0, 2).join("; ")}`);
	}
}

function localPdfJobEntries(
	params: unknown,
): LocalPdfImportEntry[] | undefined {
	const entries =
		params && typeof params === "object"
			? (params as { entries?: unknown }).entries
			: undefined;
	return Array.isArray(entries)
		? (entries as LocalPdfImportEntry[])
		: undefined;
}
