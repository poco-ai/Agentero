/**
 * Vault library: table of all papers from catalog.sqlite (display only).
 * Click column headers to sort ascending / descending.
 * Title-header inline search + tags-header filter (no separate toolbar).
 * Single-click a row to open the paper (deferred so double-click can cancel);
 * double-click a cell to copy that field.
 * Multi-select: leading checkbox column, marquee drag over rows, and a batch
 * context menu / floating action bar once more than one row is selected.
 * Reading heat: title text background as a left→right spine (doc start→end).
 */
import { useVirtualizer } from "@tanstack/react-virtual";
import {
	Check,
	Download,
	FileUp,
	FolderInput,
	FolderPlus,
	Import,
	Layers,
	ListFilter,
	RefreshCw,
	WandSparkles,
} from "lucide-react";
import type { MouseEvent, ReactNode } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { SiZotero } from "react-icons/si";
import { useStore } from "zustand";
import { PaperGraph } from "@/components/graph/paper-graph";
import { AlphaXivIcon } from "@/components/icons/paper-service-icons";
import { useCellCopy } from "@/components/library/hooks/use-cell-copy";
import { useLibraryCardDrag } from "@/components/library/hooks/use-library-card-drag";
import { useLibraryHeatmap } from "@/components/library/hooks/use-library-heatmap";
import { useLibraryMarquee } from "@/components/library/hooks/use-library-marquee";
import { useLibraryPreview } from "@/components/library/hooks/use-library-preview";
import { useLibrarySelection } from "@/components/library/hooks/use-library-selection";
import {
	CardFieldsConfigurator,
	LibraryCardView,
	useCardBackFields,
} from "@/components/library/library-card-view";
import { resolveColumnWidths } from "@/components/library/library-column-widths";
import { getColumnMeta } from "@/components/library/library-columns";
import { LibraryCopyDialog } from "@/components/library/library-copy-dialog";
import {
	type LibraryFolderDraft,
	LibraryFolderNameDialog,
} from "@/components/library/library-folder-name-dialog";
import {
	libraryBreadcrumbs,
	libraryChildFolders,
	paperIsInLibraryFolder,
	papersUnderLibraryFolders,
} from "@/components/library/library-folders";
import { LibraryPaperRow } from "@/components/library/library-paper-row";
import { LibraryPdfDropSurface } from "@/components/library/library-pdf-drop-surface";
import {
	canRepairLayout,
	LibraryResourceFilter,
	matchesResources,
	type ResourceFilter,
} from "@/components/library/library-resource-filter";
import { LibraryRowMenu } from "@/components/library/library-row-menu";
import {
	buildPaperRow,
	type CellCtx,
	type CellT,
	comparePaperRows,
	getDateColumnFormat,
	getProgressColumnShowText,
	isMissingLocalPdf,
	reorderColumns,
	type SortDir,
	type SortKey,
	setDateColumnFormat,
	setProgressColumnShowText,
	toggleColumnVisibility,
} from "@/components/library/library-row-utils";
import {
	folderSelectionKey,
	mergeSelectedPapers,
	paperSelectionKey,
} from "@/components/library/library-selection";
import { LibrarySelectionBar } from "@/components/library/library-selection-bar";
import { LibraryTableHeader } from "@/components/library/library-table-header";
import { LibraryUndoBar } from "@/components/library/library-undo-bar";
import {
	type LibraryViewMode,
	LibraryViewToolbar,
} from "@/components/library/library-view-toolbar";
import { PaperExportDialog } from "@/components/library/paper-export-dialog";
import { EmptyState } from "@/components/shared/empty-state";
import { Button } from "@/components/ui/button";
import {
	ContextMenuItem,
	ContextMenuSeparator,
} from "@/components/ui/context-menu";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import {
	useLibraryStore,
	useSettings,
	useVaultStore,
	useWritingStore,
} from "@/hooks/use-app-stores";
import { useDebouncedCallback } from "@/hooks/use-debounce";
import { useUiScale } from "@/hooks/use-ui-scale";
import { errorText } from "@/lib/core/error";
import { dirnameOf, matchesVault } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";
import type { PaperLibraryRow, PaperMetadata } from "@/lib/paper";
import {
	filterPapersByScope,
	libraryDropParentDir,
	listTrash,
	normalizeLibraryScope,
	restoreTrashItem,
} from "@/lib/paper/api";
import { loadCustomProperties } from "@/lib/paper/custom-properties-store";
import { importLocalPdf, openMagicWand } from "@/lib/paper/import-actions";
import {
	copyPaperCitation,
	libraryExportSelection,
	libraryImport,
	refreshLibraryCitations,
	syncLibraryPublication,
} from "@/lib/paper/library-actions";
import {
	type GraphRequest,
	libraryStore,
	setLibraryPaperIsRead,
} from "@/lib/paper/library-store";
import { heatmapCacheKey } from "@/lib/paper/reading-heatmap";
import {
	type ReadingState,
	readingSortValue,
	readingState,
} from "@/lib/paper/reading-progress";
import {
	loadReadingProgress,
	readingProgressStore,
} from "@/lib/paper/reading-progress-store";
import {
	paperResources,
	refreshPaperResources,
	resourceSummary,
} from "@/lib/paper/resources";
import { editablePaperTags, type PaperTag } from "@/lib/paper/tags";
import {
	forcePaperLayoutAnalysis,
	LayoutReanalyzeError,
} from "@/lib/pdf/layout";
import { allowsNativeSelectAll } from "@/lib/platform/native-select-all";
import { notifyError, notifySuccess } from "@/lib/platform/notify";
import { isTauri } from "@/lib/platform/tauri";
import {
	DEFAULT_LIBRARY_COLUMNS,
	type LibraryColumnPref,
	type LibraryDateFormat,
} from "@/lib/settings";
import type { EasyScholarRankId } from "@/lib/settings/easy-scholar-ranks";
import { patchSettings } from "@/lib/settings/store";
import {
	setAlphaXivOpen,
	setZoteroOpen,
	setZoteroSyncOpen,
} from "@/lib/shell/ui-store";
import { joinVaultPath, vaultRelativePath } from "@/lib/vault";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { currentVaultSession, setTreeSelectedPath } from "@/lib/vault/store";
import {
	installVaultUndoShortcut,
	offerVaultUndo,
	vaultUndoStore,
} from "@/lib/vault/undo-store";
import { presentAgentComposer } from "@/lib/workspace/agent/composer-focus";
import { broadcastAgentAttachContext } from "@/lib/workspace/agent/context-attach";
import {
	copyLibraryPapersTo,
	refreshPaperMetadata,
} from "@/lib/workspace/papers/actions";
import {
	dropMovePaths,
	handleTrashChanged,
	type MovedPathPair,
	movePathsTo,
	trashPathsAndNotify,
} from "@/lib/workspace/vault-actions";

export type PapersLibraryProps = {
	/** Full catalog list (or pre-scoped); further filtered by `scopePath`. */
	papers: PaperLibraryRow[];
	/** Vault root; required to load per-paper reading heatmaps. */
	vaultPath?: string | null;
	/** When the Library tab is focused — reload heatmaps (after PDF activity). */
	active?: boolean;
	visible?: boolean;
	loading?: boolean;
	query?: string;
	/** Controlled search string (lives in App so palette/other callers can clear it). */
	onQueryChange?: (query: string) => void;
	/**
	 * Vault-relative folder scope (e.g. `papers/nlp`).
	 * Null/empty = full library. Filters by catalog `path` prefix (recursive).
	 */
	scopePath?: string | null;
	onNavigateFolder?: (path: string | null) => void;
	onOpenPaper: (paper: PaperMetadata) => void;
	/**
	 * Column order + visibility (persisted in settings). When omitted, all
	 * columns show in canonical order.
	 */
	columns?: LibraryColumnPref[];
	/** Persist a new column layout (reorder / show-hide / reset). */
	onColumnsChange?: (columns: LibraryColumnPref[]) => void;
	/** Rebuild the catalog from papers/ on disk (empty-state recovery). */
	onRescan?: () => void;
	rescanning?: boolean;
	className?: string;
};

/**
 * Delay before a keystroke commits to the shared library query.
 * Keeps typing local to the input so each key does not re-filter/sort the
 * full catalog (and re-render workspace subscribers of `query`).
 */
const SEARCH_DEBOUNCE_MS = 250;
/** Hide header search/actions while scrolling; restore after this idle gap. */
const HEADER_SCROLL_IDLE_MS = 450;
/** Leading selection checkbox column width (rem) — header, colgroup, rows. */
const SELECTION_COL_REM = 2;
/** Trailing custom-property "add column" cell width (rem). */
const ACTIONS_COL_REM = 2.25;
const VIEW_MODE_KEY = "agentero-library-view-mode";
/** Placeholder rows before the catalog's first paint. Not a fake total. */
const LIBRARY_SKELETON_ROW_KEYS = [
	"s1",
	"s2",
	"s3",
	"s4",
	"s5",
	"s6",
	"s7",
	"s8",
] as const;

/** Radix dialog/menu/popover is open → app-level shortcuts must not fight it. */
function blockingOverlayOpen(): boolean {
	if (typeof document === "undefined") return false;
	return Boolean(
		document.querySelector(
			"[data-radix-popper-content-wrapper] [data-state='open'], [role='dialog'][data-state='open'], [role='alertdialog'][data-state='open']",
		),
	);
}

/** Offer one-step undo for a completed move: send every pair back. */
function offerMoveUndo(
	moved: MovedPathPair[],
	destDisplay: string,
	t: CellT,
): void {
	if (!moved.length) return;
	offerVaultUndo(
		t("papersLibrary.undo.moved", { count: moved.length, folder: destDisplay }),
		async () => {
			for (const { from, to } of moved) {
				await dropMovePaths([to], dirnameOf(from));
			}
		},
	);
}

/** Offer one-step undo for a Library delete: restore that exact trash batch. */
function offerDeleteUndo(count: number, t: CellT): void {
	const batch = libraryStore.getState().lastTrashBatch;
	if (!batch) return;
	offerVaultUndo(t("papersLibrary.undo.deleted", { count }), async () => {
		const items = await listTrash(batch.vaultPath);
		for (const item of items) {
			if (item.batchId !== batch.batchId) continue;
			await restoreTrashItem(batch.vaultPath, item.batchId, item.stored);
		}
		await handleTrashChanged();
	});
}

export function PapersLibrary({
	papers,
	vaultPath = null,
	active = true,
	visible = active,
	loading,
	query = "",
	onQueryChange,
	scopePath = null,
	onNavigateFolder,
	onOpenPaper,
	columns = DEFAULT_LIBRARY_COLUMNS,
	onColumnsChange,
	onRescan,
	rescanning,
	className,
}: PapersLibraryProps) {
	const reading = useWritingStore((s) => s.surface === "reading");
	const easyScholarRanks = useSettings((s) => s.easyScholarRanks);
	const { t: tRaw, i18n } = useTranslation("sidebar");
	/** Column renderers take plain string keys; cast off strict resource unions. */
	const t = tRaw as unknown as CellT;
	const [mode, setMode] = useState<LibraryViewMode>(() => {
		try {
			const saved = localStorage.getItem(VIEW_MODE_KEY);
			return saved === "table" || saved === "graph" ? saved : "cards";
		} catch {
			return "cards";
		}
	});
	const showCards = mode === "cards";
	const cardBackFields = useCardBackFields(vaultPath);
	const [showBacks, setShowBacks] = useState(false);
	const [flipSeq, setFlipSeq] = useState(0);
	useEffect(() => {
		if (!cardBackFields.enabled && showBacks) {
			setShowBacks(false);
		}
	}, [cardBackFields.enabled, showBacks]);
	const flipLabel = t(
		showBacks ? "papersLibrary.showAllCovers" : "papersLibrary.showAllBacks",
	);
	const [graphSeed, setGraphSeed] = useState<string | null>(null);
	const graphMode = mode === "graph";
	const graphRequest = useLibraryStore((s) => s.graphRequest);
	const [graphRevision, setGraphRevision] = useState(0);
	const [expanded, setExpanded] = useState<GraphRequest>();

	const showTable = mode === "table";
	const tree = useVaultStore((state) => (showCards ? state.tree : null));
	const [sortKey, setSortKey] = useState<SortKey>("title");
	const [resourceFilter, setResourceFilter] = useState<ResourceFilter>({});
	const resourceFilterActive = Object.keys(resourceFilter).length > 0;
	const resourceRows = useStore(paperResources, (s) =>
		sortKey === "resources" || resourceFilterActive ? s.rows : null,
	);
	const [sortDir, setSortDir] = useState<SortDir>("asc");
	/** Selected tag names for header filter (OR: paper matches if it has any). */
	const [tagFilter, setTagFilter] = useState<string[]>([]);
	/** Reading-state filter from the progress column ("all" = no filter). */
	const [readingFilter, setReadingFilter] = useState<ReadingState | "all">(
		"all",
	);

	/**
	 * Local mirror of `query`: keystrokes filter the (precomputed) rows here
	 * immediately, but only commit to the shared query after a debounce so
	 * workspace subscribers are not re-rendered on every key.
	 */
	const [inputValue, setInputValue] = useState(query);
	useEffect(() => {
		if (!active || !graphRequest) return;
		libraryStore.setState({ graphRequest: undefined });
		if (graphRequest.vault !== vaultPath) return;
		setTagFilter([]);
		setInputValue("");
		setMode("graph");
		setGraphSeed(graphRequest.seed);
		setExpanded(graphRequest);
		setGraphRevision((n) => n + 1);
	}, [graphRequest, vaultPath, active]);

	const commitSearch = useDebouncedCallback(
		(value: string) => onQueryChange?.(value),
		SEARCH_DEBOUNCE_MS,
	);

	useEffect(() => {
		setInputValue(query);
		commitSearch.cancel();
	}, [query, commitSearch]);

	useEffect(() => () => commitSearch.cancel(), [commitSearch]);

	// Load the custom fields used by Paper Info for the active Library.
	useEffect(() => {
		if (!active || !vaultPath) return;
		void loadCustomProperties(vaultPath);
		refreshPaperResources();
		window.addEventListener("focus", refreshPaperResources);
		return () => window.removeEventListener("focus", refreshPaperResources);
	}, [active, vaultPath]);

	// Reading progress is vault-wide and cheap; reload it whenever the Library
	// comes back into focus so a paper read in the meantime shows up.
	const progressByPath = useStore(
		readingProgressStore,
		(state) => state.byPath,
	);
	useEffect(() => {
		if (active && vaultPath)
			void loadReadingProgress(vaultPath, { force: true });
	}, [active, vaultPath]);

	const toggleFinished = useCallback(
		(paper: PaperLibraryRow, finished: boolean) => {
			if (!vaultPath || !paper.path) return;
			void setLibraryPaperIsRead(vaultPath, paper.path, finished).catch(
				(error) => notifyError(errorText(error)),
			);
		},
		[vaultPath],
	);

	const onSearchInputChange = useCallback(
		(value: string) => {
			setInputValue(value);
			commitSearch(value);
		},
		[commitSearch],
	);

	const handleSort = useCallback(
		(key: SortKey) => {
			if (key === sortKey) {
				setSortDir((d) => (d === "asc" ? "desc" : "asc"));
				return;
			}
			setSortKey(key);
			// Date / citation count default to newest/highest first; text columns ascending
			setSortDir(
				key === "date" ||
					key === "addedAt" ||
					key === "citations" ||
					key === "progress"
					? "desc"
					: "asc",
			);
		},
		[sortKey],
	);

	const { onCellCopy, onRowClick, openPaperFromRow } = useCellCopy({
		t,
		onOpenPaper,
	});

	const canEditMeta =
		Boolean(vaultPath) && !isRemoteVaultHandle(vaultPath ?? "");

	/** Folder scope first (cheap path-prefix filter on in-memory catalog). */
	const scopedPapers = useMemo(
		() => filterPapersByScope(papers, scopePath),
		[papers, scopePath],
	);

	/** Ordered, visible columns (title stays as a safety fallback). */
	const visibleColumns = useMemo(() => {
		const vis = columns.filter((c) => c.visible);
		return vis.length ? vis : columns.filter((c) => c.key === "title");
	}, [columns]);
	const [viewportRem, setViewportRem] = useState(56.25);
	const [resizing, setResizing] = useState<number[] | null>(null);
	const columnWidths = useMemo(
		() =>
			resizing ??
			resolveColumnWidths(
				visibleColumns,
				viewportRem,
				(col) => getColumnMeta(col.key).widthWeight,
			),
		[resizing, visibleColumns, viewportRem],
	);
	// PERF: stable identity keeps the memoized header from re-rendering on
	// unrelated parent renders; widths are captured per resize render.
	const resizeColumn = useCallback(
		(key: SortKey, width: number | null, commit: boolean) => {
			if (width === null) {
				setResizing(null);
				return;
			}
			// Freeze the other visible columns so every separator follows the pointer 1:1.
			const widths = columnWidths.map((value, index) =>
				visibleColumns[index].key === key ? width : value,
			);
			setResizing(commit ? null : widths);
			if (commit) {
				onColumnsChange?.(
					columns.map((col) => {
						const index = visibleColumns.findIndex(
							(visible) => visible.key === col.key,
						);
						return index < 0 ? col : { ...col, widthRem: widths[index] };
					}),
				);
			}
		},
		[columnWidths, visibleColumns, columns, onColumnsChange],
	);

	const toggleColumn = useCallback(
		(key: SortKey) => {
			if (!onColumnsChange || key === "title") return;
			onColumnsChange(toggleColumnVisibility(columns, key));
		},
		[columns, onColumnsChange],
	);

	const dateFormat = useMemo(() => getDateColumnFormat(columns), [columns]);
	const handleDateFormatChange = useCallback(
		(format: LibraryDateFormat) => {
			if (!onColumnsChange) return;
			onColumnsChange(setDateColumnFormat(columns, format));
		},
		[columns, onColumnsChange],
	);

	const progressShowText = useMemo(
		() => getProgressColumnShowText(columns),
		[columns],
	);
	const handleProgressShowTextChange = useCallback(
		(showText: boolean) => {
			if (!onColumnsChange) return;
			onColumnsChange(setProgressColumnShowText(columns, showText));
		},
		[columns, onColumnsChange],
	);

	const resetColumns = useCallback(() => {
		onColumnsChange?.(DEFAULT_LIBRARY_COLUMNS.map((c) => ({ ...c })));
	}, [onColumnsChange]);

	const handleColumnReorder = useCallback(
		(fromKey: SortKey, toKey: SortKey) => {
			if (!onColumnsChange || !fromKey) return;
			onColumnsChange(reorderColumns(columns, fromKey, toKey));
		},
		[columns, onColumnsChange],
	);

	const canSyncPublication =
		Boolean(vaultPath) && !isRemoteVaultHandle(vaultPath);
	const handleSyncPublication = useCallback(() => {
		void syncLibraryPublication(vaultPath, scopedPapers);
	}, [vaultPath, scopedPapers]);
	const handleRefreshCitations = useCallback(() => {
		void refreshLibraryCitations(vaultPath, scopedPapers);
	}, [vaultPath, scopedPapers]);
	const handleEasyScholarRanksChange = useCallback(
		(next: EasyScholarRankId[]) => {
			patchSettings({ easyScholarRanks: next });
		},
		[],
	);

	const handleRefreshPaperMetadata = useCallback(
		(paper: PaperMetadata) => {
			void refreshPaperMetadata(vaultPath, paper);
		},
		[vaultPath],
	);

	const normalizedQuery = (inputValue ?? "").trim().toLocaleLowerCase();
	const tagFilterSet = useMemo(() => new Set(tagFilter), [tagFilter]);
	const tagFilterActive = tagFilterSet.size > 0;
	const filtering =
		normalizedQuery.length > 0 ||
		tagFilterActive ||
		resourceFilterActive ||
		readingFilter !== "all";
	const folders = useMemo(
		() =>
			tree && vaultPath && !filtering && onNavigateFolder
				? libraryChildFolders(tree, vaultPath, scopePath, scopedPapers)
				: [],
		[tree, vaultPath, filtering, onNavigateFolder, scopePath, scopedPapers],
	);

	/** Unique tags in the current folder scope (for the tags-column filter menu). */
	const availableTags = useMemo(() => {
		const byName = new Map<string, PaperTag>();
		for (const p of scopedPapers) {
			for (const tag of editablePaperTags(p.tags)) {
				if (!byName.has(tag.name)) byName.set(tag.name, tag);
			}
		}
		return [...byName.values()].sort((a, b) =>
			a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
		);
	}, [scopedPapers]);

	/** Drop filter selections that no longer exist in scope. */
	useEffect(() => {
		if (!tagFilter.length) return;
		const names = new Set(availableTags.map((t) => t.name));
		const next = tagFilter.filter((n) => names.has(n));
		if (next.length !== tagFilter.length) setTagFilter(next);
	}, [availableTags, tagFilter]);

	const toggleTagFilter = useCallback((name: string) => {
		setTagFilter((prev) =>
			prev.includes(name) ? prev.filter((n) => n !== name) : [...prev, name],
		);
	}, []);

	// PERF: stable identity for the memoized header.
	const clearTagFilter = useCallback(() => setTagFilter([]), []);

	/** Coerce tags + sort keys once per paper list change (not per keystroke). */
	const indexedRows = useMemo(
		() => scopedPapers.map(buildPaperRow),
		[scopedPapers],
	);

	/** Keystroke-level work is filter + sort over precomputed rows only. */
	const rows = useMemo(() => {
		let filtered = indexedRows;
		if (normalizedQuery) {
			filtered = filtered.filter((row) =>
				row.searchText.includes(normalizedQuery),
			);
		}
		if (tagFilterSet.size > 0) {
			filtered = filtered.filter((row) =>
				row.tags.some((tag) => tagFilterSet.has(tag.name)),
			);
		}
		if (readingFilter !== "all") {
			filtered = filtered.filter(
				({ paper }) =>
					readingState(progressByPath.get(paper.path ?? ""), paper.is_read) ===
					readingFilter,
			);
		}
		if (resourceFilterActive && resourceRows) {
			filtered = filtered.filter(
				({ paper }) =>
					paper.type !== "html" &&
					matchesResources(resourceRows.get(paper.path ?? ""), resourceFilter),
			);
		}
		if (showCards && !filtering) {
			filtered = filtered.filter(({ paper }) =>
				paperIsInLibraryFolder(paper.path, scopePath),
			);
		}
		if (!showCards && sortKey === "resources" && resourceRows) {
			const direction = sortDir === "asc" ? 1 : -1;
			return filtered
				.map((row) => {
					const resource = resourceRows.get(row.paper.path ?? "");
					return { row, summary: resource && resourceSummary(resource) };
				})
				.sort((a, b) => {
					const left = a.summary,
						right = b.summary;
					if (!left || !right)
						return Number(Boolean(right)) - Number(Boolean(left));
					return (
						direction *
							(left.rank - right.rank || right.missing - left.missing) ||
						comparePaperRows(a.row, b.row, "title", "asc")
					);
				})
				.map(({ row }) => row);
		}
		const copy = filtered === indexedRows ? [...filtered] : filtered;
		if (!showCards && sortKey === "progress") {
			// Progress lives outside the cached row (it changes while reading),
			// so it gets its own comparator over the live map.
			const value = (row: (typeof copy)[number]) =>
				readingSortValue(
					progressByPath.get(row.paper.path ?? ""),
					row.paper.is_read,
				);
			copy.sort((a, b) => {
				const left = value(a);
				const right = value(b);
				if (left === right) return comparePaperRows(a, b, "title", "asc");
				return sortDir === "asc" ? left - right : right - left;
			});
			return copy;
		}
		copy.sort((a, b) =>
			comparePaperRows(
				a,
				b,
				showCards ? "addedAt" : sortKey,
				showCards ? "desc" : sortDir,
			),
		);
		return copy;
	}, [
		indexedRows,
		resourceFilter,
		resourceFilterActive,
		resourceRows,
		normalizedQuery,
		tagFilterSet,
		readingFilter,
		progressByPath,
		sortKey,
		sortDir,
		showCards,
		filtering,
		scopePath,
	]);

	/** Visible row order (sorted + filtered) — the universe selection lives in. */
	const order = useMemo(
		() => [
			...folders.map(({ path }) => folderSelectionKey(path)),
			...rows.map((row) => paperSelectionKey(row.paper)),
		],
		[folders, rows],
	);
	const {
		keys: selectedKeys,
		count: selectedCount,
		allSelected,
		someSelected,
		selectRow,
		applyDrag,
		selectAll,
		clear: clearSelection,
		prepareContext,
		beginDrag,
		cancelDrag,
	} = useLibrarySelection(order);
	/**
	 * Latest rows / selection for callbacks that must stay identity-stable —
	 * a marquee drag re-renders this table every frame, and unstable props
	 * would re-render every visible row with it.
	 */
	const rowsRef = useRef(rows);
	rowsRef.current = rows;
	const selectedKeysRef = useRef(selectedKeys);
	selectedKeysRef.current = selectedKeys;
	const selectedCountRef = useRef(selectedCount);
	selectedCountRef.current = selectedCount;
	/** Virtualizer index → selection key (stable per rendered row order). */
	const keyForIndex = useCallback(
		(index: number) => order[index] ?? "",
		[order],
	);

	const previewPaths = useMemo(
		() =>
			new Set(rows.flatMap(({ paper }) => (paper.path ? [paper.path] : []))),
		[rows],
	);
	const previewPaper = useLibraryPreview({
		active: active && reading && showTable,
		vaultPath,
		scopePath,
		paths: previewPaths,
	});

	// Reorder cue: replay a quick fade when the user re-sorts or changes tag
	// filters. Deliberately excludes the search query — per-keystroke remounts
	// would flicker (high-frequency input, motion-15).
	const reorderKey = useMemo(
		() => `${sortKey}:${sortDir}:${tagFilter.join(",")}`,
		[sortKey, sortDir, tagFilter],
	);

	const scrollRef = useRef<HTMLDivElement | null>(null);
	const detachScrollRef = useRef<(() => void) | null>(null);
	/** True only while the table is scrolling; idle restores search/actions. */
	const [headerCompact, setHeaderCompact] = useState(false);
	const {
		onPointerDown: onMarqueePointerDown,
		overlayRef: marqueeOverlayRef,
		dragging: marqueeDragging,
		isDragging: marqueeIsDragging,
		didJustDrag: marqueeDidJustDrag,
	} = useLibraryMarquee({
		scrollRef,
		keyForIndex,
		onSelect: applyDrag,
		onDragStart: beginDrag,
		onCancel: cancelDrag,
		enabled: active && showTable,
	});
	/**
	 * Selection mode: the checkbox column only exists while a marquee is being
	 * drawn or rows are selected. Inside it, a row click toggles instead of
	 * opening, so the table reads exactly like before until you drag.
	 */
	const selectionActive = marqueeDragging || selectedCount > 0;
	/** Bind scroll listener when the table scroller mounts (after loading). */
	const setScrollEl = useCallback(
		(el: HTMLDivElement | null) => {
			detachScrollRef.current?.();
			detachScrollRef.current = null;
			scrollRef.current = el;
			if (!el) {
				setHeaderCompact(false);
				return;
			}
			let idleTimer: ReturnType<typeof setTimeout> | null = null;
			const onScroll = () => {
				// A marquee drag scrolls the list itself: keep the header steady and
				// leave the (suppressed) hover preview alone.
				if (marqueeIsDragging()) return;
				// Cancel pending hover when rows move, but retain the current preview.
				previewPaper.cancel();
				setHeaderCompact((prev) => (prev ? prev : true));
				if (idleTimer) clearTimeout(idleTimer);
				idleTimer = setTimeout(() => {
					idleTimer = null;
					setHeaderCompact(false);
				}, HEADER_SCROLL_IDLE_MS);
			};
			const updateWidth = () =>
				setViewportRem(
					el.clientWidth /
						Number.parseFloat(
							getComputedStyle(el.ownerDocument.documentElement).fontSize,
						),
				);
			const observer = new ResizeObserver(updateWidth);
			observer.observe(el);
			observer.observe(el.ownerDocument.documentElement);
			updateWidth();
			el.addEventListener("scroll", onScroll, { passive: true });
			detachScrollRef.current = () => {
				if (idleTimer) clearTimeout(idleTimer);
				observer.disconnect();
				el.removeEventListener("scroll", onScroll);
			};
		},
		[previewPaper, marqueeIsDragging],
	);
	useEffect(
		() => () => {
			detachScrollRef.current?.();
			detachScrollRef.current = null;
		},
		[],
	);
	const uiScale = useUiScale();
	useEffect(() => {
		if (scrollRef.current)
			setViewportRem(scrollRef.current.clientWidth / (16 * uiScale));
	}, [uiScale]);
	const rowVirtualizer = useVirtualizer({
		enabled: showTable,
		count: rows.length,
		getScrollElement: () => scrollRef.current,
		estimateSize: () => Math.round(52 * uiScale),
		overscan: 12,
	});

	const virtualRows = rowVirtualizer.getVirtualItems();
	const totalSize = rowVirtualizer.getTotalSize();
	const paddingTop = virtualRows.length > 0 ? virtualRows[0].start : 0;
	const paddingBottom =
		virtualRows.length > 0
			? totalSize - virtualRows[virtualRows.length - 1].end
			: 0;

	const heatmaps = useLibraryHeatmap({
		vaultPath,
		scopedPapers,
		active: active && showTable,
		rows,
		virtualRows,
	});

	/** Stable t + onCellCopy pair shared by every memoized row. */
	const cellCtx = useMemo<
		Pick<
			CellCtx,
			| "t"
			| "onCellCopy"
			| "easyScholarRanks"
			| "dateFormat"
			| "progressShowText"
			| "onToggleFinished"
		>
	>(
		() => ({
			t,
			onCellCopy,
			easyScholarRanks,
			dateFormat,
			progressShowText,
			onToggleFinished: toggleFinished,
		}),
		[
			t,
			onCellCopy,
			easyScholarRanks,
			dateFormat,
			progressShowText,
			toggleFinished,
		],
	);

	/** Selected papers, resolved on action only (never per marquee frame). */
	const collectSelectedPapers = useCallback(
		() =>
			rowsRef.current
				.filter((row) =>
					selectedKeysRef.current.has(paperSelectionKey(row.paper)),
				)
				.map((row) => row.paper),
		[],
	);

	/** Papers for a batch action, including those under selected folder cards (deduped). */
	const collectActionPapers = useCallback(() => {
		const selected = collectSelectedPapers();
		const selectedFolders = folders.filter((folder) =>
			selectedKeysRef.current.has(folderSelectionKey(folder.path)),
		);
		if (selectedFolders.length === 0) return selected;
		return mergeSelectedPapers(
			selected,
			papersUnderLibraryFolders(
				scopedPapers,
				selectedFolders.map((folder) => folder.path),
			),
		);
	}, [collectSelectedPapers, folders, scopedPapers]);

	/** Total deduplicated papers represented by the active selection (incl. folder descendants). */
	const selectedPaperCount = useMemo(() => {
		if (selectedKeys.size === 0) return 0;
		const directPapers = rows
			.filter((row) => selectedKeys.has(paperSelectionKey(row.paper)))
			.map((row) => row.paper);
		const selectedFolderPaths = folders
			.filter((folder) => selectedKeys.has(folderSelectionKey(folder.path)))
			.map((folder) => folder.path);
		if (selectedFolderPaths.length === 0) return directPapers.length;
		return mergeSelectedPapers(
			directPapers,
			papersUnderLibraryFolders(scopedPapers, selectedFolderPaths),
		).length;
	}, [folders, rows, scopedPapers, selectedKeys]);

	const updateSelectedFinished = useCallback(
		(finished: boolean) => {
			const paths = collectActionPapers()
				.map((paper) => paper.path)
				.filter((path): path is string => Boolean(path));
			if (!paths.length || !vaultPath) return;
			void Promise.allSettled(
				paths.map((path) => setLibraryPaperIsRead(vaultPath, path, finished)),
			).then((results) => {
				const failed = results.filter((result) => result.status === "rejected");
				if (failed.length > 0) {
					notifyError(
						t("papersLibrary.selection.progressFailed", {
							count: failed.length,
						}),
					);
					return;
				}
				clearSelection();
			});
		},
		[clearSelection, collectActionPapers, t, vaultPath],
	);

	const absPathsForPapers = useCallback(
		(papers: PaperLibraryRow[]) =>
			papers
				.map((paper) =>
					paper.path && vaultPath ? joinVaultPath(vaultPath, paper.path) : null,
				)
				.filter((path): path is string => Boolean(path)),
		[vaultPath],
	);

	const addPapersToChat = useCallback(
		(papers: PaperLibraryRow[]) => {
			const paths = absPathsForPapers(papers);
			if (!paths.length) return;
			broadcastAgentAttachContext(paths);
			presentAgentComposer();
		},
		[absPathsForPapers],
	);

	const collectSelectedPaths = useCallback(() => {
		const paths = absPathsForPapers(collectSelectedPapers());
		if (vaultPath) {
			for (const { path } of folders) {
				if (selectedKeysRef.current.has(folderSelectionKey(path))) {
					paths.push(joinVaultPath(vaultPath, path));
				}
			}
		}
		return paths;
	}, [absPathsForPapers, collectSelectedPapers, folders, vaultPath]);

	const deleteSelectedItems = useCallback(() => {
		const paths = collectSelectedPaths();
		if (!paths.length) return;
		void trashPathsAndNotify(paths).then(() =>
			offerDeleteUndo(paths.length, t),
		);
		clearSelection();
	}, [clearSelection, collectSelectedPaths, t]);

	/** Papers pending "copy to folder" (dialog open while non-null). */
	const [copyPapers, setCopyPapers] = useState<PaperLibraryRow[] | null>(null);
	const openCopyDialog = useCallback((papers: PaperLibraryRow[]) => {
		if (papers.length) setCopyPapers(papers);
	}, []);
	const confirmCopy = useCallback(
		async (destParentRel: string) => {
			const papers = copyPapers ?? [];
			setCopyPapers(null);
			await copyLibraryPapersTo(papers, destParentRel);
		},
		[copyPapers],
	);

	/** Papers pending "move to folder" (dialog open while non-null). */
	const [movePapers, setMovePapers] = useState<PaperLibraryRow[] | null>(null);
	const openMoveDialog = useCallback((papers: PaperLibraryRow[]) => {
		if (papers.length) setMovePapers(papers);
	}, []);
	const confirmMove = useCallback(
		async (destParentRel: string) => {
			const papers = movePapers ?? [];
			setMovePapers(null);
			const paths = absPathsForPapers(papers);
			if (!paths.length) return;
			const moved = await movePathsTo(paths, destParentRel);
			clearSelection();
			offerMoveUndo(moved, destParentRel, t);
		},
		[absPathsForPapers, clearSelection, movePapers, t],
	);
	const canMovePapers = canEditMeta && isTauri();
	const moveSelectedPapers = useCallback(() => {
		openMoveDialog(collectActionPapers());
	}, [collectActionPapers, openMoveDialog]);
	const copySelectedPapers = useCallback(() => {
		openCopyDialog(collectActionPapers());
	}, [collectActionPapers, openCopyDialog]);

	const handleCardDropMove = useCallback(
		(paths: string[], destAbsDir: string) => {
			void dropMovePaths(paths, destAbsDir).then((moved) => {
				clearSelection();
				const destDisplay = vaultPath
					? (vaultRelativePath(vaultPath, destAbsDir) ?? destAbsDir)
					: destAbsDir;
				offerMoveUndo(moved, destDisplay, t);
			});
		},
		[clearSelection, t, vaultPath],
	);
	const cardDrag = useLibraryCardDrag({
		enabled: showCards && visible && canMovePapers && !filtering,
		vaultPath,
		rows,
		folders,
		selectedKeys,
		onDropMove: handleCardDropMove,
	});
	const crumbs = [
		{ name: t("papersLibrary.title"), path: null },
		...libraryBreadcrumbs(scopePath),
	];
	const parentFolderPath = crumbs.at(-2)?.path;
	const currentFolderPath = crumbs.at(-1)?.path ?? null;
	const folderHistory = useRef({
		vaultPath,
		current: currentFolderPath,
		forward: [] as string[],
	});
	useEffect(() => {
		const history = folderHistory.current;
		if (!showCards || history.vaultPath !== vaultPath) {
			history.forward.length = 0;
		} else if (history.current !== currentFolderPath) {
			if (history.forward.at(-1) === currentFolderPath) {
				history.forward.pop();
			} else if (
				history.current?.startsWith(`${currentFolderPath ?? "papers"}/`)
			) {
				history.forward.push(history.current);
			} else {
				history.forward.length = 0;
			}
		}
		history.vaultPath = vaultPath;
		history.current = currentFolderPath;
	}, [currentFolderPath, showCards, vaultPath]);
	const dropTarget = cardDrag?.dropTarget;
	const activeAncestor =
		dropTarget && vaultPath
			? crumbs.find(
					({ path }, index) =>
						index < crumbs.length - 1 &&
						joinVaultPath(vaultPath, path ?? "papers") === dropTarget,
				)
			: null;
	const dropHint = activeAncestor
		? t("papersLibrary.dropOnAncestor", { name: activeAncestor.name })
		: cardDrag?.isDraggingPaper && crumbs.length > 1
			? t("papersLibrary.dragToAncestor")
			: null;

	// ⌘/Ctrl+Z reverts the pending move/delete while this Library is on screen.
	useEffect(() => {
		if (!active) return;
		return installVaultUndoShortcut(() => true);
	}, [active]);
	const undoEntry = useStore(vaultUndoStore, (s) => s.entry);

	const deletePapers = useCallback(
		(papers: PaperLibraryRow[]) => {
			const paths = absPathsForPapers(papers);
			if (!paths.length) return;
			void trashPathsAndNotify(paths).then(() =>
				offerDeleteUndo(paths.length, t),
			);
			clearSelection();
		},
		[absPathsForPapers, clearSelection, t],
	);

	const reanalyzePapersLayout = useCallback(
		async (papers: PaperLibraryRow[], repairOnly = false) => {
			const session = currentVaultSession();
			if (!vaultPath || !matchesVault(session.vaultPath, vaultPath)) return;
			const targets: PaperLibraryRow[] = [];
			let missingPdf = 0;
			for (const paper of papers) {
				if (!paper.path) continue;
				if (isMissingLocalPdf(paper) || paper.type === "html") {
					missingPdf += 1;
					continue;
				}
				targets.push(paper);
			}
			if (targets.length === 0) {
				notifyError(t("papersLibrary.reanalyzeLayoutMissingPdf"));
				return;
			}
			let queued = 0;
			let lastError: unknown = null;
			for (const paper of targets) {
				if (!session.isActive()) return;
				if (!paper.path) continue;
				if (
					repairOnly &&
					!canRepairLayout(paperResources.getState().rows.get(paper.path))
				)
					continue;
				try {
					await forcePaperLayoutAnalysis({
						paperAbsPath: joinVaultPath(vaultPath, paper.path),
						paperRelPath: paper.path,
					});
					queued += 1;
				} catch (error: unknown) {
					if (
						error instanceof LayoutReanalyzeError &&
						error.code === "missing-pdf"
					) {
						missingPdf += 1;
					} else {
						lastError = error;
					}
				}
			}
			const skipped =
				missingPdf > 0
					? t("papersLibrary.reanalyzeLayoutSkipped", { count: missingPdf })
					: undefined;
			if (queued === 1 && targets.length === 1) {
				notifySuccess(t("papersLibrary.reanalyzeLayoutQueued"), {
					description: skipped,
				});
			} else if (queued > 0) {
				notifySuccess(
					t("papersLibrary.reanalyzeLayoutQueuedBatch", { count: queued }),
					{ description: skipped },
				);
			}
			if (lastError !== null) {
				notifyError(t("papersLibrary.reanalyzeLayoutFailed"), {
					description: errorText(lastError),
				});
			} else if (missingPdf > 0 && queued === 0) {
				notifyError(t("papersLibrary.reanalyzeLayoutMissingPdf"));
			}
		},
		[t, vaultPath],
	);

	/** Row press: selection mode toggles, everything else keeps open-on-click. */
	const handleRowClick = useCallback(
		(event: MouseEvent<HTMLTableRowElement>, paper: PaperMetadata) => {
			if (marqueeDidJustDrag()) return;
			if (selectionActive) {
				// Inside selection mode the whole row is the toggle; the checkbox
				// itself stops propagation. Double-click still copies a cell.
				selectRow(paperSelectionKey(paper), { shift: event.shiftKey });
				return;
			}
			if (event.shiftKey || event.metaKey || event.ctrlKey) {
				selectRow(paperSelectionKey(paper), { shift: event.shiftKey });
				return;
			}
			onRowClick(event, paper);
		},
		[marqueeDidJustDrag, onRowClick, selectRow, selectionActive],
	);

	const handleCardClick = useCallback(
		(event: MouseEvent<HTMLElement>, paper: PaperMetadata) => {
			if (cardDrag?.didJustDrag()) return;
			if (selectionActive || event.shiftKey || event.metaKey || event.ctrlKey) {
				selectRow(paperSelectionKey(paper), { shift: event.shiftKey });
			} else {
				openPaperFromRow(paper);
			}
		},
		[cardDrag, openPaperFromRow, selectRow, selectionActive],
	);

	const handleViewChange = (next: LibraryViewMode) => {
		if (next === mode) return;
		setExpanded(undefined);
		if (next === "graph" && selectedCount === 1)
			setGraphSeed(collectSelectedPapers()[0]?.path ?? null);
		clearSelection();
		setMode(next);
		try {
			localStorage.setItem(VIEW_MODE_KEY, next);
		} catch {
			return;
		}
	};

	const handleNavigateFolder = useCallback(
		(path: string | null) => {
			if (!onNavigateFolder) return;
			clearSelection();
			onNavigateFolder(path);
		},
		[clearSelection, onNavigateFolder],
	);

	const handleToggleSelected = useCallback(
		(paper: PaperMetadata, mods: { shift: boolean }) => {
			selectRow(paperSelectionKey(paper), mods);
		},
		[selectRow],
	);

	const handleToggleAll = useCallback(
		(next: boolean) => {
			if (next) selectAll();
			else clearSelection();
		},
		[clearSelection, selectAll],
	);

	/** Hover preview is noise while a marquee drag sweeps across the rows. */
	const handleHoverPaper = useCallback(
		(relPath: string | null) => {
			if (marqueeIsDragging()) return;
			previewPaper(relPath);
		},
		[marqueeIsDragging, previewPaper],
	);

	/** Clicking empty table space drops the selection (like the file tree). */
	const handleScrollAreaClick = useCallback(
		(event: MouseEvent<HTMLDivElement>) => {
			if (marqueeDidJustDrag() || selectedCountRef.current === 0) return;
			const target = event.target as HTMLElement | null;
			if (!target) return;
			if (target.closest("tr[data-index]") || target.closest("thead")) return;
			clearSelection();
		},
		[clearSelection, marqueeDidJustDrag],
	);

	useEffect(() => {
		if (!active || !showCards || !onNavigateFolder) return;
		const onFolderShortcut = (event: KeyboardEvent) => {
			const back = event.key === "ArrowLeft" || event.key === "ArrowUp";
			const forward = event.key === "ArrowRight" || event.key === "ArrowDown";
			if (
				(!back && !forward) ||
				!(event.metaKey || event.ctrlKey) ||
				event.shiftKey ||
				event.altKey ||
				event.isComposing ||
				event.defaultPrevented ||
				allowsNativeSelectAll(event.target) ||
				blockingOverlayOpen()
			)
				return;
			const destination = back
				? parentFolderPath
				: folderHistory.current.forward.at(-1);
			if (back && destination === undefined) return;
			event.preventDefault();
			event.stopPropagation();
			if (!event.repeat && destination !== undefined) {
				handleNavigateFolder(destination);
			}
		};
		document.addEventListener("keydown", onFolderShortcut, true);
		return () =>
			document.removeEventListener("keydown", onFolderShortcut, true);
	}, [
		active,
		handleNavigateFolder,
		onNavigateFolder,
		parentFolderPath,
		showCards,
	]);

	// ⌘A / Delete / Esc on the library surface: kept out of text fields and
	// open menus/dialogs so typing and other shortcuts keep working.
	useEffect(() => {
		if (!active || graphMode) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (blockingOverlayOpen() || marqueeIsDragging()) return;
			const typing = allowsNativeSelectAll(event.target);
			if (
				(event.metaKey || event.ctrlKey) &&
				!event.shiftKey &&
				!event.altKey &&
				event.key.toLowerCase() === "a"
			) {
				if (typing) return;
				event.preventDefault();
				selectAll();
				return;
			}
			if (typing || event.defaultPrevented) return;
			if (event.key === "Escape") {
				if (selectedCountRef.current === 0) return;
				event.preventDefault();
				clearSelection();
				return;
			}
			if (
				(event.key === "Delete" || event.key === "Backspace") &&
				selectedCountRef.current > 0
			) {
				event.preventDefault();
				deleteSelectedItems();
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [
		active,
		graphMode,
		clearSelection,
		deleteSelectedItems,
		marqueeIsDragging,
		selectAll,
	]);

	const initialLoad = Boolean(loading) && papers.length === 0;
	const empty = rows.length === 0 && folders.length === 0;
	const parentDir = libraryDropParentDir(scopePath);
	const graphPapers = useMemo(
		() => (graphMode ? rows.map((r) => r.paper) : []),
		[graphMode, rows],
	);
	// The wand aims at the tree selection; sync it to the folder on screen so
	// the popover opens targeting this folder instead of wherever the tree is.
	const handleAddPaper = useCallback(() => {
		if (vaultPath) setTreeSelectedPath(joinVaultPath(vaultPath, parentDir));
		openMagicWand();
	}, [vaultPath, parentDir]);
	const blankImportDir = useRef(parentDir);
	const captureBlankImportDir = useCallback(() => {
		blankImportDir.current = parentDir;
	}, [parentDir]);
	const ioBusy = useLibraryStore((state) => state.ioBusy);
	const [folderDraft, setFolderDraft] = useState<LibraryFolderDraft | null>(
		null,
	);
	/** Export panel scope while open: folder right-click or selected rows. */
	const [exportDraft, setExportDraft] = useState<"folder" | "selection" | null>(
		null,
	);
	const inExportSubfolder = Boolean(
		scopePath && normalizeLibraryScope(scopePath) !== "papers",
	);
	/** Selected paper paths at the moment the panel opens (scope snapshot). */
	const [exportSelectedPaths, setExportSelectedPaths] = useState<string[]>([]);

	const openExportPanel = useCallback(
		(scope: "folder" | "selection") => {
			if (!vaultPath) return;
			if (scope === "selection") {
				const paths = collectActionPapers()
					.map((p) => p.path)
					.filter((p): p is string => Boolean(p));
				setExportSelectedPaths(paths);
			} else {
				setExportSelectedPaths([]);
			}
			setExportDraft(scope);
		},
		[collectActionPapers, vaultPath],
	);

	/** Locate a preflight issue: close the panel, select and scroll to the row. */
	const locateExportIssue = useCallback(
		(path: string) => {
			setExportDraft(null);
			const index = rows.findIndex((row) => row.paper.path === path);
			const key = index >= 0 ? paperSelectionKey(rows[index].paper) : path;
			prepareContext(key);
			if (index >= 0 && showTable) {
				rowVirtualizer.scrollToIndex(index, { align: "start" });
			}
		},
		[prepareContext, rowVirtualizer, rows, showTable],
	);

	const backgroundItems =
		vaultPath && isTauri() ? (
			<>
				<ContextMenuItem
					onSelect={() =>
						setFolderDraft({
							kind: "create",
							vaultPath,
							parentPath: joinVaultPath(vaultPath, blankImportDir.current),
						})
					}
				>
					<FolderPlus className="size-3.5" />
					{t("fileTree.newFolder")}
				</ContextMenuItem>
				{inExportSubfolder ? (
					<>
						<ContextMenuSeparator />
						<ContextMenuItem
							disabled={Boolean(ioBusy)}
							onSelect={() => openExportPanel("folder")}
						>
							<Download className="size-3.5" />
							{t("papersLibrary.exportFolder")}
						</ContextMenuItem>
					</>
				) : null}
				{canEditMeta ? (
					<>
						<ContextMenuSeparator />
						<ContextMenuItem
							disabled={Boolean(ioBusy)}
							onSelect={() =>
								void importLocalPdf({
									parentDir: blankImportDir.current,
									vaultPath,
								})
							}
						>
							<FileUp className="size-3.5" />
							{t("papersLibrary.importPdf")}
						</ContextMenuItem>
						<ContextMenuItem
							disabled={Boolean(ioBusy)}
							onSelect={() => void libraryImport(blankImportDir.current)}
						>
							<Import className="size-3.5" aria-hidden />
							{t("papersLibrary.import")}
						</ContextMenuItem>
						<ContextMenuItem
							disabled={Boolean(ioBusy)}
							onSelect={() => setAlphaXivOpen(true, blankImportDir.current)}
						>
							<AlphaXivIcon className="size-3.5 shrink-0 text-[#B33131]" />
							{t("alphaxivImport.button")}
						</ContextMenuItem>
						<ContextMenuItem
							disabled={Boolean(ioBusy)}
							onSelect={() => setZoteroOpen(true, blankImportDir.current)}
						>
							<SiZotero className="size-3.5 text-[#CC2936]" />
							{t("zoteroMigrate.button")}
						</ContextMenuItem>
						<ContextMenuItem
							disabled={Boolean(ioBusy)}
							onSelect={() => setZoteroSyncOpen(true)}
						>
							<RefreshCw className="size-3.5" />
							{t("papersLibrary.syncZoteroExisting")}
						</ContextMenuItem>
					</>
				) : null}
			</>
		) : null;
	let body: ReactNode;
	{
		const cards = showCards ? (
			<div
				key={scopePath ?? "root"}
				className={cn(
					"agentero-scroll min-h-0 min-w-0",
					(!empty || initialLoad) && "flex-1",
				)}
				aria-busy={loading || undefined}
			>
				{initialLoad ? (
					<div className="p-5">
						<p className="sr-only" role="status">
							{t("papersLibrary.loading")}
						</p>
						<Skeleton className="aspect-[4/3] w-56 max-w-full rounded-xl" />
					</div>
				) : !empty ? (
					<LibraryCardView
						selectedProperties={cardBackFields.selectedProperties}
						showBacks={showBacks}
						flipSeq={flipSeq}
						folders={folders}
						rows={rows}
						vaultPath={vaultPath}
						visible={visible}
						selectedKeys={selectedKeys}
						progressByPath={progressByPath}
						drag={cardDrag}
						onSelect={selectRow}
						onToggleFinished={canEditMeta ? toggleFinished : undefined}
						onNavigateFolder={handleNavigateFolder}
						onRenameFolder={
							vaultPath && canEditMeta && isTauri()
								? (path, name) =>
										setFolderDraft({ kind: "rename", vaultPath, path, name })
								: undefined
						}
						onDeleteFolder={
							vaultPath && isTauri()
								? (path) => void trashPathsAndNotify([path])
								: undefined
						}
						onPaperClick={handleCardClick}
					/>
				) : null}
			</div>
		) : null;
		const table = (
			// biome-ignore lint/a11y/noStaticElementInteractions: scroll surface; rows and the header own the real controls
			// biome-ignore lint/a11y/useKeyWithClickEvents: Escape clears the selection from the keyboard
			<div
				ref={setScrollEl}
				aria-busy={loading || undefined}
				onPointerDown={onMarqueePointerDown}
				onClick={handleScrollAreaClick}
				className={cn(
					"agentero-scroll-both relative min-w-0",
					empty && !initialLoad ? "h-auto" : "min-h-0 flex-1",
				)}
			>
				{initialLoad ? (
					<p className="sr-only" role="status">
						{t("papersLibrary.loading")}
					</p>
				) : null}
				{/* Fixed weights keep the table stable while content and rows change. */}
				<table
					className="table-fixed border-collapse text-left text-sm"
					style={{
						width: `${columnWidths.reduce((sum, width) => sum + width, 0) + (selectionActive ? SELECTION_COL_REM : 0) + ACTIONS_COL_REM}rem`,
					}}
				>
					<colgroup>
						{selectionActive ? (
							<col style={{ width: `${SELECTION_COL_REM}rem` }} />
						) : null}
						{visibleColumns.map((col, index) => (
							<col
								key={col.key}
								style={{
									width: `${columnWidths[index]}rem`,
								}}
							/>
						))}
						<col style={{ width: `${ACTIONS_COL_REM}rem` }} />
					</colgroup>
					<LibraryTableHeader
						t={t}
						columns={columns}
						visibleColumns={visibleColumns}
						sortKey={sortKey}
						sortDir={sortDir}
						onSort={handleSort}
						compact={headerCompact}
						searchEnabled={Boolean(onQueryChange)}
						inputValue={inputValue}
						onInputChange={onSearchInputChange}
						canSyncPublication={canSyncPublication}
						onSyncPublication={handleSyncPublication}
						canRefreshCitations={canSyncPublication}
						onRefreshCitations={handleRefreshCitations}
						easyScholarRanks={easyScholarRanks}
						onEasyScholarRanksChange={handleEasyScholarRanksChange}
						availableTags={availableTags}
						tagFilterSet={tagFilterSet}
						tagFilterActive={tagFilterActive}
						onToggleTagFilter={toggleTagFilter}
						onClearTagFilter={clearTagFilter}
						readingFilter={readingFilter}
						onReadingFilterChange={setReadingFilter}
						canCustomizeColumns={Boolean(onColumnsChange)}
						onToggleColumn={toggleColumn}
						dateFormat={dateFormat}
						onDateFormatChange={handleDateFormatChange}
						progressShowText={progressShowText}
						onProgressShowTextChange={handleProgressShowTextChange}
						onResetColumns={resetColumns}
						onColumnReorder={handleColumnReorder}
						onColumnResize={resizeColumn}
						vaultPath={vaultPath}
						showSelection={selectionActive}
						allSelected={allSelected}
						someSelected={someSelected}
						onToggleAll={handleToggleAll}
					/>
					{initialLoad ? (
						<tbody aria-hidden="true">
							{LIBRARY_SKELETON_ROW_KEYS.map((key, rowIndex) => (
								<tr key={key} className="border-(--hairline) border-b">
									{selectionActive ? <td className="w-8 min-w-8 p-0" /> : null}
									{visibleColumns.map((col) => (
										<td
											key={col.key}
											className={
												col.key === "progress" && !progressShowText
													? "px-0 py-2.5"
													: "px-3 py-2.5"
											}
										>
											<Skeleton
												className={cn(
													col.key === "progress" && !progressShowText
														? "mx-auto size-4 rounded-full"
														: cn(
																"h-3",
																col.key === "title"
																	? rowIndex % 3 === 0
																		? "w-3/5"
																		: "w-2/3"
																	: "w-12",
															),
												)}
											/>
										</td>
									))}
									<td className="w-9 min-w-9 p-0" />
								</tr>
							))}
						</tbody>
					) : (
						<tbody
							key={reorderKey}
							className="animate-in fade-in-0 duration-150"
						>
							{paddingTop > 0 ? (
								<tr aria-hidden className="pointer-events-none">
									<td
										colSpan={visibleColumns.length + (selectionActive ? 2 : 1)}
										style={{ height: paddingTop }}
									/>
								</tr>
							) : null}
							{virtualRows.map((vr) => {
								const row = rows[vr.index];
								const p = row.paper;
								return (
									<LibraryPaperRow
										key={p.path ?? p.id}
										index={vr.index}
										row={row}
										heat={heatmaps.get(heatmapCacheKey(p))}
										progress={progressByPath.get(p.path ?? "")}
										visibleColumns={visibleColumns}
										ctx={cellCtx}
										showSelection={selectionActive}
										selected={selectedKeys.has(paperSelectionKey(p))}
										onToggleSelected={handleToggleSelected}
										onRowClick={handleRowClick}
										onHoverPaper={handleHoverPaper}
										onLeavePaper={previewPaper.cancel}
										measureRef={rowVirtualizer.measureElement}
									/>
								);
							})}
							{paddingBottom > 0 ? (
								<tr aria-hidden className="pointer-events-none">
									<td
										colSpan={visibleColumns.length + (selectionActive ? 2 : 1)}
										style={{ height: paddingBottom }}
									/>
								</tr>
							) : null}
						</tbody>
					)}
				</table>
				{/* Marquee box: positioned in scroll-content coordinates so it
					    stays glued to the rows while the list auto-scrolls. */}
				<div
					ref={marqueeOverlayRef}
					aria-hidden
					className="pointer-events-none absolute z-(--z-panel) hidden rounded-mark border border-foreground/30 bg-foreground/[0.08]"
				/>
				{!empty && !initialLoad ? (
					<p className="sticky left-0 border-(--hairline) border-t px-3 py-2 text-muted-foreground text-xs tracking-wide">
						{selectedCount > 0
							? t("papersLibrary.selection.countWithTotal", {
									selected: new Intl.NumberFormat(i18n.language).format(
										selectedPaperCount,
									),
									total: new Intl.NumberFormat(i18n.language).format(
										rows.length,
									),
								})
							: t("papersLibrary.count", {
									count: rows.length,
									formatted: new Intl.NumberFormat(i18n.language).format(
										rows.length,
									),
								})}
					</p>
				) : null}
			</div>
		);
		body = (
			<>
				{cards ?? table}
				{dropHint ? (
					<div className="pointer-events-none absolute inset-x-0 bottom-4 z-(--z-header) flex justify-center px-3">
						<div
							role="status"
							className="apple-glass-dock flex min-h-9 min-w-0 max-w-full items-center gap-1.5 rounded-full px-3 py-1 text-popover-foreground text-xs motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-bottom-1 motion-safe:duration-(--motion-duration-fast)"
						>
							<FolderInput
								className="size-3.5 shrink-0 text-foreground"
								aria-hidden
							/>
							<span className="truncate">{dropHint}</span>
						</div>
					</div>
				) : null}
				{/* One bottom slot, after the drop hint. The selection pill stays
				    mounted while the slot is free so it can sink out; an undo
				    entry that takes the slot still swaps at once. */}
				{!dropHint && (selectedCount > 0 || !undoEntry) ? (
					<LibrarySelectionBar
						count={selectedPaperCount}
						itemCount={selectedCount}
						onAddToChat={() => {
							const paths = collectSelectedPaths();
							if (!paths.length) return;
							broadcastAgentAttachContext(paths);
							presentAgentComposer();
						}}
						onMarkRead={
							vaultPath && isTauri() && canEditMeta
								? () => updateSelectedFinished(true)
								: undefined
						}
						onMarkUnread={
							vaultPath && isTauri() && canEditMeta
								? () => updateSelectedFinished(false)
								: undefined
						}
						onExportCitations={
							vaultPath && isTauri() && canEditMeta
								? () => openExportPanel("selection")
								: undefined
						}
						onCopy={canEditMeta ? copySelectedPapers : undefined}
						onMove={canMovePapers ? moveSelectedPapers : undefined}
						onReanalyzeLayout={
							canEditMeta
								? () => {
										const selected = collectActionPapers();
										if (!selected.length) return;
										void reanalyzePapersLayout(selected);
										clearSelection();
									}
								: undefined
						}
						onDelete={deleteSelectedItems}
						onClear={clearSelection}
					/>
				) : null}
				{!dropHint && selectedCount === 0 && undoEntry ? (
					<LibraryUndoBar />
				) : null}
				<LibraryCopyDialog
					open={copyPapers !== null}
					papers={copyPapers ?? []}
					vaultPath={vaultPath}
					onOpenChange={(next) => {
						if (!next) setCopyPapers(null);
					}}
					onConfirm={confirmCopy}
				/>
				<LibraryCopyDialog
					open={movePapers !== null}
					papers={movePapers ?? []}
					vaultPath={vaultPath}
					mode="move"
					onOpenChange={(next) => {
						if (!next) setMovePapers(null);
					}}
					onConfirm={confirmMove}
				/>
				{empty && !initialLoad ? (
					<EmptyState
						className="min-h-0 flex-1"
						title={
							filtering
								? t("papersLibrary.noMatch")
								: t("papersLibrary.emptyTitle")
						}
						description={filtering ? undefined : t("papersLibrary.emptyHint")}
						action={
							!filtering && (vaultPath || onRescan) ? (
								<div className="flex items-center gap-2">
									{vaultPath ? (
										<Button type="button" size="sm" onClick={handleAddPaper}>
											<WandSparkles className="size-3.5" aria-hidden />
											{t("papersLibrary.addPaper")}
										</Button>
									) : null}
									{onRescan ? (
										<Button
											type="button"
											variant="outline"
											size="sm"
											disabled={rescanning}
											onClick={onRescan}
										>
											<RefreshCw
												className={cn("size-3.5", rescanning && "animate-spin")}
												aria-hidden
											/>
											{t("papersLibrary.rescan")}
										</Button>
									) : null}
								</div>
							) : undefined
						}
					/>
				) : null}
			</>
		);
	}

	return (
		<LibraryPdfDropSurface
			scopePath={showCards ? (scopePath ?? "papers") : scopePath}
			className={className}
		>
			<LibraryViewToolbar
				mode={mode}
				onModeChange={handleViewChange}
				crumbs={crumbs}
				onNavigateFolder={handleNavigateFolder}
				drag={cardDrag}
			>
				{canEditMeta && !graphMode ? (
					<LibraryResourceFilter
						filters={resourceFilter}
						onChange={setResourceFilter}
						reading={readingFilter}
						onReadingChange={setReadingFilter}
						rows={rows}
						onRepair={(papers) => void reanalyzePapersLayout(papers, true)}
					/>
				) : null}
				{showCards && cardBackFields.hasAvailable ? (
					<CardFieldsConfigurator fields={cardBackFields} />
				) : null}
				{showCards && cardBackFields.enabled && rows.length > 0 ? (
					<Button
						type="button"
						variant="ghost"
						size="xs"
						title={flipLabel}
						aria-pressed={showBacks}
						aria-label={flipLabel}
						className={cn(
							"gap-1.5",
							showBacks
								? "bg-accent/70 text-foreground hover:bg-accent"
								: "text-muted-foreground",
						)}
						onClick={() => {
							setShowBacks((v) => !v);
							setFlipSeq((s) => s + 1);
						}}
					>
						<Layers aria-hidden className="size-3.5" />
						<span>{flipLabel}</span>
					</Button>
				) : null}
				{!showTable && (availableTags.length > 0 || tagFilterActive) ? (
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button
								type="button"
								variant="ghost"
								size="icon-sm"
								aria-label={t("papersLibrary.filterTags")}
								title={t("papersLibrary.filterTags")}
								className={
									tagFilterActive
										? "bg-accent text-accent-foreground"
										: "text-muted-foreground"
								}
							>
								<ListFilter aria-hidden />
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent
							align="end"
							className="max-h-64 overflow-y-auto"
						>
							{availableTags.map((tag) => (
								<DropdownMenuItem
									key={tag.name}
									role="menuitemcheckbox"
									aria-checked={tagFilterSet.has(tag.name)}
									onSelect={(event) => {
										event.preventDefault();
										toggleTagFilter(tag.name);
									}}
								>
									<Check
										className={cn(!tagFilterSet.has(tag.name) && "invisible")}
										aria-hidden
									/>
									{tag.name}
								</DropdownMenuItem>
							))}
							{tagFilterActive ? (
								<>
									<DropdownMenuSeparator />
									<DropdownMenuItem onSelect={clearTagFilter}>
										{t("papersLibrary.clearTagFilter")}
									</DropdownMenuItem>
								</>
							) : null}
						</DropdownMenuContent>
					</DropdownMenu>
				) : null}
			</LibraryViewToolbar>
			{graphMode ? (
				<PaperGraph
					key={JSON.stringify([vaultPath, graphRevision])}
					request={expanded}
					vault={vaultPath}
					visible={visible}
					papers={graphPapers}
					seed={graphSeed}
					canCompare={canEditMeta}
					filtered={!!scopePath || filtering}
					onOpen={openPaperFromRow}
					parentDir={parentDir}
				/>
			) : (
				<LibraryRowMenu
					rows={rows}
					vaultPath={vaultPath}
					canEditMeta={canEditMeta}
					selectedKeys={selectedKeys}
					onOpenPaper={openPaperFromRow}
					onRefreshMetadata={handleRefreshPaperMetadata}
					onCopyCitation={
						vaultPath && isTauri()
							? (paper, format) => {
									void copyPaperCitation(paper, format);
								}
							: undefined
					}
					onReanalyzeLayout={
						canEditMeta
							? (papers) => {
									void reanalyzePapersLayout(papers);
								}
							: undefined
					}
					onAddToChat={addPapersToChat}
					onCopyPapers={openCopyDialog}
					onMovePapers={canMovePapers ? openMoveDialog : undefined}
					onDeletePapers={deletePapers}
					onClearSelection={clearSelection}
					onPrepareContext={prepareContext}
					backgroundItems={backgroundItems}
					onBlankMenu={captureBlankImportDir}
					t={t}
				>
					<div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
						{body}
					</div>
				</LibraryRowMenu>
			)}
			{active && folderDraft && folderDraft.vaultPath === vaultPath ? (
				<LibraryFolderNameDialog
					draft={folderDraft}
					onClose={() => setFolderDraft(null)}
				/>
			) : null}
			{active && exportDraft && vaultPath ? (
				<PaperExportDialog
					open={Boolean(exportDraft)}
					onOpenChange={(next) => {
						if (!next) {
							setExportDraft(null);
							setExportSelectedPaths([]);
						}
					}}
					vaultPath={vaultPath}
					folderPath={scopePath}
					selectedPaths={exportSelectedPaths}
					papers={papers}
					onLocate={locateExportIssue}
					onSave={({ selection, format, style }) => {
						void libraryExportSelection({
							vaultPath,
							selection,
							format,
							style: style ?? undefined,
						});
					}}
				/>
			) : null}
		</LibraryPdfDropSurface>
	);
}
