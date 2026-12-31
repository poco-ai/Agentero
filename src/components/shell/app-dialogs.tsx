/**
 * App-level dialogs: Zotero migration, rename, external-rename repair, and
 * move papers. Each subscribes to its own store slice. Quick open lives in
 * the title bar (`quick-open.tsx`).
 */

import {
	ChevronDown,
	FileText,
	History,
	ScanEye,
	ShieldCheck,
} from "lucide-react";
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
	Questionnaire,
	QuestionnaireChoice,
	QuestionnaireChoices,
	QuestionnaireItem,
	QuestionnaireSubmit,
	QuestionnaireTitle,
} from "@/components/ui/questionnaire";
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
	const focusAreas = [
		t("paperReview.claims"),
		t("paperReview.methods"),
		t("paperReview.numbers"),
	];
	const resume = (id: string) => {
		review?.onOpen?.();
		cancelPaperReview();
		openReviewSwarm(id);
	};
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
					<DialogContent
						className="flex max-h-[90vh] flex-col overflow-hidden sm:max-w-lg"
						showCloseButton={!review.busy}
					>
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
							<Questionnaire
								className="min-h-0"
								items={[
									{
										name: "focusArea",
										choices: focusAreas.map((value) => ({ value })),
									},
								]}
								onSubmit={(event) => {
									event.preventDefault();
									if (!(event.nativeEvent as SubmitEvent).submitter) return;
									void launchPaperReview(new FormData(event.currentTarget));
								}}
							>
								<div className="agentero-scroll -mx-1 flex min-h-0 flex-col gap-4 overflow-y-auto overscroll-contain px-1 py-1 *:shrink-0">
									<Collapsible className="flex min-w-0 flex-col gap-2">
										<Attachment className="w-full flex-nowrap">
											<AttachmentMedia>
												<FileText />
											</AttachmentMedia>
											<AttachmentContent>
												<AttachmentTitle title={ready.source.paths[0]}>
													<span dir="rtl" className="block truncate text-left">
														<bdi>{ready.source.paths[0]}</bdi>
													</span>
												</AttachmentTitle>
												<AttachmentDescription>
													{t(
														ready.source.pdf
															? "paperReview.pages"
															: "paperReview.files",
														{ count: ready.source.count },
													)}
													{ready.source.skipped > 0 &&
														t("paperReview.skipped", {
															count: ready.source.skipped,
														})}
												</AttachmentDescription>
											</AttachmentContent>
											<CollapsibleTrigger asChild>
												<Button
													type="button"
													size="sm"
													variant="secondary"
													className="group"
												>
													{t("paperReview.preview")}
													<ChevronDown className="group-data-[state=open]:rotate-180" />
												</Button>
											</CollapsibleTrigger>
										</Attachment>
										<CollapsibleContent
											forceMount
											className="space-y-1.5 data-[state=closed]:hidden"
										>
											<Textarea
												name="input"
												spellCheck={false}
												aria-label={t("paperReview.preview")}
												defaultValue={ready.source.input}
												className="h-48 field-sizing-fixed resize-y font-mono text-xs"
											/>
											<p className="text-xs text-muted-foreground">
												{t("paperReview.previewOnly")}
											</p>
										</CollapsibleContent>
									</Collapsible>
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
									<QuestionnaireItem
										name="focusArea"
										multiple
										className="gap-2"
									>
										<QuestionnaireTitle className="mb-2! text-sm font-medium">
											{t("paperReview.focusLabel")}
										</QuestionnaireTitle>
										<QuestionnaireChoices className="flex flex-wrap gap-1.5">
											{focusAreas.map((area) => (
												<QuestionnaireChoice
													key={area}
													value={area}
													className="min-h-8 flex-1 items-center gap-1.5 px-2 py-1 text-xs whitespace-nowrap data-checked:bg-secondary"
												>
													{area}
												</QuestionnaireChoice>
											))}
										</QuestionnaireChoices>
										<Input
											name="focus"
											maxLength={600}
											defaultValue={review.focus}
											aria-label={t("paperReview.focus")}
											placeholder={t("paperReview.focus")}
											onKeyDown={(event) => {
												if (
													event.key === "Enter" &&
													!event.nativeEvent.isComposing
												)
													event.preventDefault();
											}}
										/>
									</QuestionnaireItem>
									{ready.source.audit && (
										<Label className="items-start gap-2 break-all text-xs leading-relaxed font-normal">
											<Checkbox
												name="audit"
												defaultChecked
												className="mt-0.5"
											/>
											<span>
												{t("paperReview.auditSignals")}
												<span className="block whitespace-pre-line text-muted-foreground">
													{ready.source.audit}
												</span>
											</span>
										</Label>
									)}
									<div className="flex items-start gap-2 text-xs leading-relaxed text-muted-foreground">
										<ShieldCheck className="mt-0.5 size-4 shrink-0" />
										<p>
											{t("paperReview.privacy")}
											{ready.install && (
												<span className="block">
													{t("paperReview.install")}
												</span>
											)}
										</p>
									</div>
								</div>
								<DialogFooter className="flex-row items-center">
									{ready.history.length > 0 && (
										<div className="mr-auto flex min-w-0 items-center gap-1">
											<Button
												variant="outline"
												type="button"
												disabled={review.busy}
												title={ready.history[0].title}
												onClick={() => resume(ready.history[0].id)}
											>
												<History />
												{t("paperReview.resume")}
											</Button>
											{ready.history.length > 1 && (
												<DropdownMenu>
													<DropdownMenuTrigger asChild>
														<Button
															variant="ghost"
															type="button"
															size="icon"
															aria-label={t("paperReview.history")}
															title={t("paperReview.history")}
															disabled={review.busy}
														>
															<ChevronDown />
														</Button>
													</DropdownMenuTrigger>
													<DropdownMenuContent
														align="start"
														className="w-80 max-w-[85vw]"
													>
														{ready.history.map((entry) => (
															<DropdownMenuItem
																key={entry.id}
																onSelect={() => resume(entry.id)}
															>
																<span className="shrink-0 text-xs tabular-nums text-muted-foreground">
																	{new Date(entry.at).toLocaleString(
																		undefined,
																		{ dateStyle: "short", timeStyle: "short" },
																	)}
																</span>
																<span className="truncate">{entry.title}</span>
															</DropdownMenuItem>
														))}
													</DropdownMenuContent>
												</DropdownMenu>
											)}
										</div>
									)}
									<QuestionnaireSubmit
										disabled={review.busy}
										className="min-h-8"
									>
										{review.busy && <Spinner />}
										{t(
											ready.history.length
												? "paperReview.restart"
												: "paperReview.start",
										)}
									</QuestionnaireSubmit>
								</DialogFooter>
							</Questionnaire>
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
