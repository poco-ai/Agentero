import {
	Check,
	ImageIcon,
	ListOrdered,
	Pencil,
	RotateCw,
	SendHorizontal,
	Trash2,
	X,
} from "lucide-react";
import {
	type KeyboardEvent,
	useCallback,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
	type ComposerInlineImage,
	ComposerInlineInput,
} from "@/components/agent/composer/composer-inline-input";
import { PromptInputButton } from "@/components/agent/composer/prompt-input";
import { InlineChipText } from "@/components/agent/inline-chip-text";
import type { QueueAction, QueuedPrompt } from "@/components/agent/types";
import { Badge } from "@/components/ui/badge";
import { CollapsibleContent } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { InputGroup } from "@/components/ui/input-group";
import {
	Item,
	ItemActions,
	ItemContent,
	ItemMedia,
} from "@/components/ui/item";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Spinner } from "@/components/ui/spinner";
import {
	TraceCollapsible,
	TraceCollapsibleTrigger,
	TraceIcon,
	TraceLine,
	TraceTitle,
} from "@/components/ui/trace";
import { useVaultStore } from "@/hooks/use-app-stores";
import { useImeGuard } from "@/hooks/use-ime-guard";
import type { AgentSkill } from "@/lib/agent/api";
import {
	displaySkillName,
	extractImageIds,
	extractVisualIds,
	hasTranscriptChips,
	mentionChipLabel,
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
	onQueueAction,
	disabled,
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
	onQueueAction: (id: string, action: QueueAction) => void;
	disabled?: boolean;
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
	const countId = useId();
	const [expanded, setExpanded] = useState(true);
	const restoreFocus = useRef<string | null>(null);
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

	const paused = messageQueue[0]?.delivery === "failed";
	const editingId = messageQueue.find(
		(item) => item.editText !== undefined,
	)?.id;
	useEffect(() => {
		if (paused || editingId) setExpanded(true);
	}, [paused, editingId]);

	if (!messageQueue.length) return null;
	const single = messageQueue.length === 1;
	const queueLabel = t(paused ? "composer.queuePaused" : "composer.queueLabel");
	const labels = {
		labelForPath: labelForPath ?? mentionChipLabel,
		skillLabel,
		skillDescription,
		commandDescription,
	};
	const previewText = (item: QueuedPrompt, imagesLabel: string) => {
		const text = stripInlineTokens(item.text);
		if (text) return text;
		if (item.images?.length) return imagesLabel;
		if (item.visualDrafts.length) {
			return t("composer.visualAnnotationsTitle", {
				count: item.visualDrafts.length,
			});
		}
		if (item.skillIds[0]) return skillLabel(item.skillIds[0]);
		if (item.contextPaths[0]) return labels.labelForPath(item.contextPaths[0]);
		return t("composer.selection");
	};
	const renderPrompt = (item: QueuedPrompt) => {
		const { editText } = item;
		const editing = editText !== undefined;
		const chips = hasTranscriptChips(item.text);
		const inlineImageIds = item.images?.length
			? extractImageIds(item.text)
			: [];
		const imageCount =
			item.images?.filter(
				(image) => !image.id || !inlineImageIds.includes(image.id),
			).length ?? 0;
		const inlineImages: ComposerInlineImage[] | undefined = editing
			? item.images?.filter((image): image is typeof image & { id: string } =>
					Boolean(image.id),
				)
			: undefined;
		const imagesLabel = t("composer.attachedImagesTitle", {
			count: imageCount,
		});
		const preview = editing || chips ? "" : previewText(item, imagesLabel);
		const steerable =
			canSteer &&
			onSteerQueued &&
			isQueuedPromptSteerable(item, { slashCommands, passiveFilePath });
		// Inline visual references removed during editing won't survive the edit.
		const inlineVisuals =
			editing && item.visualDrafts.length ? extractVisualIds(item.text) : [];
		const canSave =
			editing &&
			(editText.trim() !== "" ||
				imageCount > 0 ||
				item.visualDrafts.some((draft) => !inlineVisuals.includes(draft.id)));

		const finish = (save: boolean) => {
			if (!editing || (save && !canSave)) return;
			restoreFocus.current = item.id;
			onQueueAction(item.id, save ? "save" : "cancel");
		};
		const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
			if (event.key !== "Escape" && (event.key !== "Enter" || event.shiftKey))
				return;
			event.stopPropagation();
			if (isBlockedByIme(event)) return;
			event.preventDefault();
			finish(event.key === "Enter");
		};
		const onChange = (text: string) => onQueueAction(item.id, { edit: text });

		return (
			<li key={item.id}>
				<Item
					size="xs"
					className={cn(
						"flex-nowrap gap-1.5 px-2 py-0.5 text-[13px]",
						compact && "text-xs",
					)}
				>
					{single && !editing && (
						<ItemMedia>
							<Badge
								shape="chip"
								variant={paused ? "destructive" : "secondary"}
							>
								{queueLabel}
							</Badge>
						</ItemMedia>
					)}
					<ItemContent className="min-w-0">
						{editing ? (
							chips || item.text.includes("\n") ? (
								<InputGroup className="h-auto px-2 py-1">
									<ComposerInlineInput
										standalone
										compact
										autoFocus
										aria-label={t("composer.queueEdit")}
										value={editText}
										onValueChange={onChange}
										onKeyDown={onKeyDown}
										{...labels}
										onOpenMention={onOpenMention}
										directoryPaths={directoryPaths}
										paperPaths={paperPaths}
										visualDrafts={item.visualDrafts}
										attachedImages={inlineImages}
										className="h-auto max-h-[min(4lh,12dvh)] flex-none wrap-anywhere text-[13px]"
									/>
								</InputGroup>
							) : (
								<Input
									autoFocus
									aria-label={t("composer.queueEdit")}
									className="h-7 px-2 text-[13px]"
									value={editText}
									onChange={(event) => onChange(event.target.value)}
									onKeyDown={onKeyDown}
									{...compositionProps}
								/>
							)
						) : chips ? (
							<div className="line-clamp-1 wrap-anywhere focus-within:line-clamp-none [&_[data-composer-chip]]:max-w-full">
								<InlineChipText
									markup={item.text}
									visuals={item.visualDrafts}
									images={item.images}
									onOpenPath={onOpenMention}
									{...labels}
								/>
							</div>
						) : (
							<span className="truncate" title={preview}>
								{preview}
							</span>
						)}
					</ItemContent>
					{imageCount > 0 && (editing || item.text.trim()) && (
						<Badge
							variant="secondary"
							shape="chip"
							title={imagesLabel}
							aria-label={imagesLabel}
						>
							<ImageIcon aria-hidden />
							{imageCount}
						</Badge>
					)}
					<ItemActions className="shrink-0 gap-0.5 text-muted-foreground pointer-coarse:[&>button]:size-11">
						{item.delivery === "sending" ? (
							<Spinner
								aria-label={t("composer.queueSending")}
								className="m-1 size-3.5"
							/>
						) : editing ? (
							<>
								<PromptInputButton
									size="icon-xs"
									variant="secondary"
									aria-label={t("composer.queueSave")}
									tooltip={t("composer.queueSave")}
									disabled={!canSave}
									onClick={() => finish(true)}
								>
									<Check className="size-3.5" />
								</PromptInputButton>
								<PromptInputButton
									size="icon-xs"
									aria-label={t("composer.queueCancel")}
									tooltip={t("composer.queueCancel")}
									onClick={() => finish(false)}
								>
									<X className="size-3.5" />
								</PromptInputButton>
							</>
						) : (
							<>
								{item.delivery === "failed" && (
									<PromptInputButton
										size="icon-xs"
										aria-label={t("composer.queueRetry")}
										tooltip={t("composer.queueRetry")}
										onClick={() => onQueueAction(item.id, "retry")}
									>
										<RotateCw className="size-3.5" />
									</PromptInputButton>
								)}
								{steerable && (
									<PromptInputButton
										size="icon-xs"
										aria-label={t("composer.steerNow")}
										tooltip={t("composer.steerNow")}
										disabled={steering}
										onClick={() => onSteerQueued(item.id)}
									>
										<SendHorizontal className="size-3.5" />
									</PromptInputButton>
								)}

								<PromptInputButton
									ref={(node) => {
										if (node && restoreFocus.current === item.id) {
											restoreFocus.current = null;
											node.focus();
										}
									}}
									size="icon-xs"
									aria-label={t("composer.queueEdit")}
									disabled={steering || !!editingId}
									tooltip={t("composer.queueEdit")}
									onClick={() => {
										setExpanded(true);
										onChange(item.text);
									}}
								>
									<Pencil className="size-3.5" />
								</PromptInputButton>
								<PromptInputButton
									size="icon-xs"
									aria-label={t("composer.queueRemove")}
									disabled={steering}
									tooltip={t("composer.queueRemove")}
									className="hover:text-destructive"
									onClick={() => onQueueAction(item.id, "remove")}
								>
									<Trash2 className="size-3.5" />
								</PromptInputButton>
							</>
						)}
					</ItemActions>
				</Item>
			</li>
		);
	};
	return (
		<TraceCollapsible
			inert={disabled}
			className={cn(
				"shrink-0 rounded-xl border bg-card py-1 [@media(max-height:460px)]:flex-row",
				className,
			)}
			open={single || expanded}
			onOpenChange={setExpanded}
		>
			{!single && (
				<TraceCollapsibleTrigger
					aria-label={t("composer.queueToggle")}
					aria-describedby={countId}
					className="w-full shrink-0 justify-between px-2 py-1 hover:bg-muted/60 pointer-coarse:min-h-11 [@media(max-height:460px)]:aria-expanded:w-fit"
				>
					<TraceLine className="gap-1.5 text-xs">
						<TraceIcon>
							<ListOrdered className="size-3.5" />
						</TraceIcon>
						<TraceTitle className="[@media(max-height:460px)]:group-aria-expanded/trace-collapsible-trigger:sr-only">
							{queueLabel}
						</TraceTitle>
						<Badge
							id={countId}
							variant="secondary"
							shape="chip"
							className="tabular-nums"
						>
							{messageQueue.length}
						</Badge>
					</TraceLine>
				</TraceCollapsibleTrigger>
			)}
			<CollapsibleContent className="min-w-0 grow">
				<ScrollArea className="[&_[data-slot=scroll-area-viewport]]:overscroll-contain [&_[data-slot=scroll-area-viewport]>div]:block!">
					<ol
						aria-label={queueLabel}
						className={cn(
							"max-h-[clamp(2.5rem,18dvh,9rem)] [@media(max-height:460px)]:max-h-[2.125rem] pointer-coarse:min-h-[3.125rem]",
							compact && "max-h-[clamp(2.5rem,12dvh,7rem)]",
						)}
					>
						{messageQueue.map(renderPrompt)}
					</ol>
				</ScrollArea>
			</CollapsibleContent>
		</TraceCollapsible>
	);
}
