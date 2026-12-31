import {
	loadPaperMetadata,
	notesPathForPaper,
	type PaperMetadata,
	retainViewerSource,
} from "@/lib/paper";
import {
	remapLibraryPaperPaths,
	setLibraryScopePath,
} from "@/lib/paper/library-store";
import { remapTabAnnotations } from "@/lib/pdf/annotations-store";
import { joinVaultPath } from "@/lib/vault";
import {
	setTreeSelectedPath,
	vaultLoadGeneration,
	vaultStore,
} from "@/lib/vault/store";
import { toVaultRelative } from "@/lib/wiki";
import {
	cacheActiveTabBeforeDock,
	dockHandle,
} from "@/lib/workspace/dock-registry";
import { remapSidebarPaths } from "@/lib/workspace/sidebar-tabs";
import {
	getActiveTabId,
	getTabs,
	setTabs,
	updateTab,
} from "@/lib/workspace/store";
import { applyDiskChange } from "./persistence";
import { pendingPlaceholderPath } from "./resource-loading";
import {
	basenameOf,
	loadTabResources,
	normalizeTabPath,
	paperNotePaneTitle,
	remapPathUnder,
	remapTabsUnderPath,
	revokeTabMediaSources,
	tabIsPaperNoteDocument,
} from "./tabs";
import { remapWritingSources } from "./writing-navigation";

/**
 * Preserve mounted workspace state when a filesystem path changes identity.
 * Works for a single file and for a tree (a paper folder and everything under
 * it), keeping dockview panels, tab ids, annotations, tree selection, and the
 * Library scope pointed at the new path.
 */
export function remapWorkspacePaths(
	fromAbs: string,
	toAbs: string,
	fromRel: string,
	toRel: string,
): string[] {
	const previousTabs = getTabs();
	const remappedTabs = remapTabsUnderPath(
		previousTabs,
		fromAbs,
		toAbs,
		fromRel,
		toRel,
	).map((tab, index) => {
		const previous = previousTabs[index];
		// Derive the title from the move, not from a new lookup by destination.
		if (
			!previous ||
			previous.path === tab.path ||
			basenameOf(previous.path) === basenameOf(tab.path) ||
			!tabIsPaperNoteDocument(tab)
		) {
			return tab;
		}
		return {
			...tab,
			title: paperNotePaneTitle(tab.path, tab.notesPath, tab.paperMeta),
		};
	});
	for (let index = 0; index < previousTabs.length; index++) {
		const previous = previousTabs[index];
		const remapped = remappedTabs[index];
		if (!previous || !remapped || previous === remapped) continue;
		dockHandle()?.remapPanel(previous.id, remapped);
	}
	const active = previousTabs.find((tab) => tab.id === getActiveTabId());
	if (active) {
		// The view id does not follow the path. Dockview keeps the same panel
		// and only receives the updated path params.
		cacheActiveTabBeforeDock(active.id);
	}
	const annotationMoves = previousTabs.flatMap((tab, index) => {
		const next = remappedTabs[index];
		if (!next || next.id === tab.id) return [];
		return [{ fromId: tab.id, toId: next.id }];
	});
	if (annotationMoves.length) remapTabAnnotations(annotationMoves);
	setTabs(remappedTabs);
	remapSidebarPaths(fromAbs, toAbs, fromRel, toRel);
	const movedLoads = remappedTabs
		.filter(
			(tab, index) =>
				tab.path !== previousTabs[index]?.path &&
				pendingPlaceholderPath(tab.id) !== undefined,
		)
		.map((tab) => tab.id);

	setTreeSelectedPath((path) =>
		path ? remapPathUnder(path, fromAbs, toAbs) : path,
	);
	remapLibraryPaperPaths(fromRel, toRel);
	setLibraryScopePath((scope) =>
		scope ? remapPathUnder(scope, fromRel, toRel) : scope,
	);
	remapWritingSources(fromAbs, toAbs);
	return movedLoads;
}
/**
 * Synchronize open workspace tabs when a paper has been recognized and renamed.
 * Refreshes the paper's metadata and PDF, and reloads NOTES through the
 * separate disk-change path so a pending note cannot hold up the body.
 */
export async function syncRenamedPaperTabs(
	vaultId: string,
	toAbs: string,
): Promise<void> {
	// Every import reaches this handler, even when only the Library is open.
	// Loading body resources also reads the entire PDF and focuses its jobs.
	const paperKey = normalizeTabPath(toAbs);
	const notesPath = notesPathForPaper(toAbs);
	const notesKey = normalizeTabPath(notesPath);
	const tabs = getTabs();
	const hasBody = tabs.some((tab) => normalizeTabPath(tab.path) === paperKey);
	if (
		!hasBody &&
		!tabs.some((tab) => normalizeTabPath(tab.path) === notesKey)
	) {
		// A sidebar editor may still own the note.
		void applyDiskChange(notesPath);
		return;
	}

	const generation = vaultLoadGeneration();
	let res: Awaited<ReturnType<typeof loadTabResources>> | undefined;
	let paperMeta: PaperMetadata | null;
	try {
		if (hasBody) {
			const { tree, paperFolders } = vaultStore.getState();
			res = await loadTabResources(toAbs, vaultId, tree, paperFolders);
			paperMeta = res.paperMeta;
		} else {
			paperMeta = await loadPaperMetadata(toAbs, vaultId);
		}
	} catch {
		return;
	}
	if (vaultLoadGeneration() !== generation) {
		if (res) revokeTabMediaSources(res);
		return;
	}

	for (const tab of getTabs()) {
		const tabPath = normalizeTabPath(tab.path);
		if (res && tabPath === paperKey) {
			if (res.pdfUrl) {
				retainViewerSource(res.pdfUrl);
				revokeTabMediaSources({ pdfUrl: tab.pdfUrl, imageUrl: null });
			}
			updateTab(tab.id, {
				title: res.title || tab.title,
				paperMeta: paperMeta ?? tab.paperMeta,
				pdfUrl: res.pdfUrl ?? tab.pdfUrl,
				pdfBytes: res.pdfBytes ?? tab.pdfBytes,
				sourcePdfKey: res.sourcePdfKey ?? tab.sourcePdfKey,
				notesPath,
			});
		} else if (tabPath === notesKey) {
			updateTab(tab.id, {
				paperMeta: paperMeta ?? tab.paperMeta,
				notesPath,
				title: paperNotePaneTitle(
					tab.path,
					notesPath,
					paperMeta ?? tab.paperMeta,
				),
			});
		}
	}

	if (res) revokeTabMediaSources(res);
	void applyDiskChange(notesPath);
}

/**
 * Synchronize open workspace tabs when a paper's metadata has been edited or refreshed.
 * Updates the tab's `title` (for paper tabs) and `paperMeta`, and notifies open NOTES.md
 * of possible title sync on disk.
 */
export function syncUpdatedPaperTabs(
	vaultPath: string,
	relPath: string,
	updated: PaperMetadata,
	fallbackId?: string,
): void {
	const normRel = relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
	const paperAbs = joinVaultPath(vaultPath, normRel);
	const notesAbs = joinVaultPath(vaultPath, `${normRel}/NOTES.md`);
	const normNotesRel = `${normRel}/notes.md`.toLowerCase();

	setTabs((prev) =>
		prev.map((tab) => {
			const tabRel = toVaultRelative(vaultPath, tab.path)
				.replace(/\\/g, "/")
				.replace(/^\/+|\/+$/g, "");
			const metaRel = tab.paperMeta?.path
				?.replace(/\\/g, "/")
				.replace(/^\/+|\/+$/g, "");

			const isDirectPaperTab =
				tabRel === normRel || metaRel === normRel || tab.path === paperAbs;

			const isSamePaperId = Boolean(
				!metaRel && fallbackId && tab.paperMeta?.id === fallbackId,
			);

			const isNotesTab =
				Boolean(tab.notesPath && tab.notesPath === notesAbs) ||
				Boolean(tabRel && tabRel.toLowerCase() === normNotesRel);

			if (!isDirectPaperTab && !isSamePaperId && !isNotesTab) {
				return tab;
			}

			const nextTitle =
				tab.kind === "paper"
					? updated.title?.trim() || basenameOf(tab.path)
					: tab.notesPath
						? paperNotePaneTitle(tab.path, tab.notesPath, updated)
						: tab.title;

			return {
				...tab,
				title: nextTitle,
				// A full catalog record omits cleared optional fields.
				paperMeta: updated,
			};
		}),
	);

	void applyDiskChange(notesAbs);
}
