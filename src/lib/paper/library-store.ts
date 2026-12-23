/**
 * Papers library state (zustand vanilla): catalog rows, search query, folder
 * scope, and import/export busy flags. Query keystrokes now only re-render
 * library subscribers instead of the whole App.
 */

import { createStore } from "zustand/vanilla";
import { commands } from "@/generated/bindings";
import i18n from "@/i18n";
import { errorText } from "@/lib/core/error";
import { matchesVault, sameRelPaperPath } from "@/lib/core/path";
import { setPaperIsRead, setPaperTags } from "@/lib/paper/api";
import {
	invalidateCatalogRefresh,
	refreshCatalog,
} from "@/lib/paper/catalog-refresh";
import type {
	LocalPdfImportEntry,
	PaperSearchGroup,
	SkillDiscovery,
} from "@/lib/paper/lookup";
import type { CitingScanResult } from "@/lib/paper/refs";
import type { PaperTagInput } from "@/lib/paper/tags";
import type { PaperLibraryRow, PaperMetadata } from "@/lib/paper/types";
import { paperFromWire } from "@/lib/paper/wire";
import { type ApiError, callCommand } from "@/lib/platform/ipc";
import { notifyError } from "@/lib/platform/notify";
import { perfWait } from "@/lib/platform/perf";
import { isTauri } from "@/lib/platform/tauri";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { watchRefreshDelayMs } from "@/lib/vault/shell-activity";
import { currentVaultSession, getVaultPath } from "@/lib/vault/store";

export type LibraryIoBusy =
	| "import"
	| "export"
	| "import-pdf"
	| "citing"
	| null;

export type { LocalPdfImportEntry };

export type GraphRequest = {
	vault: string;
	relation: "timeline" | "similarity";
	seed: string | null;
	selection: string | null;
};

/** A title-search result set awaiting the user's pick, plus its destination. */
export type PaperSearchDraftGroup = PaperSearchGroup & {
	parentDir: string;
	/** Host search still in flight — dialog shows shimmer skeletons. */
	pending?: boolean;
};

type LibraryStore = {
	skillImportDraft: SkillDiscovery[] | null;
	/** Title-search candidates queued for the picker; the head is shown first. */
	paperSearchDraft: PaperSearchDraftGroup[] | null;

	graphRequest?: GraphRequest;
	papers: PaperLibraryRow[];
	loading: boolean;
	/** Title search query for the papers library view. */
	query: string;
	/**
	 * Vault-relative folder filter for the single Library tab. Null = full
	 * library. Set by clicking org folders in the tree — no new tabs.
	 */
	scopePath: string | null;
	rescanning: boolean;
	ioBusy: LibraryIoBusy;
	/** Paper being edited in the Edit Metadata dialog (null = closed). */
	editMetaDraft: PaperMetadata | null;
	/** Finished reverse-citation scan shown in its dialog (null = closed). */
	citingScanDraft: CitingScanResult | null;
	/** Bump to force RecycleBinView reload after Empty Recycle Bin. */
	trashReloadSignal: number;
	/**
	 * Last trash batch from a Library delete: lets the undo pill restore the
	 * exact items even when the recycle bin holds older batches too.
	 */
	lastTrashBatch: { vaultPath: string; batchId: string } | null;
	/** Catalog rows by vault-relative path (for read action / is_read). */
	paperMetaByRelPath: Map<string, PaperMetadata>;
};

function indexByRelPath(papers: PaperMetadata[]): Map<string, PaperMetadata> {
	const map = new Map<string, PaperMetadata>();
	for (const p of papers) {
		if (!p.path) continue;
		map.set(p.path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""), p);
	}
	return map;
}

export const libraryStore = createStore<LibraryStore>(() => ({
	papers: [],
	loading: false,
	query: "",
	scopePath: null,
	rescanning: false,
	ioBusy: null,
	editMetaDraft: null,
	citingScanDraft: null,
	skillImportDraft: null,
	paperSearchDraft: null,
	trashReloadSignal: 0,
	lastTrashBatch: null,
	paperMetaByRelPath: new Map(),
}));

function tagsFingerprint(tags: PaperMetadata["tags"]): string {
	if (!tags?.length) return "";
	return tags
		.map((t) => (typeof t === "string" ? t : `${t.name}:${t.color ?? ""}`))
		.join("|");
}

/**
 * Content equality for catalog refreshes: watcher-driven reloads usually
 * return identical rows, and replacing the array anyway would re-render the
 * whole library and retrigger heatmap loads for every paper.
 */
function samePapers(a: PaperLibraryRow[], b: PaperLibraryRow[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const x = a[i];
		const y = b[i];
		if (x === y) continue;
		if (
			x.path !== y.path ||
			x.updated_at !== y.updated_at ||
			x.is_read !== y.is_read ||
			x.has_pdf !== y.has_pdf ||
			x.title !== y.title ||
			(x.code_repo ?? "") !== (y.code_repo ?? "") ||
			(x.extra ?? "") !== (y.extra ?? "") ||
			tagsFingerprint(x.tags) !== tagsFingerprint(y.tags) ||
			JSON.stringify(x.custom_props ?? {}) !==
				JSON.stringify(y.custom_props ?? {})
		) {
			return false;
		}
	}
	return true;
}

/**
 * Open-bundle fill writes `code_repo` after the library snapshot. Paper Info
 * prefers this map over the tab copy, so patch the row or the chip stays empty.
 */
export function adoptLibraryCodeRepo(paper: PaperMetadata): void {
	const repo = paper.code_repo?.trim();
	if (!repo || !paper.path) return;
	setLibraryPapers((prev) =>
		prev.map((row) =>
			row.path === paper.path && (row.code_repo ?? "") !== repo
				? { ...row, code_repo: repo, updated_at: paper.updated_at }
				: row,
		),
	);
}

export function setLibraryPapers(
	next:
		| PaperLibraryRow[]
		| ((previous: PaperLibraryRow[]) => PaperLibraryRow[]),
): void {
	const papers =
		typeof next === "function" ? next(libraryStore.getState().papers) : next;
	const prev = libraryStore.getState();
	if (papers === prev.papers || samePapers(prev.papers, papers)) return;
	libraryStore.setState({ papers, paperMetaByRelPath: indexByRelPath(papers) });
}

/** A full catalog record clears omitted fields. Only the list probes local PDFs. */
export function replaceLibraryPaper(
	path: string,
	updated: PaperMetadata,
): void {
	setLibraryPapers((prev) =>
		prev.map((row) =>
			sameRelPaperPath(row.path, path)
				? { ...updated, has_pdf: row.has_pdf }
				: row,
		),
	);
}

export function setLibraryQuery(query: string): void {
	libraryStore.setState({ query });
}

export function setLibraryScopePath(
	next: string | null | ((previous: string | null) => string | null),
): void {
	if (typeof next === "function") {
		libraryStore.setState((s) => ({ scopePath: next(s.scopePath) }));
		return;
	}
	libraryStore.setState({ scopePath: next });
}

export function setLibraryRescanning(rescanning: boolean): void {
	libraryStore.setState({ rescanning });
}

export function setLibraryIoBusy(ioBusy: LibraryIoBusy): void {
	libraryStore.setState({ ioBusy });
}

export function setEditMetaDraft(draft: PaperMetadata | null): void {
	libraryStore.setState({ editMetaDraft: draft });
}

export function setCitingScanDraft(draft: CitingScanResult | null): void {
	libraryStore.setState({ citingScanDraft: draft });
}

export function bumpTrashReloadSignal(): void {
	libraryStore.setState((s) => ({
		trashReloadSignal: s.trashReloadSignal + 1,
	}));
}

/** Remember the trash batch a Library delete produced (for one-step undo). */
export function setLastTrashBatch(
	batch: { vaultPath: string; batchId: string } | null,
): void {
	libraryStore.setState({ lastTrashBatch: batch });
}

let visibleRefresh = 0;

async function reloadLibrary(mode: "list" | "rescan"): Promise<void> {
	const vaultPath = getVaultPath();
	if (!vaultPath || !isTauri()) {
		setLibraryPapers([]);
		return;
	}
	// A background rescan never takes ownership of the foreground spinner.
	if (mode === "rescan")
		return refreshCatalog(vaultPath, mode, setLibraryPapers);
	const request = ++visibleRefresh;
	libraryStore.setState({ loading: true });
	try {
		await refreshCatalog(vaultPath, mode, setLibraryPapers);
	} finally {
		if (request === visibleRefresh) libraryStore.setState({ loading: false });
	}
}

export function refreshLibrary(): Promise<void> {
	return reloadLibrary("list");
}

/** Set the shared read mark and immediately project it onto the open library. */
export async function setLibraryPaperIsRead(
	vaultPath: string,
	path: string,
	isRead: boolean,
): Promise<void> {
	const session = currentVaultSession();
	const updated = await setPaperIsRead(vaultPath, path, isRead);
	if (!session.isActive() || !matchesVault(getVaultPath(), vaultPath)) return;
	setLibraryPapers((prev) =>
		prev.map((row) =>
			row.id === updated.id &&
			sameRelPaperPath(row.path, updated.path) &&
			row.updated_at <= updated.updated_at
				? { ...row, is_read: updated.is_read, updated_at: updated.updated_at }
				: row,
		),
	);
}

/** Read the first `remark:` line from `extra`, preserving colons in the body. */
export function extractPaperRemark(extra: string | null | undefined): string {
	return extra?.match(/^[^\S\r\n]*remark[^\S\r\n]*:(.*)$/im)?.[1].trim() ?? "";
}

/** Update the `remark:` line in local `extra` and project it into the library row. */
export async function setLibraryPaperRemark(
	path: string,
	value: string | null,
	expected: string,
) {
	const session = currentVaultSession();
	const { vaultPath } = session;
	if (!vaultPath || !path || isRemoteVaultHandle(vaultPath)) return;
	try {
		const updated = await callCommand(() =>
			commands.paperSetRemark({ vaultPath, path, value, expected }),
		);
		if (session.isActive()) replaceLibraryPaper(path, paperFromWire(updated));
	} catch (error) {
		const code = (error as ApiError | undefined)?.code;
		const fallback = errorText(error);
		if (session.isActive())
			notifyError(
				code?.startsWith("remark_")
					? i18n.t(`sidebar:papersLibrary.${code}`, { defaultValue: fallback })
					: fallback,
			);
	}
}

/**
 * Replace a paper's tags in catalog and update the local library row.
 * Works for both local and remote vaults.
 */
export async function setLibraryPaperTags(
	vaultPath: string,
	path: string,
	tags: PaperTagInput[],
): Promise<PaperMetadata> {
	const { isActive } = currentVaultSession();
	const updated = await setPaperTags(vaultPath, path, tags);
	if (!isActive() || !matchesVault(getVaultPath(), vaultPath)) return updated;
	// Merge over the row: `paper_set_tags` returns a bare record without the
	// `paper_list` local-PDF probe.
	setLibraryPapers((prev) =>
		prev.map((p) =>
			sameRelPaperPath(p.path, path) ? { ...p, ...updated } : p,
		),
	);
	return updated;
}

/** Quiet catalog reload coalesced across external-change bursts (CLI, sync). */
let libraryRefreshTimer: ReturnType<typeof setTimeout> | null = null;

export function runLibraryRefresh(): Promise<void> {
	if (libraryRefreshTimer) clearTimeout(libraryRefreshTimer);
	libraryRefreshTimer = null;
	return reloadLibrary("rescan");
}

/**
 * Quiet, debounced catalog reload for external tools (CLI, sync clients).
 * Avoids loading-state flicker while still updating tree labels and table rows.
 * Background / unfocused shells use a longer coalesce window.
 */
export function scheduleLibraryRefresh(): void {
	if (libraryRefreshTimer) clearTimeout(libraryRefreshTimer);
	const scheduledAt = performance.now();
	const delay = watchRefreshDelayMs("library");
	libraryRefreshTimer = setTimeout(() => {
		perfWait("watch_wait.library", performance.now() - scheduledAt);
		void runLibraryRefresh();
	}, delay);
}

/**
 * Drop catalog state belonging to the vault being closed. Leaves `query` /
 * `scopePath` to `activateVault` (cleared synchronously so the first frame of
 * the new vault is not filtered by the old one) and preserves
 * `trashReloadSignal`, whose monotonic value subscribers compare against.
 */
export function clearLibraryVaultState(): void {
	visibleRefresh++;
	invalidateCatalogRefresh();
	if (libraryRefreshTimer) {
		clearTimeout(libraryRefreshTimer);
		libraryRefreshTimer = null;
	}
	libraryStore.setState({
		papers: [],
		paperMetaByRelPath: new Map(),
		editMetaDraft: null,
		citingScanDraft: null,
		skillImportDraft: null,
		paperSearchDraft: null,
		loading: false,
		rescanning: false,
		ioBusy: null,
	});
}

export function setSkillImportDraft(draft: SkillDiscovery[] | null): void {
	libraryStore.setState({ skillImportDraft: draft });
}

export function addPaperSearchDraft(groups: PaperSearchDraftGroup[]): void {
	if (groups.length === 0) return;
	libraryStore.setState((s) => ({
		paperSearchDraft: [...(s.paperSearchDraft ?? []), ...groups],
	}));
}

/**
 * Replace a pending title-search placeholder with real candidates, or drop it
 * when the Host path did not yield a picker (identifier hit / no results /
 * error). No-op if the user already cancelled (pending row gone).
 */
export function settlePaperSearchDraft(
	query: string,
	group: PaperSearchDraftGroup | null,
): void {
	libraryStore.setState((s) => {
		const list = [...(s.paperSearchDraft ?? [])];
		const idx = list.findIndex((g) => g.pending && g.query === query);
		if (idx < 0) return s;
		if (group && group.candidates.length > 0) {
			list[idx] = { ...group, pending: false };
		} else {
			list.splice(idx, 1);
		}
		return { paperSearchDraft: list.length > 0 ? list : null };
	});
}

/** Drop the group the user just resolved; null once the queue drains. */
export function shiftPaperSearchDraft(): void {
	libraryStore.setState((s) => {
		const rest = (s.paperSearchDraft ?? []).slice(1);
		return { paperSearchDraft: rest.length > 0 ? rest : null };
	});
}

export function clearPaperSearchDraft(): void {
	libraryStore.setState({ paperSearchDraft: null });
}
