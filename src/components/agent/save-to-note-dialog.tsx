/**
 * Unified "Save to Vault Note" dialog using native Agentero dialog chrome,
 * the shared SegmentedControl, and Vault note/folder filtering.
 */

import {
	Check,
	FilePlus2,
	FileText,
	Folder,
	LoaderCircle,
	Search,
	X,
} from "lucide-react";
import {
	type KeyboardEvent,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { SegmentedControl } from "@/components/shared/segmented-control";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
	Dialog,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { useLibraryStore, useVaultStore } from "@/hooks/use-app-stores";
import { useOverlayRegistration } from "@/hooks/use-overlay-registration";
import {
	buildNoteFileName,
	defaultNoteFolder,
	filterAndRankNotes,
	filterAppendableNotes,
	filterNoteFolders,
	normalizeNoteFileName,
	resolveNewNoteRelPath,
	saveMarkdownToVaultNote,
} from "@/lib/agent/transcript-markdown";
import { cn } from "@/lib/core/utils";
import { notifyError } from "@/lib/platform/notify";

const ROOT_FOLDER_VALUE = "__vault_root__";
const MAX_VISIBLE_NOTES = 100;

export type SaveToNoteDialogProps = {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Default human-readable title (used for filename and append heading). */
	defaultTitle: string;
	/** Markdown body to save (or function called with `{ includeReasoning }`). */
	content: string | ((opts: { includeReasoning: boolean }) => string);
	/** Show the "Include reasoning" checkbox (true for chat transcripts). */
	showReasoningOption?: boolean;
	/** Vault root override (defaults to active Vault store). */
	vaultPath?: string | null;
	/** Optional callback to open the saved note in workspace. */
	onOpenSavedNote?: (absPath: string) => void;
};

type NoteDisplayMeta = {
	label: string;
	sublabel: string | null;
};

function formatNoteDisplay(
	relPath: string,
	paperTitlesByDir: ReadonlyMap<string, string>,
): NoteDisplayMeta {
	const slash = relPath.lastIndexOf("/");
	const dir = slash >= 0 ? relPath.slice(0, slash) : "";
	const file = slash >= 0 ? relPath.slice(slash + 1) : relPath;
	const stem = file.replace(/\.(?:md|mdx|markdown)$/i, "") || file;

	if (
		dir.toLowerCase().startsWith("papers/") &&
		file.toLowerCase() === "notes.md"
	) {
		const paperTitle = paperTitlesByDir.get(dir);
		if (paperTitle) {
			return { label: paperTitle, sublabel: relPath };
		}
		const folderName = dir.slice(dir.lastIndexOf("/") + 1);
		return {
			label: folderName ? `${folderName} · ${file}` : file,
			sublabel: dir || null,
		};
	}

	return {
		label: stem,
		sublabel: dir || null,
	};
}

export function SaveToNoteDialog({
	open,
	onOpenChange,
	defaultTitle,
	content,
	showReasoningOption = false,
	vaultPath: vaultPathProp,
	onOpenSavedNote,
}: SaveToNoteDialogProps) {
	const { t } = useTranslation("agent");
	const storeVaultPath = useVaultStore((s) => s.vaultPath);
	const vaultMdFiles = useVaultStore((s) => s.vaultMdFiles);
	const vaultDirPaths = useVaultStore((s) => s.vaultDirPaths);
	const paperMetaByRelPath = useLibraryStore((s) => s.paperMetaByRelPath);
	const vaultPath = vaultPathProp ?? storeVaultPath;

	const [mode, setMode] = useState<"new" | "append">("new");
	const [fileName, setFileName] = useState("");
	const [folderRelPath, setFolderRelPath] = useState("notes");
	const [appendQuery, setAppendQuery] = useState("");
	const [selectedNoteRel, setSelectedNoteRel] = useState<string | null>(null);
	const [appendHeading, setAppendHeading] = useState("");
	const [includeReasoning, setIncludeReasoning] = useState(false);
	const [openAfterSave, setOpenAfterSave] = useState(true);
	const [saving, setSaving] = useState(false);
	const wasOpenRef = useRef(false);
	const listRef = useRef<HTMLDivElement | null>(null);

	useOverlayRegistration("save-to-note", open, () => {
		if (!saving) onOpenChange(false);
	});

	const paperTitlesByDir = useMemo(() => {
		const map = new Map<string, string>();
		for (const [rel, meta] of paperMetaByRelPath) {
			const title = meta.title?.trim();
			if (title)
				map.set(rel.replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""), title);
		}
		return map;
	}, [paperMetaByRelPath]);

	const appendableNotes = useMemo(
		() => filterAppendableNotes(vaultMdFiles),
		[vaultMdFiles],
	);

	const folderOptions = useMemo(
		() => filterNoteFolders(vaultDirPaths),
		[vaultDirPaths],
	);

	const { primaryFolders, paperFolders } = useMemo(() => {
		const primary: string[] = [];
		const paper: string[] = [];
		for (const dir of folderOptions) {
			if (dir.toLowerCase().startsWith("papers/")) paper.push(dir);
			else primary.push(dir);
		}
		return { primaryFolders: primary, paperFolders: paper };
	}, [folderOptions]);

	const vaultMdLowerSet = useMemo(() => {
		const set = new Set<string>();
		for (const rel of vaultMdFiles) {
			set.add(
				rel
					.replace(/\\/g, "/")
					.replace(/^\/+|\/+$/g, "")
					.toLowerCase(),
			);
		}
		return set;
	}, [vaultMdFiles]);

	const latestFoldersRef = useRef(folderOptions);
	latestFoldersRef.current = folderOptions;
	const latestNotesRef = useRef(appendableNotes);
	latestNotesRef.current = appendableNotes;

	// Reset draft only on open transition so background tree refreshes never wipe user input.
	useEffect(() => {
		if (open && !wasOpenRef.current) {
			setFileName(buildNoteFileName(defaultTitle));
			setAppendHeading(defaultTitle.trim());
			setAppendQuery("");
			setSaving(false);
			setFolderRelPath(defaultNoteFolder(latestFoldersRef.current));
			setSelectedNoteRel(latestNotesRef.current[0] ?? null);
		}
		wasOpenRef.current = open;
	}, [open, defaultTitle]);

	const filteredNotes = useMemo(
		() => filterAndRankNotes(appendableNotes, appendQuery, paperTitlesByDir),
		[appendableNotes, appendQuery, paperTitlesByDir],
	);

	const visibleNotes = useMemo(
		() => filteredNotes.slice(0, MAX_VISIBLE_NOTES),
		[filteredNotes],
	);

	const effectiveFolderRelPath = folderOptions.includes(folderRelPath)
		? folderRelPath
		: defaultNoteFolder(folderOptions);

	// Always keep the submitted note aligned with the visible filtered results.
	const effectiveSelectedNoteRel =
		selectedNoteRel && visibleNotes.includes(selectedNoteRel)
			? selectedNoteRel
			: (visibleNotes[0] ?? null);

	useEffect(() => {
		if (mode !== "append" || !effectiveSelectedNoteRel || !listRef.current) {
			return;
		}
		const target = [
			...listRef.current.querySelectorAll<HTMLElement>("[data-note-rel]"),
		].find((el) => el.dataset.noteRel === effectiveSelectedNoteRel);
		target?.scrollIntoView({ block: "nearest" });
	}, [mode, effectiveSelectedNoteRel]);

	const normalizedFileName = useMemo(
		() => normalizeNoteFileName(fileName),
		[fileName],
	);

	const targetPreviewRel = useMemo(
		() => resolveNewNoteRelPath(effectiveFolderRelPath, fileName),
		[effectiveFolderRelPath, fileName],
	);

	const targetExists = targetPreviewRel
		? vaultMdLowerSet.has(targetPreviewRel.toLowerCase())
		: false;

	const canSubmit =
		Boolean(vaultPath) &&
		!saving &&
		(mode === "new"
			? normalizedFileName !== null
			: Boolean(effectiveSelectedNoteRel));

	const handleSave = async (overrideExistingRel?: string) => {
		const targetNoteRel = overrideExistingRel ?? effectiveSelectedNoteRel;
		const ready =
			Boolean(vaultPath) &&
			!saving &&
			(mode === "new" ? normalizedFileName !== null : Boolean(targetNoteRel));
		if (!vaultPath || !ready) return;
		setSaving(true);
		try {
			const markdown =
				typeof content === "function" ? content({ includeReasoning }) : content;
			const result = await saveMarkdownToVaultNote({
				vaultPath,
				mode,
				folderRelPath: effectiveFolderRelPath,
				fileName: normalizedFileName ?? fileName,
				existingRelPath:
					mode === "append" ? (targetNoteRel ?? undefined) : undefined,
				content: markdown,
				appendHeading: mode === "append" ? appendHeading : undefined,
			});
			onOpenChange(false);
			if (openAfterSave && onOpenSavedNote) {
				onOpenSavedNote(result.absPath);
				toast.success(t("saveNote.saved", { path: result.relPath }));
			} else {
				toast.success(t("saveNote.saved", { path: result.relPath }), {
					action: onOpenSavedNote
						? {
								label: t("saveNote.open"),
								onClick: () => onOpenSavedNote(result.absPath),
							}
						: undefined,
				});
			}
		} catch (error) {
			notifyError(
				error instanceof Error ? error.message : t("saveNote.failed"),
			);
		} finally {
			setSaving(false);
		}
	};

	const moveNoteSelection = (delta: 1 | -1) => {
		if (visibleNotes.length === 0) return;
		const currentIndex = effectiveSelectedNoteRel
			? visibleNotes.indexOf(effectiveSelectedNoteRel)
			: -1;
		const nextIndex =
			currentIndex < 0
				? delta === 1
					? 0
					: visibleNotes.length - 1
				: (currentIndex + delta + visibleNotes.length) % visibleNotes.length;
		const next = visibleNotes[nextIndex];
		if (next) setSelectedNoteRel(next);
	};

	const handleAppendKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.key === "ArrowDown") {
			event.preventDefault();
			moveNoteSelection(1);
			return;
		}
		if (event.key === "ArrowUp") {
			event.preventDefault();
			moveNoteSelection(-1);
			return;
		}
		if (event.key === "Enter" && canSubmit) {
			event.preventDefault();
			void handleSave();
		}
	};

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!next && saving) return;
				onOpenChange(next);
			}}
		>
			<DialogContent
				showCloseButton={!saving}
				aria-describedby={undefined}
				className="w-[min(29rem,calc(100vw-2rem))] min-w-0 max-w-none grid-cols-[minmax(0,1fr)] gap-4 overflow-hidden sm:max-w-none"
			>
				<DialogHeader className="min-w-0">
					<DialogTitle className="flex items-center gap-2 text-base font-semibold tracking-[-0.012em]">
						<FilePlus2
							className="size-4 shrink-0 text-muted-foreground"
							aria-hidden
						/>
						<span className="truncate">{t("saveNote.title")}</span>
					</DialogTitle>
				</DialogHeader>

				<div className="min-w-0">
					<SegmentedControl
						role="tablist"
						size="default"
						fullWidth
						ariaLabel={t("saveNote.title")}
						value={mode}
						onChange={setMode}
						disabled={saving}
						className="bg-muted dark:bg-background/60"
						options={[
							{
								value: "new",
								label: t("saveNote.modeNew"),
								icon: <FilePlus2 className="size-3.5" aria-hidden />,
							},
							{
								value: "append",
								label: t("saveNote.modeAppend"),
								icon: <FileText className="size-3.5" aria-hidden />,
							},
						]}
					/>
				</div>

				{mode === "new" ? (
					<div className="content-arrive min-w-0 space-y-3.5">
						<div className="min-w-0 space-y-1.5">
							<Label
								htmlFor="save-note-filename"
								className="text-xs font-medium text-muted-foreground"
							>
								{t("saveNote.fileName")}
							</Label>
							<Input
								id="save-note-filename"
								value={fileName}
								disabled={saving}
								onChange={(e) => setFileName(e.target.value)}
								onKeyDown={(e) => {
									if (e.key === "Enter" && canSubmit) {
										e.preventDefault();
										void handleSave();
									}
								}}
								autoFocus
								className="h-9 bg-background text-sm dark:bg-background/50"
							/>
						</div>

						<div className="min-w-0 space-y-1.5">
							<Label
								htmlFor="save-note-folder"
								className="text-xs font-medium text-muted-foreground"
							>
								{t("saveNote.folder")}
							</Label>
							<Select
								value={effectiveFolderRelPath || ROOT_FOLDER_VALUE}
								disabled={saving}
								onValueChange={(value) =>
									setFolderRelPath(value === ROOT_FOLDER_VALUE ? "" : value)
								}
							>
								<SelectTrigger
									id="save-note-folder"
									className="h-9 w-full min-w-0 bg-background dark:bg-background/50 dark:hover:bg-background/70"
								>
									<span className="flex min-w-0 flex-1 items-center gap-2">
										<Folder
											className="size-3.5 shrink-0 text-muted-foreground"
											aria-hidden
										/>
										<span className="min-w-0 truncate">
											<SelectValue />
										</span>
									</span>
								</SelectTrigger>
								<SelectContent
									position="popper"
									align="start"
									className="max-h-60 w-(--radix-select-trigger-width)"
								>
									{primaryFolders.map((dir) => (
										<SelectItem
											key={dir || ROOT_FOLDER_VALUE}
											value={dir || ROOT_FOLDER_VALUE}
										>
											<span className="truncate">{dir || "/"}</span>
										</SelectItem>
									))}
									{primaryFolders.length > 0 && paperFolders.length > 0 ? (
										<div
											aria-hidden
											className="mx-1 my-1 h-px bg-(--hairline)"
										/>
									) : null}
									{paperFolders.map((dir) => (
										<SelectItem key={dir} value={dir}>
											<span className="truncate">{dir}</span>
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>

						{targetPreviewRel ? (
							<div className="min-w-0 space-y-1 px-0.5 pt-0.5">
								<p className="truncate font-mono text-[11px] text-muted-foreground/85">
									{targetPreviewRel}
								</p>
								{targetExists ? (
									<p className="text-[11px] text-warning-ink">
										{t("saveNote.autoRenameHint")}
									</p>
								) : null}
							</div>
						) : null}
					</div>
				) : (
					<div className="content-arrive min-w-0 space-y-3">
						<div className="min-w-0 space-y-1.5">
							<Label
								htmlFor="save-note-heading"
								className="text-xs font-medium text-muted-foreground"
							>
								{t("saveNote.sectionHeading")}
							</Label>
							<Input
								id="save-note-heading"
								value={appendHeading}
								disabled={saving}
								onChange={(e) => setAppendHeading(e.target.value)}
								onKeyDown={(e) => {
									if (e.key === "Enter" && canSubmit) {
										e.preventDefault();
										void handleSave();
									}
								}}
								className="h-9 bg-background text-sm dark:bg-background/50"
							/>
						</div>

						<div className="min-w-0 overflow-hidden rounded-lg border border-input bg-background/60 dark:bg-background/45">
							<div className="relative flex items-center border-b border-(--hairline)">
								<Search
									className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground"
									aria-hidden
								/>
								<input
									type="text"
									value={appendQuery}
									disabled={saving}
									onChange={(e) => setAppendQuery(e.target.value)}
									onKeyDown={handleAppendKeyDown}
									placeholder={t("saveNote.searchNotes")}
									aria-label={t("saveNote.searchNotes")}
									className="h-9 w-full min-w-0 bg-transparent pr-8 pl-8 text-xs text-foreground outline-none placeholder:text-muted-foreground disabled:opacity-50"
								/>
								{appendQuery ? (
									<button
										type="button"
										onClick={() => setAppendQuery("")}
										disabled={saving}
										className="absolute right-2 flex size-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
										aria-label={t("saveNote.clearSearch")}
									>
										<X className="size-3" aria-hidden />
									</button>
								) : null}
							</div>

							<div
								ref={listRef}
								role="listbox"
								aria-label={t("saveNote.modeAppend")}
								className="agentero-scroll max-h-56 min-w-0 space-y-0.5 overflow-x-hidden overflow-y-auto p-1"
							>
								{visibleNotes.length === 0 ? (
									<div className="flex flex-col items-center justify-center gap-1.5 px-3 py-7 text-center text-muted-foreground">
										<FileText className="size-4 opacity-50" aria-hidden />
										<span className="text-xs">{t("saveNote.noNotes")}</span>
									</div>
								) : (
									visibleNotes.map((rel) => {
										const selected = effectiveSelectedNoteRel === rel;
										const { label, sublabel } = formatNoteDisplay(
											rel,
											paperTitlesByDir,
										);
										return (
											<button
												key={rel}
												type="button"
												role="option"
												aria-selected={selected}
												data-note-rel={rel}
												disabled={saving}
												onClick={() => setSelectedNoteRel(rel)}
												onDoubleClick={() => {
													setSelectedNoteRel(rel);
													void handleSave(rel);
												}}
												className={cn(
													"apple-press flex w-full min-w-0 items-center gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/45 disabled:opacity-50",
													selected
														? "bg-accent text-accent-foreground"
														: "text-foreground/90 hover:bg-accent/50",
												)}
											>
												<FileText
													className={cn(
														"size-3.5 shrink-0",
														selected
															? "text-foreground"
															: "text-muted-foreground",
													)}
													aria-hidden
												/>
												<span className="min-w-0 flex-1">
													<span className="block truncate text-xs font-medium leading-tight">
														{label}
													</span>
													{sublabel ? (
														<span className="mt-0.5 block truncate text-[11px] leading-tight text-muted-foreground">
															{sublabel}
														</span>
													) : null}
												</span>
												{selected ? (
													<Check
														className="size-3.5 shrink-0 text-primary"
														aria-hidden
													/>
												) : null}
											</button>
										);
									})
								)}
							</div>

							{filteredNotes.length > visibleNotes.length ? (
								<div className="border-t border-(--hairline) px-2.5 py-1 text-right font-mono text-[11px] text-muted-foreground tabular-nums">
									{visibleNotes.length} / {filteredNotes.length}
								</div>
							) : null}
						</div>
					</div>
				)}

				{showReasoningOption || onOpenSavedNote ? (
					<div className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-2 pt-0.5">
						{showReasoningOption ? (
							<div className="flex items-center gap-2">
								<Checkbox
									id="save-note-include-reasoning"
									checked={includeReasoning}
									disabled={saving}
									onCheckedChange={(checked) =>
										setIncludeReasoning(checked === true)
									}
								/>
								<Label
									htmlFor="save-note-include-reasoning"
									className="cursor-pointer text-xs font-normal text-muted-foreground transition-colors hover:text-foreground"
								>
									{t("saveNote.includeReasoning")}
								</Label>
							</div>
						) : null}
						{onOpenSavedNote ? (
							<div className="flex items-center gap-2">
								<Checkbox
									id="save-note-open-after-save"
									checked={openAfterSave}
									disabled={saving}
									onCheckedChange={(checked) =>
										setOpenAfterSave(checked === true)
									}
								/>
								<Label
									htmlFor="save-note-open-after-save"
									className="cursor-pointer text-xs font-normal text-muted-foreground transition-colors hover:text-foreground"
								>
									{t("saveNote.openAfterSave")}
								</Label>
							</div>
						) : null}
					</div>
				) : null}

				<DialogFooter>
					<Button
						type="button"
						variant="ghost"
						disabled={saving}
						onClick={() => onOpenChange(false)}
					>
						{t("edit.cancel")}
					</Button>
					<Button
						type="button"
						className="gap-1.5"
						disabled={!canSubmit}
						onClick={() => void handleSave()}
					>
						{saving ? (
							<LoaderCircle className="size-3.5 animate-spin" aria-hidden />
						) : null}
						{t("saveNote.confirm")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
