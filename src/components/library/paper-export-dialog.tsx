/**
 * Paper export panel: scope (folder / selection / whole library), format
 * (BibTeX or text citations), preflight findings, read-only preview, copy
 * and save. Entry points (folder right-click, selection pill) only decide
 * the initial scope; counts follow the scope live and the preview is
 * generated locally so it always matches what copy/save produce.
 */
import { AlertTriangle, Crosshair, FileText, Loader2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { CellT } from "@/components/library/library-row-utils";
import { Button } from "@/components/ui/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import type { ExportSelection } from "@/generated/bindings";
import { useOverlayRegistration } from "@/hooks/use-overlay-registration";
import { errorText } from "@/lib/core/error";
import { dirnameOf, normalizeRelPath } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";
import { filterPapersByScope, previewPaperExport } from "@/lib/paper/api";
import {
	loadPaperExportPrefs,
	type PaperCitationStyle,
	type PaperExportFormat,
	savePaperExportPrefs,
} from "@/lib/paper/export-prefs";
import type { PaperLibraryRow } from "@/lib/paper/types";
import { copyTextToClipboard } from "@/lib/platform/clipboard";

type ScopeMode = "folder" | "selection" | "all";

export type PaperExportDialogProps = {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	vaultPath: string;
	/** Folder the panel opened from; `null` at the library root. */
	folderPath: string | null;
	/** Paper paths of the initial «selected» scope, empty when none. */
	selectedPaths: string[];
	/** All visible library rows (id-deduped), for live scope counts. */
	papers: PaperLibraryRow[];
	/** Reveal the paper row (closes the panel). */
	onLocate: (path: string) => void;
	/** Save flow: enqueue the export job. */
	onSave: (params: {
		selection: ExportSelection;
		format: PaperExportFormat;
		style: PaperCitationStyle | null;
	}) => void;
};

const STYLE_VALUES: PaperCitationStyle[] = ["apa", "gbt7714", "mla"];

/** Count of papers directly under `folder` (no subfolders). */
function countDirectChildren(
	papers: PaperLibraryRow[],
	folder: string,
): number {
	const key = folder
		.toLowerCase()
		.replace(/\\/g, "/")
		.replace(/^\/+|\/+$/g, "");
	if (!key || key === "papers") return papers.length;
	return papers.filter((p) => {
		const path = normalizeRelPath(p.path || "").toLowerCase();
		return dirnameOf(path) === key;
	}).length;
}

export function PaperExportDialog({
	open,
	onOpenChange,
	vaultPath,
	folderPath,
	selectedPaths,
	papers,
	onLocate,
	onSave,
}: PaperExportDialogProps) {
	const { t } = useTranslation("sidebar");
	const [scopeMode, setScopeMode] = useState<ScopeMode>("folder");
	const [recursive, setRecursive] = useState(true);
	const [format, setFormat] = useState<PaperExportFormat>("bibtex");
	const [style, setStyle] = useState<PaperCitationStyle>("apa");
	const [checkOpen, setCheckOpen] = useState(false);
	const [previewOpen, setPreviewOpen] = useState(true);
	const [preview, setPreview] = useState<Awaited<
		ReturnType<typeof previewPaperExport>
	> | null>(null);
	const [loading, setLoading] = useState(false);
	const [copying, setCopying] = useState(false);
	const [previewError, setPreviewError] = useState<string | null>(null);

	// The folder radio only makes sense in a real subfolder; at the root it
	// would duplicate «whole library».
	const inSubfolder = Boolean(
		folderPath && folderPath.toLowerCase().replace(/\/+$/, "") !== "papers",
	);

	// Entry-determined initial scope + remembered format/style.
	useEffect(() => {
		if (!open) return;
		const prefs = loadPaperExportPrefs();
		setFormat(prefs.panelFormat);
		setStyle(prefs.panelStyle);
		setRecursive(true);
		setCheckOpen(false);
		setPreviewOpen(true);
		setPreview(null);
		setPreviewError(null);
		// Entry-determined initial scope: the selection pill opens on
		// «selected», the folder right-click on «folder» (or «whole library»
		// at the root).
		setScopeMode(
			selectedPaths.length ? "selection" : inSubfolder ? "folder" : "all",
		);
	}, [open, inSubfolder, selectedPaths.length]);

	const folderCount = useMemo(
		() =>
			recursive
				? filterPapersByScope(papers, folderPath).length
				: countDirectChildren(papers, folderPath ?? "papers"),
		[papers, folderPath, recursive],
	);
	const selectionCount = selectedPaths.length;
	const allCount = papers.length;

	const selection: ExportSelection = useMemo(() => {
		if (scopeMode === "selection") {
			return { kind: "paths", paths: selectedPaths };
		}
		if (scopeMode === "folder" && inSubfolder) {
			return { kind: "folder", path: folderPath ?? "papers", recursive };
		}
		return { kind: "all" };
	}, [scopeMode, selectedPaths, inSubfolder, folderPath, recursive]);

	const scopeCount =
		scopeMode === "selection"
			? selectionCount
			: scopeMode === "folder" && inSubfolder
				? folderCount
				: allCount;

	// Live local preview (offline, fast). Guarded against stale responses.
	useEffect(() => {
		if (!open) return;
		let cancelled = false;
		setLoading(true);
		const timer = setTimeout(() => {
			void previewPaperExport({
				vaultPath,
				format,
				style: format === "text" ? style : undefined,
				selection,
			})
				.then((result) => {
					if (cancelled) return;
					setPreviewError(null);
					setPreview(result);
				})
				.catch((e) => {
					if (cancelled) return;
					setPreviewError(errorText(e));
					setPreview(null);
				})
				.finally(() => {
					if (!cancelled) setLoading(false);
				});
		}, 150);
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [open, vaultPath, format, style, selection]);

	const count = preview?.count ?? scopeCount;
	const warnings = preview?.report.warnings ?? [];
	const skipped = preview?.report.skipped ?? [];
	const issueCount = warnings.length + skipped.length;

	useOverlayRegistration("paper-export", open, () => onOpenChange(false));

	const scopeLabel =
		scopeMode === "selection"
			? t("papersLibrary.exportPanel.scope.selection")
			: scopeMode === "folder" && inSubfolder
				? t("papersLibrary.exportPanel.scope.folder")
				: t("papersLibrary.exportPanel.scope.all");

	const handleCopy = async () => {
		const content = preview?.content.trim();
		if (!content) return;
		savePaperExportPrefs({ panelFormat: format, panelStyle: style });
		setCopying(true);
		try {
			await copyTextToClipboard(content, {
				successMessage: t("papersLibrary.exportPanel.copied", { count }),
				errorMessage: t("papersLibrary.copyCitation.failed"),
			});
		} finally {
			setCopying(false);
		}
	};

	const handleSave = () => {
		if (!count) return;
		savePaperExportPrefs({
			panelFormat: format,
			panelStyle: style,
		});
		onSave({
			selection,
			format,
			style: format === "text" ? style : null,
		});
		onOpenChange(false);
	};

	const scopeOptions: { mode: ScopeMode; label: string; count: number }[] = [];
	if (inSubfolder) {
		scopeOptions.push({
			mode: "folder",
			label: t("papersLibrary.exportPanel.scope.folder"),
			count: folderCount,
		});
	}
	if (selectionCount > 0) {
		scopeOptions.push({
			mode: "selection",
			label: t("papersLibrary.exportPanel.scope.selection"),
			count: selectionCount,
		});
	}
	scopeOptions.push({
		mode: "all",
		label: t("papersLibrary.exportPanel.scope.all"),
		count: allCount,
	});

	const disabled = count === 0 || loading || !preview;

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="sm:max-w-lg">
				<DialogHeader>
					<DialogTitle>
						{t("papersLibrary.exportPanel.title", { count })}
					</DialogTitle>
					<DialogDescription>
						{scopeLabel}
						{scopeMode === "folder" && inSubfolder
							? recursive
								? ` · ${t("papersLibrary.exportPanel.withSubfolders")}`
								: ""
							: null}
					</DialogDescription>
				</DialogHeader>

				<div className="flex flex-col gap-4 py-1">
					{/* Scope */}
					<div className="flex flex-wrap items-center gap-2">
						<span className="w-14 shrink-0 text-muted-foreground text-sm">
							{t("papersLibrary.exportPanel.scopeLabel")}
						</span>
						{scopeOptions.map((opt) => (
							<Button
								key={opt.mode}
								type="button"
								size="sm"
								variant={scopeMode === opt.mode ? "default" : "outline"}
								disabled={opt.mode === "selection" && selectionCount === 0}
								onClick={() => setScopeMode(opt.mode)}
							>
								{opt.label} ({opt.count})
							</Button>
						))}
						{scopeMode === "folder" && inSubfolder ? (
							<Button
								type="button"
								size="sm"
								variant="ghost"
								onClick={() => setRecursive((prev) => !prev)}
								title={t("papersLibrary.exportPanel.toggleSubfolders")}
							>
								{recursive
									? t("papersLibrary.exportPanel.withSubfolders")
									: t("papersLibrary.exportPanel.flatScope")}
							</Button>
						) : null}
					</div>

					{/* Format */}
					<div className="flex flex-wrap items-center gap-2">
						<span className="w-14 shrink-0 text-muted-foreground text-sm">
							{t("papersLibrary.exportPanel.formatLabel")}
						</span>
						<Button
							type="button"
							size="sm"
							variant={format === "bibtex" ? "default" : "outline"}
							onClick={() => setFormat("bibtex")}
						>
							BibTeX
						</Button>
						<Button
							type="button"
							size="sm"
							variant={format === "text" ? "default" : "outline"}
							onClick={() => setFormat("text")}
						>
							{t("papersLibrary.exportPanel.formatText")}
						</Button>
						{format === "text" ? (
							<Select
								value={style}
								onValueChange={(value) => {
									if (STYLE_VALUES.includes(value as PaperCitationStyle)) {
										setStyle(value as PaperCitationStyle);
									}
								}}
							>
								<SelectTrigger className="h-8 w-40">
									<SelectValue />
								</SelectTrigger>
								<SelectContent align="start">
									{STYLE_VALUES.map((value) => (
										<SelectItem key={value} value={value}>
											{t(`papersLibrary.style.${value}`)}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						) : null}
					</div>

					{/* Preflight */}
					<div className="rounded-lg border border-border/60">
						<Collapsible open={checkOpen} onOpenChange={setCheckOpen}>
							<CollapsibleTrigger className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm">
								<AlertTriangle
									className={cn(
										"size-3.5 shrink-0",
										issueCount > 0 ? "text-amber-500" : "text-muted-foreground",
									)}
									aria-hidden
								/>
								<span className="flex-1 truncate">
									{issueCount > 0
										? t("papersLibrary.exportPanel.checkSummary", {
												warnings: warnings.length,
												skipped: skipped.length,
											})
										: t("papersLibrary.exportPanel.checkClean")}
								</span>
								<span className="text-muted-foreground text-xs">
									{checkOpen
										? t("papersLibrary.exportPanel.collapse")
										: t("papersLibrary.exportPanel.expand")}
								</span>
							</CollapsibleTrigger>
							<CollapsibleContent>
								<div className="agentero-scroll max-h-40 overflow-y-auto border-t border-border/60 px-3 py-2">
									{[
										...warnings,
										...skipped.map((s) => ({
											path: s.path,
											title: s.title,
											code: "skipped",
											message: "",
											fields: [],
											renamedKey: undefined,
											otherPath: undefined,
										})),
									].map((issue) => (
										<div
											key={`${issue.path}-${issue.code}-${(issue.fields ?? []).join(",")}-${issue.renamedKey ?? ""}`}
											className="flex items-start gap-2 py-1 text-xs"
										>
											<span className="min-w-0 flex-1">
												<span className="block truncate font-medium">
													{issue.title || issue.path}
												</span>
												<span className="block text-muted-foreground">
													{issueText(issue, t as unknown as CellT)}
												</span>
											</span>
											<Button
												type="button"
												size="sm"
												variant="ghost"
												className="h-6 shrink-0 px-2 text-xs"
												onClick={() => onLocate(issue.path)}
											>
												<Crosshair className="size-3" aria-hidden />
												{t("papersLibrary.exportPanel.locate")}
											</Button>
										</div>
									))}
								</div>
							</CollapsibleContent>
						</Collapsible>
					</div>

					{/* Preview */}
					<div className="rounded-lg border border-border/60">
						<Collapsible open={previewOpen} onOpenChange={setPreviewOpen}>
							<CollapsibleTrigger className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm">
								<FileText className="size-3.5 shrink-0" aria-hidden />
								<span className="flex-1">
									{t("papersLibrary.exportPanel.preview")}
								</span>
								{loading ? (
									<Loader2 className="size-3.5 animate-spin" aria-hidden />
								) : null}
								<span className="text-muted-foreground text-xs">
									{previewOpen
										? t("papersLibrary.exportPanel.collapse")
										: t("papersLibrary.exportPanel.expand")}
								</span>
							</CollapsibleTrigger>
							<CollapsibleContent>
								<div className="agentero-scroll max-h-56 overflow-auto border-t border-border/60 px-3 py-2">
									{previewError ? (
										<p className="text-destructive text-xs">{previewError}</p>
									) : preview?.content ? (
										<pre className="font-mono text-xs whitespace-pre-wrap">
											{preview.content}
										</pre>
									) : (
										<p className="text-muted-foreground text-xs">
											{count === 0
												? t("papersLibrary.exportPanel.emptyScope")
												: t("papersLibrary.exportPanel.previewPlaceholder")}
										</p>
									)}
								</div>
							</CollapsibleContent>
						</Collapsible>
					</div>
				</div>

				<DialogFooter>
					<Button
						type="button"
						variant="outline"
						disabled={disabled || copying}
						onClick={() => void handleCopy()}
					>
						{copying ? (
							<Loader2 className="size-3.5 animate-spin" aria-hidden />
						) : null}
						{t("papersLibrary.exportPanel.copy")}
					</Button>
					<Button type="button" disabled={count === 0} onClick={handleSave}>
						{format === "bibtex"
							? t("papersLibrary.exportPanel.saveBib")
							: t("papersLibrary.exportPanel.saveText")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

type IssueRow = {
	path: string;
	title: string;
	code: string;
	message: string;
	fields?: string[];
	renamedKey?: string | null;
	otherPath?: string | null;
};

type IssueT = CellT;

/** Human text for one preflight row, translated by `code`. */
function issueText(issue: IssueRow, t: IssueT): string {
	const fieldLabel = (field: string) =>
		t(`papersLibrary.exportPanel.field.${field}`);
	switch (issue.code) {
		case "missing_fields":
			return t("papersLibrary.exportPanel.issue.missingFields", {
				fields: (issue.fields ?? []).map(fieldLabel).join(", "),
			});
		case "key_conflict":
			return t("papersLibrary.exportPanel.issue.keyConflict", {
				key: issue.renamedKey ?? "",
			});
		case "duplicate":
			return t("papersLibrary.exportPanel.issue.duplicate", {
				field: (issue.fields ?? [])[0] ?? "",
				other: issue.otherPath ?? "",
			});
		case "unknown_type":
			return t("papersLibrary.exportPanel.issue.unknownType", {
				type: (issue.fields ?? [])[0] ?? "",
			});
		case "cleaned_field":
			return t("papersLibrary.exportPanel.issue.cleanedField", {
				fields: (issue.fields ?? []).map(fieldLabel).join(", "),
			});
		case "skipped":
			return t("papersLibrary.exportPanel.issue.skipped");
		default:
			return issue.message;
	}
}
