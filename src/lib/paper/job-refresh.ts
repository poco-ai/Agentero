/**
 * Refresh the library (debounced, quiet) when JobCenter jobs that mutate the
 * catalog or assets settle. The file watcher already refreshes the tree for
 * on-disk changes; catalog edits (e.g. `body_source` after a download or
 * `PAPER.md` parse) are watcher-ignored, so the library reloads its rows.
 * Import and recognition join the same wave instead of rescanning `papers/`.
 *
 * Stays on raw `job:changed` rather than the `job:completed` / `job:failed`
 * lifecycle events because `cancelled` and `skipped` also count as settled
 * here, and those have no lifecycle event.
 */

import type { JobSnapshot } from "@/generated/bindings";
import i18n from "@/i18n";
import { basenameOf, joinPath, matchesVault } from "@/lib/core/path";
import { subscribeLiveJobs } from "@/lib/jobs/job-store";
import { isTerminalJobState, type JobKind } from "@/lib/jobs/tasks";
import { noteCommittedLibraryList } from "@/lib/lifecycle/refresh-port";
import { libraryStore, setEditMetaDraft } from "@/lib/paper/library-store";
import { loadPaperMetadata } from "@/lib/paper/load-meta";
import {
	notifyOpenReviewDownloadIssue,
	openReviewPdfIssue,
} from "@/lib/paper/openreview-download";
import {
	type NotifyOptions,
	notifyError,
	notifyWarning,
} from "@/lib/platform/notify";
import { getVaultPath } from "@/lib/vault/store";

const REFRESH_ON_KINDS: ReadonlySet<JobKind> = new Set([
	"downloadAssets",
	"parseBody",
	// Recognition upserts metadata (and may rename/merge folders) — the
	// library rows need the refetch when the job settles.
	"recognizeMetadata",
]);

function notifyRecognitionOutcome(job: JobSnapshot): void {
	if (job.state !== "succeeded" && job.state !== "failed") return;
	const vault = getVaultPath();
	const path = job.paperPath;
	if (!vault || !path) return;
	const params =
		job.params && typeof job.params === "object" && !Array.isArray(job.params)
			? job.params
			: null;
	const name = basenameOf(path);
	const options: NotifyOptions = {
		id: `recognize-metadata:${job.id}`,
		action: {
			label: i18n.t("sidebar:papersLibrary.rowEditMeta"),
			onClick: () => {
				if (getVaultPath() !== vault || libraryStore.getState().editMetaDraft)
					return;
				void loadPaperMetadata(joinPath(vault, path), vault).then((paper) => {
					if (getVaultPath() !== vault || libraryStore.getState().editMetaDraft)
						return;
					if (paper) setEditMetaDraft(paper);
					else
						notifyError(
							i18n.t("sidebar:papersLibrary.recognizePaperUnavailable"),
						);
				});
			},
		},
	};

	if (job.state === "failed") {
		notifyError(
			i18n.t("sidebar:papersLibrary.recognizeFailed", { name }),
			options,
		);
	} else if (params?.warning === "arxiv_rate_limited") {
		// This job may have renamed the paper; the original path is no longer
		// a reliable target for an edit action.
		const id =
			(typeof params.arxivId === "string" && params.arxivId.trim()) || name;
		notifyWarning(
			i18n.t("sidebar:papersLibrary.recognizeArxivRateLimited", { id }),
			{ id: options.id },
		);
	} else if (params?.warning === "no_match") {
		notifyWarning(
			i18n.t("sidebar:papersLibrary.recognizeNoMatch", { name }),
			options,
		);
	}
}

/** Caller owns the returned disposer. */
export function startJobCompletionRefresh({ popout = false } = {}): () => void {
	return subscribeLiveJobs((job) => {
		const vault = getVaultPath();
		if (!vault || !matchesVault(vault, job.vaultId, job.vaultPath)) return;
		if (!REFRESH_ON_KINDS.has(job.kind) && !(popout && job.kind === "import"))
			return;
		if (!isTerminalJobState(job.state)) return;
		noteCommittedLibraryList();
		if (popout) return;
		if (job.kind === "recognizeMetadata") notifyRecognitionOutcome(job);
		const issue =
			job.kind === "downloadAssets" && job.state === "failed"
				? openReviewPdfIssue(job.phase)
				: undefined;
		if (issue && job.paperPath) {
			notifyOpenReviewDownloadIssue(vault, job.paperPath, issue);
		}
	});
}
