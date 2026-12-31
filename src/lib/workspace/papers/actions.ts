import { commands } from "@/generated/bindings";
import i18n from "@/i18n";
import { track } from "@/lib/activity";
import { errorText } from "@/lib/core/error";
import {
	matchesVault,
	normalizeRelPaperPath,
	sameRelPaperPath,
} from "@/lib/core/path";
import {
	detectPaperDirectory,
	loadPaperMetadata,
	type PaperMetadata,
	type PaperTag,
	paperCatalogPath,
	paperDirFromPath,
} from "@/lib/paper";
import {
	copyPaperFolder,
	type PaperMetaPatch,
	resolveIdentifierMetadata,
	syncPublication,
	updatePaperMeta,
} from "@/lib/paper/api";
import { resolvedMetaPatch } from "@/lib/paper/library-actions";
import {
	libraryStore,
	refreshLibrary,
	replaceLibraryPaper,
	scheduleLibraryRefresh,
	setLibraryPaperTags,
} from "@/lib/paper/library-store";
import {
	coercePaperTags,
	ZOTERO_COLLECTION_TAG_PREFIX,
	zoteroCollectionRoot,
} from "@/lib/paper/tags";
import { paperFromWire } from "@/lib/paper/wire";
import { callCommand, toCommandError } from "@/lib/platform/ipc";
import { logger } from "@/lib/platform/logger";
import {
	notifyError,
	notifySuccess,
	notifyUndo,
	notifyWarning,
} from "@/lib/platform/notify";
import { joinVaultPath } from "@/lib/vault";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import {
	currentVaultSession,
	getVaultPath,
	refreshTree,
	vaultStore,
} from "@/lib/vault/store";
import { rebuildWikiAndNotify } from "@/lib/wiki/store";
import { openPaper, syncUpdatedPaperTabs } from "@/lib/workspace/navigation";
import { getTabs, setTabs } from "@/lib/workspace/store";

export function openLibraryPaper(paper: PaperMetadata): void {
	const vaultPath = getVaultPath();
	if (!vaultPath || !paper.path) return;
	openPaper(joinVaultPath(vaultPath, paper.path));
}

/**
 * Duplicate library papers into one `papers/` folder ("copy to folder").
 *
 * Batch-safe: a paper whose target already exists only fails that paper, and
 * the summary toast reports the counts. The library is refreshed so the copies
 * appear as their own rows (same logical id, different path).
 */
export async function copyLibraryPapersTo(
	papers: PaperMetadata[],
	destParentRel: string,
): Promise<void> {
	const session = currentVaultSession();
	const { vaultPath } = session;
	if (!vaultPath) return;
	if (isRemoteVaultHandle(vaultPath)) {
		notifyError(i18n.t("sidebar:fileTree.copyDesktopOnly"));
		return;
	}
	const rels = papers
		.map((paper) => normalizeRelPaperPath(paper.path ?? ""))
		.filter(Boolean);
	if (rels.length === 0) return;
	let copied = 0;
	let failed = 0;
	for (const rel of rels) {
		try {
			await copyPaperFolder(vaultPath, rel, destParentRel);
			copied++;
		} catch {
			failed++;
		}
	}
	if (!session.isActive()) return;
	await refreshTree(vaultPath);
	if (!session.isActive()) return;
	await refreshLibrary();
	if (!session.isActive()) return;
	if (copied > 0) {
		await rebuildWikiAndNotify(vaultPath);
		if (!session.isActive()) return;
		notifySuccess(
			i18n.t("sidebar:papersLibrary.copy.copied", {
				count: copied,
				folder: destParentRel || "papers",
			}),
		);
	}
	if (failed > 0) {
		notifyWarning(
			i18n.t("sidebar:papersLibrary.copy.failed", { count: failed }),
		);
	}
}

/**
 * Vault-relative catalog path for a paper, or `""` when it cannot be resolved.
 * Prefers `meta.path`; projections may omit it, so fall back to the folder of
 * the tab that has this paper open.
 */
export async function resolvePaperCatalogRel(
	paperMeta: PaperMetadata,
): Promise<string> {
	const vaultPath = getVaultPath();
	if (!vaultPath) return "";
	const path = normalizeRelPaperPath(paperMeta.path ?? "");
	if (path) return path;
	const matchingTab = getTabs().find(
		(tab) => tab.paperMeta?.id === paperMeta.id,
	);
	const selectedPath = matchingTab?.path ?? null;
	if (!selectedPath) return "";
	let paperDir = paperDirFromPath(
		selectedPath,
		vaultStore.getState().paperFolders,
	);
	if (!paperDir && (await detectPaperDirectory(selectedPath))) {
		paperDir = selectedPath.replace(/[\\/]+$/, "");
	}
	return paperCatalogPath(paperDir ?? "", vaultPath) ?? "";
}

/** Persist Paper Info tags for the displayed paper and sync library + open tabs. */
export async function paperTagsChange(
	paperMeta: PaperMetadata,
	tags: PaperTag[],
): Promise<PaperMetadata | null> {
	const { vaultPath, isActive } = currentVaultSession();
	if (!vaultPath) return null;
	const path = await resolvePaperCatalogRel(paperMeta);
	if (!isActive()) return null;
	if (!path) {
		notifyError(i18n.t("sidebar:paperInfo.tagsSaveFailed"));
		return null;
	}
	try {
		const updated = await setLibraryPaperTags(vaultPath, path, tags);
		if (!isActive()) return null;
		track("paper.tag", {
			path,
			extra: { op: "set", tagCount: tags.length },
		});
		setTabs((prev) =>
			prev.map((tab) => {
				if (!tab.paperMeta) return tab;
				const key = normalizeRelPaperPath(tab.paperMeta.path ?? "");
				const samePath = key === path;
				const sameOpenPaper = !key && tab.paperMeta.id === paperMeta.id;
				if (!samePath && !sameOpenPaper) return tab;
				return { ...tab, paperMeta: { ...tab.paperMeta, ...updated } };
			}),
		);
		return { ...paperMeta, ...updated };
	} catch (e) {
		notifyError(errorText(e));
		return null;
	}
}

// The catalog tag API replaces the full list. Serialize successive unlinks
// and undo, reading the current row each time rather than replaying a snapshot.
let referenceEdit = Promise.resolve();

export function removeZoteroReference(
	vaultPath: string,
	paper: PaperMetadata,
	collection: string,
): Promise<void> {
	const session = currentVaultSession();
	const key = (ZOTERO_COLLECTION_TAG_PREFIX + collection).toLocaleLowerCase();
	const edit = (restore?: PaperTag) => {
		referenceEdit = referenceEdit
			.then(async () => {
				if (!matchesVault(session.vaultPath, vaultPath) || !session.isActive())
					return;
				const current = await loadPaperMetadata(
					joinVaultPath(vaultPath, paper.path),
					vaultPath,
				);
				if (!session.isActive()) return;
				if (
					!current ||
					current.id !== paper.id ||
					!sameRelPaperPath(current.path, paper.path) ||
					zoteroCollectionRoot(current.tags) !==
						zoteroCollectionRoot(paper.tags)
				) {
					notifyError(i18n.t("sidebar:fileTree.referenceChanged"));
					return;
				}
				const tags = coercePaperTags(current.tags);
				const index = tags.findIndex(
					(tag) => tag.name.toLocaleLowerCase() === key,
				);
				if (restore) {
					if (index < 0) await paperTagsChange(current, [...tags, restore]);
					return;
				}
				if (index < 0) {
					notifyError(i18n.t("sidebar:fileTree.referenceChanged"));
					return;
				}
				const [removed] = tags.splice(index, 1);
				if (await paperTagsChange(current, tags)) {
					notifyUndo(
						i18n.t("sidebar:fileTree.referenceRemoved", { collection }),
						{
							actionLabel: i18n.t("sidebar:papersLibrary.undo.action"),
							onAction: () => void edit(removed),
						},
					);
				}
			})
			.catch((e) => {
				notifyError(errorText(e));
			});
		return referenceEdit;
	};
	return edit();
}

/** Apply a manual metadata patch and sync library + open tabs. */
export async function paperMetaChange(
	paperMeta: PaperMetadata,
	patch: PaperMetaPatch,
): Promise<PaperMetadata | null> {
	const { vaultPath, isActive } = currentVaultSession();
	if (!vaultPath) return null;
	const path = await resolvePaperCatalogRel(paperMeta);
	if (!isActive()) return null;
	if (!path) {
		notifyError(i18n.t("sidebar:paperInfo.editMeta.saveFailed"));
		return null;
	}
	try {
		const updated = await updatePaperMeta(vaultPath, path, patch);
		if (!isActive()) return null;
		track("paper.edit-meta", {
			path,
			extra: { fields: Object.keys(patch) },
		});
		replaceLibraryPaper(path, updated);
		syncUpdatedPaperTabs(vaultPath, path, updated, paperMeta.id);
		return updated;
	} catch (e) {
		notifyError(errorText(e));
		return null;
	}
}

/** Save only the selected forum. The host checks the catalog identity
 * under the write lock, without taking ownership of Zotero metadata. */
export async function linkPaperToOpenReview(
	vaultPath: string,
	paper: PaperMetadata,
	forumUrl: string,
) {
	const session = currentVaultSession();
	if (
		!matchesVault(session.vaultPath, vaultPath) ||
		isRemoteVaultHandle(vaultPath)
	)
		return null;
	const path = normalizeRelPaperPath(paper.path);
	function currentPaper() {
		const row = libraryStore.getState().paperMetaByRelPath.get(path);
		if (
			!row ||
			row.id !== paper.id ||
			row.added_at !== paper.added_at ||
			row.title !== paper.title ||
			(row.openreview_url && row.openreview_url !== forumUrl)
		)
			throw toCommandError({
				code: "openreview_paper_changed",
				message: i18n.t("sidebar:openReviewDiscovery.paperChanged"),
			});
		return row;
	}
	const before = currentPaper();
	const saved = await callCommand(() =>
		commands.paperOpenreviewLink(vaultPath, {
			path: paper.path,
			paperId: paper.id,
			title: paper.title,
			addedAt: paper.added_at,
			forumUrl,
		}),
	);
	if (!session.isActive()) return null;
	const current = currentPaper();
	// An intervening catalog refresh or tag edit owns the rest of the row.
	const updated =
		current === before
			? paperFromWire(saved)
			: { ...current, openreview_url: saved.openreview_url };
	replaceLibraryPaper(paper.path, updated);
	syncUpdatedPaperTabs(vaultPath, paper.path, updated, paper.id);
	return updated;
}

/**
 * Re-resolve external metadata for a single paper. Used by the row context menu.
 */
export async function refreshPaperMetadata(
	vaultPath: string | null | undefined,
	paper: PaperMetadata,
): Promise<void> {
	const { isActive } = currentVaultSession();
	if (
		!vaultPath ||
		isRemoteVaultHandle(vaultPath) ||
		!matchesVault(getVaultPath(), vaultPath)
	)
		return;
	if (!paper.path) return;
	const text =
		paper.doi?.trim() || paper.arxiv_id?.trim() || paper.title?.trim();
	if (!text) {
		notifyError(i18n.t("sidebar:papersLibrary.refreshMetadataNoTargets"));
		return;
	}
	try {
		const meta = await resolveIdentifierMetadata(text);
		if (!isActive()) return;
		const patch = resolvedMetaPatch(meta);

		if (Object.keys(patch).length > 0) {
			const updated = await updatePaperMeta(vaultPath, paper.path, patch);
			if (!isActive()) return;
			syncUpdatedPaperTabs(vaultPath, paper.path, updated, paper.id);
			scheduleLibraryRefresh();
			notifySuccess(i18n.t("sidebar:papersLibrary.refreshMetadataDone"));
		} else {
			notifyWarning(i18n.t("sidebar:papersLibrary.refreshMetadataEmpty"));
		}
		try {
			await syncPublication(vaultPath, [paper.path]);
			if (isActive()) scheduleLibraryRefresh();
		} catch (e) {
			logger.warn("publication sync after single refresh failed", {
				path: paper.path,
				error: errorText(e),
			});
		}
	} catch (e) {
		logger.error("refresh paper metadata failed", {
			path: paper.path,
			error: String(e),
		});
		notifyError(i18n.t("sidebar:papersLibrary.refreshMetadataFailed"));
	}
}
