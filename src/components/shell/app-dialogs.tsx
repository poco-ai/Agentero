/**
 * App-level dialogs: Zotero migration, rename, external-rename repair, and
 * move papers. Each subscribes to its own store slice. Quick open lives in
 * the title bar (`quick-open.tsx`).
 */

import { ChevronRight, FileText, ScanEye } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { AlphaXivImportDialog } from "@/components/dialogs/alphaxiv-import-dialog";
import { ExternalRenameDialog } from "@/components/dialogs/external-rename-dialog";
import { PaperSearchDialog } from "@/components/dialogs/paper-search-dialog";
import { SkillImportDialog } from "@/components/dialogs/skill-import-dialog";
import { WordCitationDialog } from "@/components/dialogs/word-citation-dialog";
import { ZoteroMigrateDialog } from "@/components/dialogs/zotero-migrate-dialog";
import { ZoteroSyncDialog } from "@/components/dialogs/zotero-sync-dialog";
import { EditPaperMetaDialog } from "@/components/library/edit-paper-meta-dialog";
import {
	Attachment,
	AttachmentContent,
	AttachmentDescription,
	AttachmentMedia,
	AttachmentTitle,
} from "@/components/ui/attachment";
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
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import {
	cancelPaperReview,
	launchPaperReview,
	openReviewSwarm,
	paperReviewStore,
} from "@/lib/workspace/agent/paper-review";
import "@/components/shell/palette-commands";
import {
	useLibraryStore,
	useUiStore,
	useVaultStore,
} from "@/hooks/use-app-stores";
import {
	cancelPaperSearchImport,
	cancelSkillImport,
	confirmPaperSearchImport,
	confirmSkillImport,
} from "@/lib/paper/import-actions";
import { setEditMetaDraft } from "@/lib/paper/library-store";
import {
	setAlphaXivOpen,
	setZoteroOpen,
	setZoteroSyncOpen,
} from "@/lib/shell/ui-store";
import { paperMetaChange } from "@/lib/workspace/papers/actions";
import { refreshAll } from "@/lib/workspace/vault-actions";

export function AppDialogs() {
	const { t } = useTranslation("agent");
	const review = useStore(paperReviewStore, (s) => s.draft);
	const ready = review?.ready;
	const vaultPath = useVaultStore((s) => s.vaultPath);
	const zoteroOpen = useUiStore((s) => s.zoteroOpen);
	const zoteroParentDir = useUiStore((s) => s.zoteroParentDir);
	const alphaxivOpen = useUiStore((s) => s.alphaxivOpen);
	const alphaxivParentDir = useUiStore((s) => s.alphaxivParentDir);
	const zoteroSyncOpen = useUiStore((s) => s.zoteroSyncOpen);
	const editMetaDraft = useLibraryStore((s) => s.editMetaDraft);
	const skillImportDraft = useLibraryStore((s) => s.skillImportDraft);
	const paperSearchDraft = useLibraryStore((s) => s.paperSearchDraft);

	return (
		<>
			<WordCitationDialog />
			{review && (
				<Dialog
					open
					onOpenChange={(open) => {
						if (!open && !review.busy) cancelPaperReview();
					}}
				>
					<DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-md">
						<DialogHeader>
							<DialogTitle className="flex items-center gap-2">
								<ScanEye className="size-4" />
								{t("paperReview.title")}
							</DialogTitle>
							<DialogDescription>
								{t("paperReview.previewHint")}
							</DialogDescription>
						</DialogHeader>
						{ready ? (
							<form
								className="flex min-w-0 flex-col gap-4"
								onSubmit={(event) => {
									event.preventDefault();
									void launchPaperReview(new FormData(event.currentTarget));
								}}
							>
								<Attachment className="w-full">
									<AttachmentMedia>
										<FileText />
									</AttachmentMedia>
									<AttachmentContent>
										<AttachmentTitle title={ready.source.paths[0]}>
											{ready.source.paths[0]}
										</AttachmentTitle>
										<AttachmentDescription>
											{t(
												ready.source.pdf
													? "paperReview.pages"
													: "paperReview.files",
												{ count: ready.source.count },
											)}
											{ready.source.audit && t("paperReview.withAudit")}
											{ready.source.skipped > 0 &&
												t("paperReview.skipped", {
													count: ready.source.skipped,
												})}
										</AttachmentDescription>
									</AttachmentContent>
								</Attachment>
								<div className="flex items-center justify-between gap-3">
									<Label htmlFor="review-agent">
										{t("paperReview.provider")}
									</Label>
									<Select name="agent" defaultValue={ready.coordinatorId}>
										<SelectTrigger id="review-agent" className="max-w-[65%]">
											<SelectValue />
										</SelectTrigger>
										<SelectContent>
											{ready.agents.map((a) => (
												<SelectItem key={a.id} value={a.id}>
													{a.name}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								</div>
								<Input
									name="focus"
									maxLength={600}
									defaultValue={review.focus}
									aria-label={t("paperReview.focus")}
									placeholder={t("paperReview.focus")}
								/>
								<Collapsible className="flex flex-col gap-2">
									<CollapsibleTrigger asChild>
										<Button
											type="button"
											size="sm"
											variant="ghost"
											className="group -ml-2 justify-start self-start"
										>
											<ChevronRight className="size-3.5 group-data-[state=open]:rotate-90" />
											{t("paperReview.preview")}
										</Button>
									</CollapsibleTrigger>
									<CollapsibleContent
										forceMount
										className="data-[state=closed]:hidden"
									>
										<Textarea
											name="input"
											spellCheck={false}
											aria-label={t("paperReview.preview")}
											defaultValue={ready.source.input}
											className="h-44 field-sizing-fixed resize-y font-mono text-xs"
										/>
										{ready.source.audit && (
											<Label className="mt-3 items-start break-all text-xs leading-relaxed font-normal text-muted-foreground">
												<Checkbox name="audit" defaultChecked />
												<span className="whitespace-pre-line">
													{t("paperReview.auditSignals")} · {ready.source.audit}
												</span>
											</Label>
										)}
									</CollapsibleContent>
									<p className="text-xs leading-relaxed text-muted-foreground">
										{t("paperReview.privacy")}
									</p>
									{ready.install && (
										<p className="text-xs text-muted-foreground">
											{t("paperReview.install")}
										</p>
									)}
								</Collapsible>
								<DialogFooter>
									{ready.history.length > 0 && (
										<DropdownMenu>
											<DropdownMenuTrigger asChild>
												<Button
													variant="outline"
													type="button"
													disabled={review.busy}
												>
													{t("paperReview.history")}
												</Button>
											</DropdownMenuTrigger>
											<DropdownMenuContent
												align="start"
												className="w-80 max-w-[85vw]"
											>
												{ready.history.map((entry) => (
													<DropdownMenuItem
														key={entry.id}
														onSelect={() => {
															review.onOpen?.();
															cancelPaperReview();
															openReviewSwarm(entry.id);
														}}
													>
														<span className="shrink-0 text-xs text-muted-foreground">
															{new Date(entry.at).toLocaleString(undefined, {
																dateStyle: "short",
																timeStyle: "short",
															})}
														</span>
														<span className="truncate">{entry.title}</span>
													</DropdownMenuItem>
												))}
											</DropdownMenuContent>
										</DropdownMenu>
									)}
									<Button type="submit" disabled={review.busy}>
										{review.busy && <Spinner />}
										{t("paperReview.start")}
									</Button>
								</DialogFooter>
							</form>
						) : (
							<div
								role="status"
								className="flex items-center gap-2 py-4 text-sm text-muted-foreground"
							>
								<Spinner />
								{t("paperReview.preparing")}
							</div>
						)}
					</DialogContent>
				</Dialog>
			)}
			<ZoteroMigrateDialog
				open={zoteroOpen}
				onOpenChange={setZoteroOpen}
				vaultPath={vaultPath}
				initialParentDir={zoteroParentDir}
				onDone={refreshAll}
			/>
			<AlphaXivImportDialog
				open={alphaxivOpen}
				onOpenChange={setAlphaXivOpen}
				vaultPath={vaultPath}
				parentDir={alphaxivParentDir}
				onDone={refreshAll}
			/>
			<ZoteroSyncDialog
				open={zoteroSyncOpen}
				onOpenChange={setZoteroSyncOpen}
				vaultPath={vaultPath}
				onDone={refreshAll}
			/>
			<SkillImportDialog
				discoveries={skillImportDraft}
				onCancel={cancelSkillImport}
				onConfirm={confirmSkillImport}
			/>
			<PaperSearchDialog
				groups={paperSearchDraft}
				onCancel={cancelPaperSearchImport}
				onConfirm={confirmPaperSearchImport}
			/>

			<ExternalRenameDialog />

			<EditPaperMetaDialog
				paper={editMetaDraft}
				onOpenChange={(open) => {
					if (!open) setEditMetaDraft(null);
				}}
				onConfirm={async (paper, patch) => {
					const updated = await paperMetaChange(paper, patch);
					if (updated) setEditMetaDraft(null);
				}}
			/>
		</>
	);
}
