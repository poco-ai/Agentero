/**
 * Unified "Save to Vault Note" dialog styled with Apple-design craft:
 *  - Sliding macOS segmented control for New Note vs Append to Note (`motion-17`)
 *  - Concentric rounded surfaces & inset hairline borders (`design-1`, `design-3`)
 *  - Instant pointer-down response (`apple-press`) and optical typography
 */

import { FilePlus2, FileText, Folder, Search } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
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
import { useVaultStore } from "@/hooks/use-app-stores";
import {
	buildNoteFileName,
	saveMarkdownToVaultNote,
} from "@/lib/agent/transcript-markdown";
import { cn } from "@/lib/core/utils";
import { notifyError } from "@/lib/platform/notify";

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

	useEffect(() => {
		if (!open) return;
		setFileName(buildNoteFileName(defaultTitle));
		setAppendHeading(defaultTitle.trim());
		setAppendQuery("");
		setSaving(false);
		const defaultFolder = vaultDirPaths.includes("notes")
			? "notes"
			: (vaultDirPaths[0] ?? "notes");
		setFolderRelPath(defaultFolder);
		setSelectedNoteRel((prev) =>
			prev && vaultMdFiles.includes(prev) ? prev : (vaultMdFiles[0] ?? null),
		);
	}, [open, defaultTitle, vaultDirPaths, vaultMdFiles]);

	const filteredNotes = useMemo(() => {
		const q = appendQuery.trim().toLowerCase();
		const list = q
			? vaultMdFiles.filter((p) => p.toLowerCase().includes(q))
			: vaultMdFiles;
		return list.slice(0, 40);
	}, [vaultMdFiles, appendQuery]);

	const folderOptions = useMemo(() => {
		const set = new Set<string>(["notes", ""]);
		for (const dir of vaultDirPaths) {
			if (dir && !dir.startsWith(".")) set.add(dir);
		}
		return [...set];
	}, [vaultDirPaths]);

	const canSubmit =
		Boolean(vaultPath) &&
		!saving &&
		(mode === "new" ? fileName.trim().length > 0 : Boolean(selectedNoteRel));

	const handleSave = async () => {
		if (!vaultPath || !canSubmit) return;
		setSaving(true);
		try {
			const markdown =
				typeof content === "function" ? content({ includeReasoning }) : content;
			const result = await saveMarkdownToVaultNote({
				vaultPath,
				mode,
				folderRelPath,
				fileName,
				existingRelPath: selectedNoteRel ?? undefined,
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

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="apple-glass-popover rounded-2xl border-foreground/[0.08] sm:max-w-md">
				<DialogHeader>
					<DialogTitle className="flex items-center gap-2 text-base font-medium tracking-[-0.012em]">
						<span className="flex size-6 items-center justify-center rounded-lg bg-foreground/[0.06] text-muted-foreground">
							<FilePlus2 className="size-3.5" />
						</span>
						<span>{t("saveNote.title")}</span>
					</DialogTitle>
				</DialogHeader>

				{/* Sliding macOS segmented control (motion-17) */}
				<div className="relative grid grid-cols-2 rounded-xl bg-foreground/[0.055] p-1">
					<span
						aria-hidden
						className={cn(
							"pointer-events-none absolute top-1 bottom-1 left-1 w-[calc(50%-4px)] rounded-lg bg-background shadow-raised transition-transform duration-(--motion-duration-fast) ease-(--motion-ease-out) motion-reduce:transition-none",
							mode === "append" && "translate-x-full",
						)}
					/>
					<button
						type="button"
						onClick={() => setMode("new")}
						className={cn(
							"relative z-10 flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-medium transition-colors duration-100",
							mode === "new"
								? "text-foreground"
								: "text-muted-foreground hover:text-foreground",
						)}
					>
						<FilePlus2 className="size-3.5" />
						<span>{t("saveNote.modeNew")}</span>
					</button>
					<button
						type="button"
						onClick={() => setMode("append")}
						className={cn(
							"relative z-10 flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-medium transition-colors duration-100",
							mode === "append"
								? "text-foreground"
								: "text-muted-foreground hover:text-foreground",
						)}
					>
						<FileText className="size-3.5" />
						<span>{t("saveNote.modeAppend")}</span>
					</button>
				</div>

				{mode === "new" ? (
					<div className="content-arrive space-y-3">
						<div className="space-y-1.5">
							<Label
								htmlFor="save-note-filename"
								className="text-caption font-medium tracking-[0.01em] text-muted-foreground"
							>
								{t("saveNote.fileName")}
							</Label>
							<Input
								id="save-note-filename"
								value={fileName}
								onChange={(e) => setFileName(e.target.value)}
								onKeyDown={(e) => {
									if (e.key === "Enter" && canSubmit) {
										e.preventDefault();
										void handleSave();
									}
								}}
								autoFocus
								className="h-8.5 rounded-xl bg-background/85 text-sm"
							/>
						</div>
						<div className="space-y-1.5">
							<Label
								htmlFor="save-note-folder"
								className="text-caption font-medium tracking-[0.01em] text-muted-foreground"
							>
								{t("saveNote.folder")}
							</Label>
							<div className="flex flex-wrap gap-1.5">
								{folderOptions.slice(0, 8).map((dir) => (
									<button
										key={dir || "__root__"}
										type="button"
										onClick={() => setFolderRelPath(dir)}
										className={cn(
											"apple-press inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
											folderRelPath === dir
												? "bg-brand/12 text-foreground ring-1 ring-inset ring-brand/30"
												: "bg-foreground/[0.045] text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground",
										)}
									>
										<Folder className="size-3" />
										<span>{dir || "/"}</span>
									</button>
								))}
							</div>
						</div>
					</div>
				) : (
					<div className="content-arrive space-y-2.5">
						<div className="space-y-1.5">
							<Label
								htmlFor="save-note-heading"
								className="text-caption font-medium tracking-[0.01em] text-muted-foreground"
							>
								{t("saveNote.sectionHeading")}
							</Label>
							<Input
								id="save-note-heading"
								value={appendHeading}
								onChange={(e) => setAppendHeading(e.target.value)}
								className="h-8.5 rounded-xl bg-background/85 text-sm"
							/>
						</div>
						<div className="relative">
							<Search className="pointer-events-none absolute left-2.5 top-2.5 size-3.5 text-muted-foreground" />
							<Input
								value={appendQuery}
								onChange={(e) => setAppendQuery(e.target.value)}
								placeholder={t("saveNote.searchNotes")}
								className="h-8.5 rounded-xl bg-background/85 pl-8 text-xs"
							/>
						</div>
						<div className="max-h-40 space-y-0.5 overflow-y-auto rounded-xl bg-foreground/[0.03] p-1 ring-1 ring-inset ring-foreground/[0.07]">
							{filteredNotes.length === 0 ? (
								<div className="px-2 py-5 text-center text-xs text-muted-foreground">
									{t("saveNote.noNotes")}
								</div>
							) : (
								filteredNotes.map((rel) => (
									<button
										key={rel}
										type="button"
										onClick={() => setSelectedNoteRel(rel)}
										className={cn(
											"apple-press flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors",
											selectedNoteRel === rel
												? "bg-brand/12 font-medium text-foreground ring-1 ring-inset ring-brand/25"
												: "text-foreground/85 hover:bg-foreground/[0.05]",
										)}
									>
										<FileText className="size-3.5 shrink-0 text-muted-foreground" />
										<span className="min-w-0 flex-1 truncate">{rel}</span>
									</button>
								))
							)}
						</div>
					</div>
				)}

				<div className="flex flex-wrap items-center gap-x-4 gap-y-2 pt-1">
					{showReasoningOption ? (
						<div className="flex items-center gap-2">
							<Checkbox
								id="save-note-include-reasoning"
								checked={includeReasoning}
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

				<DialogFooter>
					<Button
						type="button"
						variant="ghost"
						size="sm"
						className="apple-press rounded-xl"
						onClick={() => onOpenChange(false)}
					>
						{t("edit.cancel")}
					</Button>
					<Button
						type="button"
						size="sm"
						className="apple-press rounded-xl"
						disabled={!canSubmit}
						onClick={() => void handleSave()}
					>
						{t("saveNote.confirm")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
