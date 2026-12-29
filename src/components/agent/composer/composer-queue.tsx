import { ArrowRight, Check, Pencil, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	type ComposerInlineImage,
	ComposerInlineInput,
} from "@/components/agent/composer/composer-inline-input";
import {
	Queue,
	QueueItem,
	QueueItemAction,
	QueueItemActions,
	QueueItemContent,
	QueueList,
	QueueSection,
	QueueSectionContent,
	QueueSectionToggle,
} from "@/components/agent/elements/queue";
import { InlineChipText } from "@/components/agent/inline-chip-text";
import type { QueuedPrompt } from "@/components/agent/types";
import { useVaultStore } from "@/hooks/use-app-stores";
import { useImeGuard } from "@/hooks/use-ime-guard";
import type { AgentSkill } from "@/lib/agent/api";
import {
	displaySkillName,
	extractImageIds,
	extractVisualIds,
	hasTranscriptChips,
	inlineMarkupToPlain,
	mentionChipLabel,
	retainTranscriptChips,
	stripInlineTokens,
} from "@/lib/agent/composer-inline-tokens";
import { toPathSet } from "@/lib/agent/context-path-icon";
import {
	type AcpCommand,
	findCommandDescription,
} from "@/lib/agent/slash-commands";
import { isQueuedPromptSteerable } from "@/lib/agent/steering";
import { cn } from "@/lib/core/utils";

export function ComposerQueue({
	messageQueue,
	onRemoveQueuedMessage,
	onUpdateQueuedMessage,
	canSteer,
	steering,
	onSteerQueued,
	slashCommands,
	skills,
	labelForPath,
	onOpenMention,
	passiveFilePath,
	compact = false,
	className,
}: {
	messageQueue: QueuedPrompt[];
	onRemoveQueuedMessage: (id: string) => void;
	onUpdateQueuedMessage?: (id: string, text: string) => void;
	canSteer?: boolean;
	steering?: boolean;
	onSteerQueued?: (id: string) => void;
	slashCommands?: AcpCommand[];
	skills?: readonly AgentSkill[];
	labelForPath?: (path: string) => string;
	onOpenMention?: (path: string) => void;
	passiveFilePath?: string | null;
	compact?: boolean;
	className?: string;
}) {
	const { t } = useTranslation("agent");
	const [editingId, setEditingId] = useState<string | null>(null);
	const [editingDraft, setEditingDraft] = useState("");
	const [editingWithChips, setEditingWithChips] = useState(false);
	const editInputRef = useRef<HTMLInputElement | null>(null);
	const { isBlockedByIme, compositionProps } = useImeGuard();
	const vaultDirPaths = useVaultStore((state) => state.vaultDirPaths);
	const vaultPaperPaths = useVaultStore((state) => state.vaultPaperPaths);
	const directoryPaths = useMemo(
		() => toPathSet(vaultDirPaths),
		[vaultDirPaths],
	);
	const paperPaths = useMemo(
		() => toPathSet(vaultPaperPaths),
		[vaultPaperPaths],
	);
	const skillById = useMemo(
		() => new Map((skills ?? []).map((skill) => [skill.id, skill])),
		[skills],
	);
	const skillLabel = useCallback(
		(skillId: string) =>
			skillById.get(skillId)?.name ?? displaySkillName(skillId),
		[skillById],
	);
	const skillDescription = useCallback(
		(skillId: string) =>
			skillById.get(skillId)?.description?.trim() || undefined,
		[skillById],
	);
	const commandDescription = useCallback(
		(name: string) => findCommandDescription(slashCommands, name),
		[slashCommands],
	);

	useEffect(() => {
		if (!editingId) return;
		if (!messageQueue.some((item) => item.id === editingId)) {
			setEditingId(null);
			setEditingDraft("");
			setEditingWithChips(false);
			return;
		}
		if (!editingWithChips) {
			editInputRef.current?.focus();
		}
	}, [editingId, editingWithChips, messageQueue]);

	if (messageQueue.length === 0) return null;

	const startEdit = (item: QueuedPrompt) => {
		const withChips = hasTranscriptChips(item.text);
		setEditingId(item.id);
		setEditingDraft(item.text);
		setEditingWithChips(withChips);
	};

	const cancelEdit = () => {
		setEditingId(null);
		setEditingDraft("");
		setEditingWithChips(false);
	};

	const commitEdit = (item: QueuedPrompt, canSave: boolean) => {
		if (!canSave) return;
		const nextText = editingWithChips
			? editingDraft.trim()
			: retainTranscriptChips(editingDraft.trim(), item.text);
		onUpdateQueuedMessage?.(item.id, nextText);
		cancelEdit();
	};

	return (
		<Queue
			className={cn(
				"shrink-0 shadow-none",
				compact && "gap-1 px-2.5 py-2",
				className,
			)}
		>
			<QueueSection defaultOpen>
				<QueueSectionToggle aria-label={t("composer.queueToggle")}>
					<div className="flex min-w-0 items-center gap-2">
						<span
							className={cn(
								"font-medium text-foreground",
								compact ? "text-xs" : "text-[13px]",
							)}
						>
							{t("composer.queueLabel")}
						</span>
						<span className="inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-muted px-1.5 font-medium text-[11px] text-muted-foreground tabular-nums">
							{messageQueue.length}
						</span>
					</div>
				</QueueSectionToggle>
				<QueueSectionContent>
					<QueueList className={cn(compact && "mt-0.5")}>
						{messageQueue.map((item) => {
							const imageCount = item.images?.length ?? 0;
							const chipMarkup = hasTranscriptChips(item.text)
								? item.text
								: undefined;
							const queueLabel =
								(chipMarkup
									? inlineMarkupToPlain(chipMarkup, {
											labelForPath,
											skillLabel,
										})
									: stripInlineTokens(item.text).trim()) ||
								(item.visualDrafts.length
									? t("composer.visualAnnotationsTitle", {
											count: item.visualDrafts.length,
										})
									: imageCount > 0
										? t("composer.attachedImagesTitle", {
												count: imageCount,
											})
										: t("composer.visualAnnotation"));
							const steerable =
								Boolean(canSteer) &&
								isQueuedPromptSteerable(item, {
									slashCommands,
									passiveFilePath,
								});
							const isEditing = editingId === item.id;
							const prevInlineVisualIds = new Set(extractVisualIds(item.text));
							const looseVisualCount = item.visualDrafts.filter(
								(draft) => !prevInlineVisualIds.has(draft.id),
							).length;
							const prevInlineImageIds = new Set(extractImageIds(item.text));
							const looseImageCount = (item.images ?? []).filter(
								(image) => !image.id || !prevInlineImageIds.has(image.id),
							).length;
							const inlineImages: ComposerInlineImage[] = (item.images ?? [])
								.filter((image): image is typeof image & { id: string } =>
									Boolean(image.id),
								)
								.map((image) => ({
									id: image.id,
									filename: image.filename,
									mediaType: image.mimeType,
									url: image.data
										? `data:${image.mimeType || "image/png"};base64,${image.data}`
										: undefined,
								}));
							const hasNonTextPayload = editingWithChips
								? looseVisualCount > 0 || looseImageCount > 0
								: Boolean(chipMarkup) ||
									item.visualDrafts.length > 0 ||
									imageCount > 0;
							const canSaveEdit =
								editingDraft.trim().length > 0 || hasNonTextPayload;

							return (
								<QueueItem
									key={item.id}
									className={cn(compact && "py-0.5 text-xs")}
								>
									<div className="flex w-full items-center gap-2">
										{isEditing ? (
											<>
												{editingWithChips ? (
													<div className="min-w-0 flex-1 rounded-md border border-border bg-background/60 px-2 py-0.5 focus-within:border-ring">
														<ComposerInlineInput
															standalone
															compact
															autoFocus
															aria-label={t("composer.queueEdit")}
															value={editingDraft}
															onValueChange={setEditingDraft}
															labelForPath={labelForPath ?? mentionChipLabel}
															skillLabel={skillLabel}
															skillDescription={skillDescription}
															commandDescription={commandDescription}
															onOpenMention={onOpenMention}
															directoryPaths={directoryPaths}
															paperPaths={paperPaths}
															visualDrafts={item.visualDrafts}
															attachedImages={inlineImages}
															className={cn(
																"text-foreground",
																compact ? "text-xs" : "text-sm",
															)}
															onKeyDown={(event) => {
																if (
																	event.key === "Enter" &&
																	!event.shiftKey &&
																	!isBlockedByIme(event)
																) {
																	event.preventDefault();
																	commitEdit(item, canSaveEdit);
																	return;
																}
																if (event.key === "Escape") {
																	event.preventDefault();
																	cancelEdit();
																}
															}}
														/>
													</div>
												) : (
													<input
														ref={editInputRef}
														type="text"
														aria-label={t("composer.queueEdit")}
														className={cn(
															"min-w-0 flex-1 rounded-md border border-border bg-background/60 px-2 py-0.5 text-foreground outline-none focus:border-ring",
															compact ? "text-xs" : "text-sm",
														)}
														value={editingDraft}
														onChange={(event) =>
															setEditingDraft(event.target.value)
														}
														{...compositionProps}
														onKeyDown={(event) => {
															if (
																event.key === "Enter" &&
																!isBlockedByIme(event)
															) {
																event.preventDefault();
																commitEdit(item, canSaveEdit);
																return;
															}
															if (event.key === "Escape") {
																event.preventDefault();
																cancelEdit();
															}
														}}
													/>
												)}
												<QueueItemActions>
													<QueueItemAction
														aria-label={t("composer.queueSave")}
														tooltip={t("composer.queueSave")}
														disabled={!canSaveEdit}
														onClick={() => commitEdit(item, canSaveEdit)}
													>
														<Check className="size-3.5" />
													</QueueItemAction>
													<QueueItemAction
														aria-label={t("composer.queueCancel")}
														tooltip={t("composer.queueCancel")}
														onClick={cancelEdit}
													>
														<X className="size-3.5" />
													</QueueItemAction>
												</QueueItemActions>
											</>
										) : (
											<>
												<QueueItemContent
													title={chipMarkup ? undefined : queueLabel}
												>
													{chipMarkup ? (
														<InlineChipText
															markup={chipMarkup}
															visuals={item.visualDrafts}
															images={item.images}
															onOpenPath={onOpenMention}
															labelForPath={labelForPath}
															skillLabel={skillLabel}
															skillDescription={skillDescription}
															commandDescription={commandDescription}
														/>
													) : (
														queueLabel
													)}
												</QueueItemContent>
												<QueueItemActions>
													{steerable ? (
														<QueueItemAction
															aria-label={t("composer.steerNow")}
															tooltip={t("composer.steerNow")}
															disabled={steering}
															onClick={() => onSteerQueued?.(item.id)}
														>
															<ArrowRight className="size-3.5" />
														</QueueItemAction>
													) : null}
													{onUpdateQueuedMessage ? (
														<QueueItemAction
															aria-label={t("composer.queueEdit")}
															tooltip={t("composer.queueEdit")}
															onClick={() => startEdit(item)}
														>
															<Pencil className="size-3.5" />
														</QueueItemAction>
													) : null}
													<QueueItemAction
														aria-label={t("composer.queueRemove")}
														tooltip={t("composer.queueRemove")}
														className="hover:text-destructive"
														onClick={() => onRemoveQueuedMessage(item.id)}
													>
														<Trash2 className="size-3.5" />
													</QueueItemAction>
												</QueueItemActions>
											</>
										)}
									</div>
								</QueueItem>
							);
						})}
					</QueueList>
				</QueueSectionContent>
			</QueueSection>
		</Queue>
	);
}
