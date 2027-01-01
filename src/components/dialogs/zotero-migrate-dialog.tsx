import { useVirtualizer } from "@tanstack/react-virtual";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
	BookOpen,
	ChevronDown,
	CircleCheck,
	FolderOpen,
	Import,
	LoaderCircle,
	Search,
	TriangleAlert,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	chooseZoteroFolder,
	loadStoredOpts,
	Toggle,
	useZoteroDirDetect,
} from "@/components/dialogs/zotero-dialog-shared";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
	Dialog,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
	InputGroup,
	InputGroupAddon,
	InputGroupInput,
} from "@/components/ui/input-group";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { useOverlayRegistration } from "@/hooks/use-overlay-registration";
import { useUiScale } from "@/hooks/use-ui-scale";
import i18n from "@/i18n";
import { errorText } from "@/lib/core/error";
import { scheduleSilentCitationBackfillAllMissing } from "@/lib/paper/citation-backfill";
import {
	discoverZoteroDirs,
	isSqliteMissingError,
	migrateZotero,
	scanZotero,
	suggestZoteroParentDir,
	type ZoteroMigrateResult,
	type ZoteroScan,
} from "@/lib/paper/import/zotero-migrate";
import { writeJsonStorage } from "@/lib/platform/storage";
import {
	LEGACY_STORAGE_KEYS,
	STORAGE_KEYS,
} from "@/lib/platform/storage-registry";
import { ensureVault } from "@/lib/vault";

type FolderScope = number | "all";

/** Remembered import options (localStorage). */
const OPTS_KEY = STORAGE_KEYS.zoteroMigrateOpts;
const LEGACY_OPTS_KEY = LEGACY_STORAGE_KEYS.zoteroMigrateOpts;
type SavedOpts = {
	copyPdfs: boolean;
	preserveCollections: boolean;
	migrateNotes: boolean;
	migrateAnnotations: boolean;
	parentDir: string;
};
const DEFAULT_OPTS: SavedOpts = {
	copyPdfs: true,
	// Preserve the Zotero collection tree by default; users can still opt out
	// and the remembered preference takes precedence on subsequent migrations.
	preserveCollections: true,
	migrateNotes: true,
	migrateAnnotations: true,
	parentDir: "papers",
};

/** Item types that read as ordinary papers; anything else gets a type badge
 * in the picker so non-reference entries (webpage, …) stand out. */
const STANDARD_ITEM_TYPES = new Set([
	"journalArticle",
	"preprint",
	"conferencePaper",
	"thesis",
	"book",
	"bookSection",
	"report",
	"document",
]);
function saveOpts(o: SavedOpts) {
	writeJsonStorage(OPTS_KEY, o);
}

/** "View import tutorial" target: the "Migrate from Zotero" section of the docs site. */
const IMPORT_TUTORIAL_URL =
	"https://docs.agentero.app/usage/import-papers/zotero/";
function openTutorial() {
	void openUrl(IMPORT_TUTORIAL_URL).catch(() => {
		window.open(IMPORT_TUTORIAL_URL, "_blank");
	});
}

/**
 * One-click Zotero migration: auto-detect the library, pick the
 * exact papers (search + folder filter + per-item), choose options, then migrate
 * with a live progress bar and a result summary. Options are remembered.
 */
export function ZoteroMigrateDialog({
	open,
	onOpenChange,
	vaultPath,
	initialParentDir = null,
	onDone,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	vaultPath: string | null;
	/** Folder captured with this open. Null keeps the remembered folder. */
	initialParentDir?: string | null;
	onDone: () => void;
}) {
	const { t } = useTranslation(["sidebar", "app"]);
	const saved = useMemo(
		() => loadStoredOpts(OPTS_KEY, DEFAULT_OPTS, LEGACY_OPTS_KEY),
		[],
	);
	const [dir, setDir] = useState<string | null>(null);
	const [scan, setScan] = useState<ZoteroScan | null>(null);
	const [scanning, setScanning] = useState(false);
	const [suggestedDir, setSuggestedDir] = useState<string | null>(null);
	const [copyPdfs, setCopyPdfs] = useState(saved.copyPdfs);
	const [preserveCollections, setPreserveCollections] = useState(
		saved.preserveCollections,
	);
	const [migrateNotes, setMigrateNotes] = useState(saved.migrateNotes);
	const [migrateAnnotations, setMigrateAnnotations] = useState(
		saved.migrateAnnotations,
	);
	const [parentDir, setParentDir] = useState(saved.parentDir);
	const [appliedOpen, setAppliedOpen] = useState(open);
	const [selections, setSelections] = useState<Map<FolderScope, Set<number>>>(
		() => new Map(),
	);
	const [query, setQuery] = useState("");
	const [collFilter, setCollFilter] = useState<FolderScope>("all");
	const [progress, setProgress] = useState<{
		current: number;
		total: number;
	} | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [result, setResult] = useState<ZoteroMigrateResult | null>(null);
	const [showFailures, setShowFailures] = useState(false);
	if (open !== appliedOpen) {
		setAppliedOpen(open);
		if (open) {
			const remembered = loadStoredOpts(
				OPTS_KEY,
				DEFAULT_OPTS,
				LEGACY_OPTS_KEY,
			).parentDir;
			const captured = initialParentDir?.trim();
			setParentDir(captured || remembered.trim() || "papers");
		}
	}

	useOverlayRegistration("zotero-migrate", open, () => onOpenChange(false));

	const resetSelection = () => {
		setSelections(new Map());
		setQuery("");
		setCollFilter("all");
	};

	const reset = () => {
		setDir(null);
		setScan(null);
		resetSelection();
		setProgress(null);
		setScanning(false);
		setSuggestedDir(null);
		setError(null);
		setBusy(false);
		setResult(null);
	};

	const handleOpenChange = (next: boolean) => {
		if (!next && !busy) {
			reset();
			// Closing after Vault creation must clear the initial tree loading state.
			onDone();
		}
		onOpenChange(next);
	};

	const applyScan = (picked: string, r: ZoteroScan) => {
		setDir(picked);
		setScan(r);
		resetSelection();
	};

	const scanDir = async (picked: string) => {
		setDir(picked);
		setScan(null);
		setSuggestedDir(null);
		setScanning(true);
		try {
			applyScan(picked, await scanZotero(picked));
		} catch (e) {
			if (isSqliteMissingError(e)) {
				// Common wrong pick (e.g. storage/): the parent is the data dir.
				const parent = await suggestZoteroParentDir(picked);
				if (parent) setSuggestedDir(parent);
				else setError(t("sidebar:zoteroMigrate.sqliteMissing"));
			} else {
				setError(errorText(e));
			}
		} finally {
			setScanning(false);
		}
	};

	const chooseFolder = () =>
		chooseZoteroFolder(setError, (picked) => scanDir(picked));

	// On open, try the default ~/Zotero folder so most users skip browsing.
	const detecting = useZoteroDirDetect(open, dir, {
		detect: async (isCancelled) => {
			for (const candidate of await discoverZoteroDirs()) {
				const r = await scanZotero(candidate);
				if (!isCancelled() && r.valid && r.itemCount > 0) {
					applyScan(candidate, r);
					break;
				}
			}
		},
	});

	const collectionItems = useMemo(
		() => (scan ? indexCollectionItems(scan) : null),
		[scan],
	);

	// Each folder (including "all") has its own selection. Untouched folders
	// start fully checked without allocating an ID set for every collection.
	const folderItems = useMemo(() => {
		if (!scan) return [];
		return collFilter === "all"
			? scan.items
			: (collectionItems?.byId.get(collFilter) ?? []);
	}, [scan, collFilter, collectionItems]);
	const ambiguousFolder =
		collFilter !== "all" && collectionItems?.ambiguousIds.has(collFilter);
	const selectedItems = useMemo(
		() => selections.get(collFilter) ?? new Set(folderItems.map((it) => it.id)),
		[selections, collFilter, folderItems],
	);
	// Title search narrows the list and bulk actions, not the migration scope.
	const search = query.trim().toLowerCase();
	const filtered = useMemo(
		() =>
			search
				? folderItems.filter((it) => it.title.toLowerCase().includes(search))
				: folderItems,
		[folderItems, search],
	);
	// A paper unit has one physical folder. Count the entries that would be
	// visible in more than one Zotero collection so the user can make an
	// informed choice before recreating the collection tree as folders.
	const multiCollectionCount = useMemo(
		() =>
			folderItems.filter(
				(item) => item.itemType !== "note" && item.collections.length > 1,
			).length,
		[folderItems],
	);

	const allFilteredSelected =
		filtered.length > 0 &&
		(selectedItems.size === folderItems.length ||
			(selectedItems.size >= filtered.length &&
				filtered.every((it) => selectedItems.has(it.id))));
	const setSelectedItems = (next: Set<number>) =>
		setSelections((prev) => new Map(prev).set(collFilter, next));
	const toggleItem = (id: number) => {
		const next = new Set(selectedItems);
		if (!next.delete(id)) next.add(id);
		setSelectedItems(next);
	};
	const toggleFiltered = () => {
		if (filtered.length === folderItems.length) {
			setSelectedItems(
				new Set(allFilteredSelected ? [] : filtered.map((it) => it.id)),
			);
			return;
		}
		const next = new Set(selectedItems);
		for (const it of filtered) {
			if (allFilteredSelected) next.delete(it.id);
			else next.add(it.id);
		}
		setSelectedItems(next);
	};

	const migrateDisabled =
		busy || !scan || !dir || !vaultPath || selectedItems.size === 0;
	const handleMigrate = async () => {
		if (migrateDisabled) return;
		saveOpts({
			copyPdfs,
			preserveCollections,
			migrateNotes,
			migrateAnnotations,
			parentDir,
		});
		setBusy(true);
		setError(null);
		setProgress({ current: 0, total: selectedItems.size });
		try {
			// Ensure onboarding tutorial notes exist before migration
			// (new vaults already have them; existing vaults may be missing them).
			try {
				await ensureVault(vaultPath, i18n.language);
			} catch {
				// Best-effort: do not block Zotero migration if ensure fails.
			}
			const res = await migrateZotero({
				vaultPath,
				zoteroDir: dir,
				parentDir: parentDir.trim() || "papers",
				copyPdfs,
				preserveCollections,
				migrateNotes,
				migrateAnnotations,
				includeItems:
					collFilter === "all" && selectedItems.size === scan.items.length
						? undefined
						: Array.from(selectedItems),
				// Multi-folder items land inside the folder being imported,
				// not in some deeper unrelated branch.
				preferCollection:
					typeof collFilter === "number" && collFilter !== 0
						? collFilter
						: undefined,
				onProgress: (current, total) => {
					setProgress({ current, total });
				},
			});
			onDone();
			if (res.imported > 0) {
				scheduleSilentCitationBackfillAllMissing(vaultPath);
			}
			setResult(res);
			setBusy(false);
		} catch (e) {
			setError(errorText(e));
			setBusy(false);
		}
	};

	return (
		<Dialog open={open} onOpenChange={handleOpenChange}>
			<DialogContent
				className="flex max-h-[85vh] flex-col sm:max-w-2xl"
				aria-describedby={undefined}
			>
				<DialogHeader>
					<DialogTitle>{t("sidebar:zoteroMigrate.title")}</DialogTitle>
				</DialogHeader>

				<div className="min-h-0 flex-1 overflow-y-auto pr-0.5">
					{result ? (
						<div className="space-y-3 py-1">
							<div className="flex items-center gap-2 font-medium text-sm">
								<CircleCheck className="size-5 text-success" />
								{t("sidebar:zoteroMigrate.summaryTitle")}
							</div>
							<ul className="space-y-1 text-muted-foreground text-sm">
								<li>
									{t("sidebar:zoteroMigrate.summaryImported", {
										count: result.imported,
									})}
								</li>
								{result.notesAdded > 0 ? (
									<li>
										{t("sidebar:zoteroMigrate.summaryNotes", {
											count: result.notesAdded,
										})}
									</li>
								) : null}
								{result.standaloneNotes > 0 ? (
									<li>
										{t("sidebar:zoteroMigrate.summaryStandaloneNotes", {
											count: result.standaloneNotes,
										})}
									</li>
								) : null}
								{result.relocated > 0 ? (
									<li>
										{t("sidebar:zoteroMigrate.summaryRelocated", {
											count: result.relocated,
										})}
									</li>
								) : null}
								{result.copiedPdfs > 0 ? (
									<li>
										{t("sidebar:zoteroMigrate.summaryPdfs", {
											count: result.copiedPdfs,
										})}
									</li>
								) : null}
								{result.pruned > 0 ? (
									<li>
										{t("sidebar:zoteroMigrate.summaryPruned", {
											count: result.pruned,
										})}
									</li>
								) : null}
								{result.unprocessed > 0 ? (
									<li>
										{t("sidebar:zoteroMigrate.summaryUnprocessed", {
											count: result.unprocessed,
										})}
									</li>
								) : null}
								{result.skipped > 0 ? (
									<li>
										{t("sidebar:zoteroMigrate.summarySkipped", {
											count: result.skipped,
										})}
									</li>
								) : null}
								{result.ignoredUnsupported > 0 ? (
									<li>
										{t("sidebar:zoteroMigrate.summaryIgnoredUnsupported", {
											count: result.ignoredUnsupported,
										})}
									</li>
								) : null}
								{result.mergedDuplicates > 0 ? (
									<li>
										{t("sidebar:zoteroMigrate.summaryDuplicates", {
											count: result.mergedDuplicates,
										})}
									</li>
								) : null}
								{result.failures.length > 0 ? (
									<li className="text-destructive">
										<Collapsible
											open={showFailures}
											onOpenChange={setShowFailures}
										>
											<CollapsibleTrigger asChild>
												<button
													type="button"
													className="inline-flex items-center gap-1 underline-offset-2 hover:underline"
												>
													{t("sidebar:zoteroMigrate.summaryErrors", {
														count: result.failures.length,
													})}
													<ChevronDown
														className={
															showFailures
																? "size-3.5 rotate-180 transition-transform"
																: "size-3.5 transition-transform"
														}
													/>
												</button>
											</CollapsibleTrigger>
											<CollapsibleContent asChild>
												<ul className="mt-1 max-h-56 space-y-1.5 overflow-y-auto pr-1">
													{result.failures.map((failure) => (
														<li
															key={`${failure.itemId}-${failure.message}`}
															className="text-muted-foreground text-xs"
														>
															<span className="text-foreground">
																{failure.title ||
																	failure.doi ||
																	String(failure.itemId)}
															</span>
															{failure.doi && failure.title ? (
																<span className="ml-1 font-mono text-caption">
																	{failure.doi}
																</span>
															) : null}
															<span className="block">{failure.message}</span>
														</li>
													))}
												</ul>
											</CollapsibleContent>
										</Collapsible>
									</li>
								) : null}
							</ul>
						</div>
					) : (
						<div className="space-y-4">
							<p className="text-muted-foreground text-xs">
								{t("sidebar:zoteroMigrate.stepsHint")}
							</p>
							<div className="space-y-1.5">
								<Button
									type="button"
									variant="outline"
									className="w-full justify-start gap-2"
									onClick={() => void chooseFolder()}
									disabled={busy || detecting}
								>
									<FolderOpen className="size-4 shrink-0" />
									<span className="truncate">
										{dir ?? t("sidebar:zoteroMigrate.chooseFolder")}
									</span>
								</Button>
							</div>

							{scanning || detecting ? (
								<p className="flex items-center gap-2 text-muted-foreground text-sm">
									<LoaderCircle className="size-3.5 animate-spin" />
									{detecting
										? t("sidebar:zoteroMigrate.detecting")
										: t("sidebar:zoteroMigrate.scanning")}
								</p>
							) : null}

							{suggestedDir && !scanning ? (
								<div className="flex items-center gap-2 rounded-lg border border-warning-border bg-warning-surface px-3 py-2 text-sm">
									<TriangleAlert className="size-4 shrink-0 text-warning" />
									<span
										className="min-w-0 flex-1 truncate text-muted-foreground"
										title={suggestedDir}
									>
										{t("sidebar:zoteroMigrate.parentFound")}
									</span>
									<Button
										type="button"
										variant="outline"
										size="sm"
										className="h-7 shrink-0 px-2 text-xs"
										disabled={busy}
										onClick={() => void scanDir(suggestedDir)}
									>
										{t("sidebar:zoteroMigrate.useParent")}
									</Button>
								</div>
							) : null}

							{scan ? (
								<>
									<div className="grid grid-cols-2 gap-3">
										<div className="space-y-1.5">
											<Label htmlFor="zotero-parent" className="text-xs">
												{t("sidebar:zoteroMigrate.targetFolder")}
											</Label>
											<Input
												id="zotero-parent"
												value={parentDir}
												onChange={(e) => setParentDir(e.target.value)}
												disabled={busy}
											/>
										</div>
									</div>

									<div className="grid grid-cols-2 gap-x-3 gap-y-2">
										<Toggle
											id="zotero-copy-pdfs"
											checked={copyPdfs}
											onChange={setCopyPdfs}
											disabled={busy}
											label={t("sidebar:zoteroMigrate.copyPdfs")}
										/>
										<Toggle
											id="zotero-collections"
											checked={preserveCollections}
											onChange={setPreserveCollections}
											disabled={busy}
											label={t("sidebar:zoteroMigrate.preserveCollections")}
										/>
										<Toggle
											id="zotero-notes"
											checked={migrateNotes}
											onChange={setMigrateNotes}
											disabled={busy}
											label={t("sidebar:zoteroMigrate.migrateNotes")}
										/>
										<Toggle
											id="zotero-annotations"
											checked={migrateAnnotations}
											onChange={setMigrateAnnotations}
											disabled={busy}
											label={t("sidebar:zoteroMigrate.migrateAnnotations")}
										/>
									</div>

									{preserveCollections && multiCollectionCount > 0 ? (
										<div className="rounded-lg border border-warning-border bg-warning-surface px-3 py-2 text-warning-ink text-xs">
											{t("sidebar:zoteroMigrate.multiCollectionWarning", {
												count: multiCollectionCount,
											})}
										</div>
									) : null}

									<div className="space-y-1.5">
										<div className="flex items-center justify-between">
											<Label className="text-xs">
												{t("sidebar:zoteroMigrate.papers")}
											</Label>
											<div className="flex items-center gap-2">
												<span className="text-muted-foreground text-xs tabular-nums">
													{t("sidebar:zoteroMigrate.selectedCount", {
														sel: selectedItems.size,
														total: folderItems.length,
													})}
												</span>
												<button
													type="button"
													className="text-muted-foreground text-xs hover:text-foreground"
													onClick={toggleFiltered}
													disabled={busy || filtered.length === 0}
												>
													{allFilteredSelected
														? t("sidebar:zoteroMigrate.selectNone")
														: t("sidebar:zoteroMigrate.selectAll")}
												</button>
											</div>
										</div>
										<div className="flex gap-2">
											<InputGroup className="flex-1 border-(--hairline) bg-card shadow-xs">
												<InputGroupAddon className="pl-2.5">
													<Search className="size-3.5" aria-hidden />
												</InputGroupAddon>
												<InputGroupInput
													value={query}
													onChange={(e) => setQuery(e.target.value)}
													placeholder={t(
														"sidebar:zoteroMigrate.searchPlaceholder",
													)}
													aria-label={t(
														"sidebar:zoteroMigrate.searchPlaceholder",
													)}
													disabled={busy}
												/>
											</InputGroup>
											{scan.collections.length > 0 ? (
												<Select
													value={String(collFilter)}
													onValueChange={(v) =>
														setCollFilter(v === "all" ? "all" : Number(v))
													}
													disabled={busy}
												>
													<SelectTrigger className="w-56 shrink-0">
														<SelectValue />
													</SelectTrigger>
													<SelectContent>
														<SelectItem value="all">
															{t("sidebar:zoteroMigrate.allFolders")}
														</SelectItem>
														{scan.collections.map((c) => {
															const depth = c.path
																? c.path.split("/").length - 1
																: 0;
															const leaf = c.path
																? (c.path.split("/").pop() ?? c.path)
																: t("sidebar:zoteroMigrate.unfiled");
															const count =
																collectionItems?.byId.get(c.id)?.length ??
																c.itemCount;
															return (
																<SelectItem key={c.id} value={String(c.id)}>
																	<span
																		className="inline-block"
																		style={{ paddingLeft: `${depth * 12}px` }}
																	>
																		{depth > 0 ? "└ " : ""}
																		{leaf}
																		{collectionItems?.ambiguousIds.has(c.id)
																			? ` #${c.id}`
																			: ""}{" "}
																		({count})
																	</span>
																</SelectItem>
															);
														})}
													</SelectContent>
												</Select>
											) : null}
										</div>
										{ambiguousFolder ? (
											<p role="status" className="text-warning-ink text-xs">
												{t("sidebar:zoteroMigrate.ambiguousFolderHint")}
											</p>
										) : null}
										{search || (collFilter !== "all" && !ambiguousFolder) ? (
											<p className="text-muted-foreground text-xs">
												{search
													? t("sidebar:zoteroMigrate.searchFilterHint")
													: t("sidebar:zoteroMigrate.folderFilterHint")}
											</p>
										) : null}
										{/* A new filter starts at the top, even after a deep scroll. */}
										<ZoteroItemList
											key={`${collFilter}:${query}`}
											items={filtered}
											selectedItems={selectedItems}
											onToggle={toggleItem}
											disabled={busy}
										/>
									</div>

									{busy && progress ? (
										<div className="space-y-1.5">
											<Progress
												value={
													progress.total
														? Math.round(
																(progress.current / progress.total) * 100,
															)
														: 0
												}
											/>
											<p className="text-center text-muted-foreground text-xs tabular-nums">
												{t("sidebar:zoteroMigrate.progressLabel", {
													current: progress.current,
													total: progress.total,
												})}
											</p>
										</div>
									) : null}
								</>
							) : null}

							{error ? (
								<p className="text-destructive text-xs">{error}</p>
							) : null}
						</div>
					)}
				</div>

				<DialogFooter className="sm:justify-between">
					<Button
						type="button"
						variant="link"
						className="h-auto gap-1.5 px-0 text-muted-foreground text-xs"
						onClick={openTutorial}
					>
						<BookOpen className="size-3.5" />
						{t("sidebar:zoteroMigrate.tutorial")}
					</Button>
					<div className="flex gap-2">
						{result ? (
							<Button type="button" onClick={() => handleOpenChange(false)}>
								{t("sidebar:zoteroMigrate.done")}
							</Button>
						) : (
							<>
								<Button
									type="button"
									variant="ghost"
									onClick={() => handleOpenChange(false)}
								>
									{t("sidebar:zoteroMigrate.cancel")}
								</Button>
								<Button
									type="button"
									className="gap-1.5"
									onClick={() => void handleMigrate()}
									disabled={migrateDisabled}
								>
									{busy ? (
										<LoaderCircle className="size-3.5 animate-spin" />
									) : (
										<Import className="size-3.5" />
									)}
									{t("sidebar:zoteroMigrate.migrate")}
								</Button>
							</>
						)}
					</div>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

/** The scan gives us IDs for direct membership, but only paths for
 * ancestry. A sanitized path can represent two distinct collections. */
function indexCollectionItems(scan: ZoteroScan) {
	const byId = new Map<number, ZoteroScan["items"]>();
	const paths = new Map<number, string>();
	const unique = new Map<string, number | null>();
	const ambiguousIds = new Set<number>();
	for (const { id, path } of scan.collections) {
		byId.set(id, []);
		paths.set(id, path);
		const previous = unique.get(path);
		if (previous !== undefined) {
			if (previous !== null) ambiguousIds.add(previous);
			ambiguousIds.add(id);
			unique.set(path, null);
		} else {
			unique.set(path, id);
		}
	}

	const seen = new Set<number>();
	for (const item of scan.items) {
		if (item.collections.length === 0) {
			byId.get(0)?.push(item);
			continue;
		}
		seen.clear();
		for (const id of item.collections) {
			if (seen.has(id)) continue;
			seen.add(id);
			byId.get(id)?.push(item);
			let path = paths.get(id);
			while (path?.includes("/")) {
				path = path.slice(0, path.lastIndexOf("/"));
				const parent = unique.get(path);
				if (parent == null) continue;
				if (seen.has(parent)) break;
				seen.add(parent);
				byId.get(parent)?.push(item);
			}
		}
	}
	return { byId, ambiguousIds };
}

/** Keep scrolling local: the dialog owns selection, including offscreen items. */
function ZoteroItemList({
	items,
	selectedItems,
	onToggle,
	disabled,
}: {
	items: ZoteroScan["items"];
	selectedItems: ReadonlySet<number>;
	onToggle: (id: number) => void;
	disabled: boolean;
}) {
	const scrollRef = useRef<HTMLDivElement>(null);
	const uiScale = useUiScale();
	const rows = useVirtualizer({
		count: items.length,
		getScrollElement: () => scrollRef.current,
		estimateSize: () => Math.round(28 * uiScale),
		paddingStart: 6 * uiScale,
		paddingEnd: 6 * uiScale,
		overscan: 8,
	});

	return (
		<div
			ref={scrollRef}
			className="agentero-scroll h-56 rounded-md border px-1.5"
		>
			<ul className="relative" style={{ height: rows.getTotalSize() }}>
				{rows.getVirtualItems().map((row) => {
					const it = items[row.index];
					return (
						<li
							key={it.id}
							aria-posinset={row.index + 1}
							aria-setsize={items.length}
							className="absolute top-0 left-0 flex w-full items-center gap-2 rounded px-1.5 hover:bg-accent"
							style={{
								height: row.size,
								transform: `translateY(${row.start}px)`,
							}}
						>
							<Checkbox
								id={`zitem-${it.id}`}
								checked={selectedItems.has(it.id)}
								onCheckedChange={() => onToggle(it.id)}
								disabled={disabled}
							/>
							<label
								htmlFor={`zitem-${it.id}`}
								className="min-w-0 flex-1 cursor-pointer truncate text-sm"
							>
								{it.title}
								{it.year ? ` (${it.year})` : ""}
							</label>
							{it.itemType && !STANDARD_ITEM_TYPES.has(it.itemType) ? (
								<span className="shrink-0 rounded bg-muted px-1 text-caption text-muted-foreground">
									{it.itemType}
								</span>
							) : null}
							{it.hasPdf ? (
								<span className="shrink-0 rounded bg-muted px-1 text-caption text-muted-foreground uppercase">
									pdf
								</span>
							) : null}
						</li>
					);
				})}
			</ul>
		</div>
	);
}
