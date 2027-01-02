import { commands, type OpenReviewPdfIssue } from "@/generated/bindings";
import i18n from "@/i18n";
import { errorText } from "@/lib/core/error";
import { basenameOf } from "@/lib/core/path";
import { enqueueTaskSettled, JobFailedError } from "@/lib/jobs/tasks";
import { loadPaperMetadata } from "@/lib/paper/load-meta";
import { requestOpenSettingsWindow } from "@/lib/platform/host-actions";
import { callCommand } from "@/lib/platform/ipc";
import { notifyError, notifyReminder } from "@/lib/platform/notify";
import { openExternalUrl } from "@/lib/platform/open-external";
import { joinVaultPath } from "@/lib/vault/path";
import { getVaultPath } from "@/lib/vault/store";

const verifying = new Set<string>();

const issues = [
	"verificationRequired",
	"rateLimited",
	"network",
	"unavailable",
	"downloadFailed",
] as const satisfies readonly OpenReviewPdfIssue[];

export function openReviewPdfIssue(
	phase?: string | null,
): OpenReviewPdfIssue | undefined {
	return issues.find((issue) => issue === phase);
}

export function isOpenReviewDownloadFailure(
	error: unknown,
): error is JobFailedError {
	return (
		error instanceof JobFailedError &&
		error.job.kind === "downloadAssets" &&
		openReviewPdfIssue(error.job.phase) !== undefined
	);
}

async function openPaperInBrowser(
	vaultPath: string,
	path: string,
): Promise<void> {
	const meta = await loadPaperMetadata(
		joinVaultPath(vaultPath, path),
		vaultPath,
	);
	for (const value of [
		meta?.source_url,
		meta?.openreview_url,
		meta?.html_url,
		meta?.pdf_url,
	]) {
		if (!value) continue;
		try {
			const url = new URL(value);
			if (url.protocol !== "https:") continue;
			if (url.hostname === "openreview.net") {
				openExternalUrl(url.href);
				return;
			}
			const id = url.searchParams.get("id");
			if (id && url.hostname.endsWith(".openreview.net")) {
				const forum = new URL("https://openreview.net/forum");
				forum.searchParams.set("id", id);
				openExternalUrl(forum.href);
				return;
			}
		} catch {}
	}
	notifyError(i18n.t("app:openreviewDownload.missingBrowserLink"));
}

export function notifyOpenReviewDownloadIssue(
	vaultPath: string,
	path: string,
	issue: OpenReviewPdfIssue,
): void {
	const id = `openreview:${vaultPath}:${path}`;
	const retry = async (verifyFirst: boolean) => {
		if (getVaultPath() !== vaultPath || verifying.has(id)) return;
		verifying.add(id);
		try {
			const verification = verifyFirst
				? await callCommand(() =>
						commands.paperVerifyOpenreviewPdf(vaultPath, path),
					)
				: null;
			if (verification && getVaultPath() !== vaultPath) return;
			if (!verification || verification.verified) {
				try {
					await enqueueTaskSettled({ kind: "downloadAssets", vaultPath, path });
					return;
				} catch (error) {
					if (!isOpenReviewDownloadFailure(error)) throw error;
					if (!verification || error.job.phase !== "verificationRequired")
						return;
				}
			}
			if (verification) {
				notifyReminder(
					i18n.t("app:openreviewDownload.verificationIncomplete"),
					{
						id,
						description: i18n.t("app:openreviewDownload.attachDownloadedPdf"),
						actionLabel: i18n.t("app:openreviewDownload.verifyAndDownload"),
						onAction: () => void retry(true),
						dismissLabel: i18n.t("app:openreviewDownload.openInBrowser"),
						onDismiss: () => openExternalUrl(verification.url),
					},
				);
			}
		} catch (error) {
			notifyError(errorText(error), { id });
		} finally {
			verifying.delete(id);
		}
	};
	const needsVerification = issue === "verificationRequired";
	notifyReminder(i18n.t(`app:openreviewDownload.${issue}`), {
		id,
		description: needsVerification
			? i18n.t("app:openreviewDownload.signInHint", { paper: basenameOf(path) })
			: basenameOf(path),
		actionLabel: needsVerification
			? i18n.t("app:openreviewDownload.verifyAndDownload")
			: i18n.t("common:tryAgain"),
		onAction: () => void retry(needsVerification),
		dismissLabel: needsVerification
			? i18n.t("app:openreviewDownload.openSettings")
			: i18n.t("app:openreviewDownload.openInBrowser"),
		onDismiss: () => {
			if (needsVerification) requestOpenSettingsWindow("general");
			else void openPaperInBrowser(vaultPath, path);
		},
	});
}
