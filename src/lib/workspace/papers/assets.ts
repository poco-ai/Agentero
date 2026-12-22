import { commands } from "@/generated/bindings";
import i18n from "@/i18n";
import { errorText } from "@/lib/core/error";
import {
	matchesVault,
	normalizeRelPaperPath,
	sameRelPaperPath,
} from "@/lib/core/path";
import { notesPathForPaper, type PaperMetadata } from "@/lib/paper";
import { runPaperAssetsDownload } from "@/lib/paper/library-actions";
import { refreshLibrary } from "@/lib/paper/library-store";
import { isOpenReviewDownloadFailure } from "@/lib/paper/openreview-download";
import {
	maybeAutoRunPaperReader,
	paperAssetsReadyForReader,
	runPaperReaderWorkflow,
} from "@/lib/paper/reader";
import { callCommand } from "@/lib/platform/ipc";
import { notifyError, notifySuccess } from "@/lib/platform/notify";
import type { FileNode } from "@/lib/vault";
import { joinVaultPath, readVaultFile } from "@/lib/vault";
import { normalizePathKey } from "@/lib/vault/path";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import {
	currentVaultSession,
	getVaultPath,
	refreshTree,
} from "@/lib/vault/store";
import { toVaultRelative } from "@/lib/wiki";
import { refreshTabNotes, setTabs } from "@/lib/workspace/store";

async function refreshPaperNotes(path: string, isActive: () => boolean) {
	if (!isActive()) return;
	await refreshLibrary();
	if (!isActive()) return;
	try {
		const content = await readVaultFile(notesPathForPaper(path));
		if (isActive()) refreshTabNotes(path, content);
	} catch {
		// The reader may finish without creating notes.
	}
}

/**
 * On-demand assets: missing local PDF, and/or arXiv TeX when fetchable but
 * absent. Auto-runs the paper reader afterwards when everything is ready.
 */
export async function downloadPaperAssetsAction(node: FileNode): Promise<void> {
	const { vaultPath, isActive } = currentVaultSession();
	if (!vaultPath) return;
	const rel = normalizeRelPaperPath(toVaultRelative(vaultPath, node.path));
	try {
		const assets = await runPaperAssetsDownload(vaultPath, rel);
		if (isActive() && paperAssetsReadyForReader(assets)) {
			// Fire-and-forget: reader progress shows in the task bar. Do NOT
			// await — awaiting keeps every paper row busy during reading.
			void maybeAutoRunPaperReader({
				vaultRoot: vaultPath,
				paperPath: rel,
				assetsReady: true,
			})
				.then((started) =>
					started ? refreshPaperNotes(node.path, isActive) : undefined,
				)
				.catch((e) => {
					notifyError(errorText(e));
				});
		}
	} catch (e) {
		if (!isOpenReviewDownloadFailure(e)) notifyError(errorText(e));
	}
}

/** Papers whose `webpage.html` snapshot is being re-fetched; dedupes submits. */
const recapturingWebpages = new Set<string>();

/**
 * Re-fetch the offline snapshot of an HTML-imported paper
 * (`<paperDir>/webpage.html`). Success refreshes the tree/library and points
 * open paper tabs at the new snapshot; the Host owns the fetch and sanitizing.
 */
export async function recaptureWebpageSnapshot(
	vaultPath: string | null,
	paper: PaperMetadata,
): Promise<void> {
	if (!vaultPath || isRemoteVaultHandle(vaultPath)) return;
	const { isActive } = currentVaultSession();
	if (!matchesVault(getVaultPath(), vaultPath)) return;
	const rel = normalizeRelPaperPath(paper.path ?? "");
	const paperAbs = joinVaultPath(vaultPath, rel);
	if (!rel || recapturingWebpages.has(paperAbs)) return;
	recapturingWebpages.add(paperAbs);
	try {
		await callCommand(() => commands.paperRecaptureWebpage(vaultPath, rel), {
			fallback: "webpage recapture failed",
		});
		if (!isActive()) return;
		const archivePath = joinVaultPath(paperAbs, "webpage.html");
		setTabs((prev) =>
			prev.map((tab) => {
				const samePaper =
					normalizePathKey(tab.path) === normalizePathKey(paperAbs) ||
					sameRelPaperPath(tab.paperMeta?.path, rel);
				if (!samePaper) return tab;
				return {
					...tab,
					htmlArchivePath: archivePath,
					htmlKey: tab.htmlKey + 1,
				};
			}),
		);
		await refreshTree(vaultPath);
		await refreshLibrary();
		notifySuccess(i18n.t("sidebar:papersLibrary.recaptureWebpageDone"));
	} catch (e) {
		notifyError(errorText(e));
	} finally {
		recapturingWebpages.delete(paperAbs);
	}
}

/**
 * paper-reader workflow: manual read on complete + unread papers.
 * Progress surfaces in the bottom-left background tasks panel.
 */
export async function readPaper(node: FileNode): Promise<void> {
	const { vaultPath, isActive } = currentVaultSession();
	if (!vaultPath) return;
	const rel = normalizeRelPaperPath(toVaultRelative(vaultPath, node.path));
	// Fire-and-forget: reader progress shows in the bottom-left task bar.
	void runPaperReaderWorkflow({ vaultRoot: vaultPath, paperPath: rel })
		.then(() => refreshPaperNotes(node.path, isActive))
		.catch((e) => {
			notifyError(errorText(e));
		});
}
