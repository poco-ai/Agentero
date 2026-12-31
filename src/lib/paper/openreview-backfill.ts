import { commands } from "@/generated/bindings";
import i18n from "@/i18n";
import { matchesVault, normalizeRelPaperPath } from "@/lib/core/path";
import { BackgroundTaskCancelledError } from "@/lib/jobs/background-tasks";
import {
	enqueueTask,
	type TaskExecutorContext,
	throwIfTaskCancelled,
} from "@/lib/jobs/tasks";
import { libraryStore } from "@/lib/paper/library-store";
import {
	paperForum,
	rankCandidates,
	summarizeForum,
} from "@/lib/paper/openreview-discovery";
import { publishPaperReviews, reviewKey } from "@/lib/paper/openreview-index";
import { reviewFailure, searchOpenReview } from "@/lib/paper/openreview-lookup";
import { reviewOnImportSince } from "@/lib/paper/openreview-preferences";
import type { PaperMetadata } from "@/lib/paper/types";
import { type ApiError, callCommand } from "@/lib/platform/ipc";
import { logger } from "@/lib/platform/logger";
import { notifyError, notifyInfo } from "@/lib/platform/notify";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { currentVaultSession } from "@/lib/vault/store";

export function canCheckOpenReview(paper: PaperMetadata) {
	if (!paper.path) return false;
	if (paperForum(paper)) return true;
	return (
		!paper.openreview_url?.trim() &&
		paper.meta_source !== "local-unresolved" &&
		!!paper.title?.trim() &&
		paper.title.length <= 512 &&
		!["book", "bookSection"].includes(paper.zotero_item_type ?? "")
	);
}

export async function checkPaperReviews(
	vaultPath: string,
	targets: readonly PaperMetadata[],
	automatic = false,
) {
	const session = currentVaultSession();
	if (
		!matchesVault(session.vaultPath, vaultPath) ||
		isRemoteVaultHandle(vaultPath)
	)
		return false;
	const papers = targets.filter(canCheckOpenReview);
	if (!papers.length) return false;
	try {
		await enqueueTask({
			kind: "metadataRefresh",
			vaultPath,
			params: {
				mode: "openreview",
				automatic,
				...(automatic ? { optedInAt: reviewOnImportSince(vaultPath) } : {}),
				papers: papers.map((p) => ({ path: p.path, key: reviewKey(p) })),
			},
		});
		return true;
	} catch (error) {
		if (automatic && (error as ApiError)?.code === "job_owner") return true;
		if (session.isActive())
			notifyError(i18n.t("sidebar:openReviewDiscovery.batchUnavailable"));
		return false;
	}
}

function currentPaper(path: string, key: string) {
	const paper = libraryStore
		.getState()
		.paperMetaByRelPath.get(normalizeRelPaperPath(path));
	return paper && reviewKey(paper) === key && canCheckOpenReview(paper)
		? paper
		: undefined;
}

// One sequential, cancellable batch. Lookups can only suggest a forum.
// The explicit picker is the sole writer of new associations.
export async function runOpenReviewJob(ctx: TaskExecutorContext) {
	const session = currentVaultSession();
	const { vaultPath } = ctx;
	const params = ctx.params as {
		papers?: unknown;
		automatic?: boolean;
		optedInAt?: number;
	} | null;
	if (!Array.isArray(params?.papers)) return;
	const papers = params.papers.flatMap((item) => {
		if (!item || typeof item !== "object") return [];
		const { path, key } = item as { path?: unknown; key?: unknown };
		return typeof path === "string" && path.trim() && typeof key === "string"
			? [{ path, key }]
			: [];
	});
	if (!papers.length) return;
	const guard = () => {
		throwIfTaskCancelled(ctx);
		if (
			!session.isActive() ||
			(params?.automatic &&
				(!params.optedInAt ||
					params.optedInAt !== reviewOnImportSince(vaultPath))) ||
			!matchesVault(session.vaultPath, vaultPath) ||
			isRemoteVaultHandle(vaultPath)
		)
			throw new BackgroundTaskCancelledError();
	};
	const stats = {
		current: 0,
		total: papers.length,
		linked: 0,
		matches: 0,
		failed: 0,
	};
	const report = () =>
		ctx
			.report({
				progress: Math.round((100 * stats.current) / stats.total),
				phase: i18n.t("sidebar:openReviewDiscovery.batchProgress", stats),
			})
			.catch(() =>
				logger.warn("OpenReview progress unavailable", { jobId: ctx.jobId }),
			);
	guard();
	await report();
	for (const { path, key } of papers) {
		guard();
		const paper = currentPaper(path, key);
		if (paper) {
			const url = paperForum(paper);
			try {
				if (url) {
					const { forum, cachePath } = await callCommand(() =>
						commands.paperOpenreviewReviews(url, "open", { vaultPath, path }),
					);
					guard();
					if (currentPaper(path, key)) {
						publishPaperReviews(vaultPath, paper, {
							summary: summarizeForum(forum),
							persisted: !!cachePath,
						});
						stats.linked++;
					}
				} else {
					const page = await searchOpenReview({
						term: paper.title,
						byAuthor: false,
						group: "",
					});
					guard();
					if (currentPaper(path, key)) {
						const candidates = rankCandidates(paper, page.candidates, true);
						publishPaperReviews(vaultPath, paper, { candidates });
						if (candidates.length) stats.matches++;
					}
				}
			} catch (error) {
				guard();
				const reason = reviewFailure(error);
				if (url && currentPaper(path, key))
					publishPaperReviews(vaultPath, paper, { problem: reason });
				if (reason === "rateLimited")
					throw new Error(
						i18n.t("sidebar:openReviewDiscovery.batchRateLimited"),
					);
				if (reason === "verification" || reason === "accessRequired")
					throw new Error(i18n.t("sidebar:openReviewDiscovery.batchAccess"));
				stats.failed++;
			}
		}
		stats.current++;
		await report();
	}
	guard();
	if (stats.matches)
		notifyInfo(
			i18n.t("sidebar:openReviewDiscovery.batchFound", {
				count: stats.matches,
			}),
		);
	if (stats.failed)
		throw new Error(
			i18n.t("sidebar:openReviewDiscovery.batchFailed", {
				count: stats.failed,
			}),
		);
}
