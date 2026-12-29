/**
 * Composer pieces that read the `usePromptInputAttachments` context — they must
 * stay rendered inside the `PromptInput` provider subtree.
 */
import { ImageIcon, ListPlus, SendHorizontal, Workflow, X } from "lucide-react";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	PromptInputButton,
	PromptInputSubmit,
	usePromptInputAttachments,
} from "@/components/agent/composer/prompt-input";
import { ContextPathIcon } from "@/components/agent/context-path-icon";
import {
	Attachment,
	AttachmentAction,
	AttachmentActions,
	AttachmentContent,
	AttachmentGroup,
	AttachmentMedia,
	AttachmentTitle,
	AttachmentTrigger,
} from "@/components/ui/attachment";
import {
	COMPOSER_IMAGE_MAX_BYTES,
	COMPOSER_IMAGE_MAX_FILES,
	pickComposerImageFiles,
} from "@/lib/agent/prompt-image";
import { canSteerComposerText } from "@/lib/agent/steering";
import { cn } from "@/lib/core/utils";
import { notifyError } from "@/lib/platform/notify";
import { openMentionTarget } from "@/lib/workspace/actions/mention-open";

/** Automatic file context and pending images share one horizontal, removable list. */
export function ComposerAttachments({
	compact,
	inline,
	starter,
	onClearStarter,
	path,
	onRemoveFile,
	labelForPath,
	directoryPaths,
	paperPaths,
}: {
	compact: boolean;
	inline?: boolean;
	starter?: string;
	onClearStarter: () => void;
	path: string | null;
	onRemoveFile: () => void;
	labelForPath: (path: string) => string;
	directoryPaths: ReadonlySet<string>;
	paperPaths: ReadonlySet<string>;
}) {
	const { t } = useTranslation("agent");
	const attachments = usePromptInputAttachments();
	const file = path;
	const task = !compact && starter;
	if (!attachments.files.length && !file && !task) return null;
	const label = file ? labelForPath(file) : "";
	return (
		<AttachmentGroup
			className={cn(
				"mb-1.5 w-full shrink-0 snap-none gap-1.5 p-0.5",
				compact && "mb-0 w-auto max-w-[32%] gap-1",
				inline &&
					"@min-[30rem]/composer:mb-0 @min-[30rem]/composer:w-auto @min-[30rem]/composer:max-w-[42%]",
			)}
		>
			{(task || file) && (
				<div className="flex min-w-0 max-w-full shrink-0 gap-1.5">
					{task && (
						<Attachment
							size="xs"
							className={cn(
								"h-7 min-w-0 flex-nowrap gap-1 bg-muted/40",
								file && "max-w-[52%]",
							)}
						>
							<Workflow className="size-3.5 text-muted-foreground" />
							<AttachmentContent>
								<AttachmentTitle>{task}</AttachmentTitle>
							</AttachmentContent>
							<AttachmentTrigger
								onClick={onClearStarter}
								aria-label={t("zen.welcome.removeStarter", { task })}
								title={t("zen.welcome.removeStarter", { task })}
							/>
							<X className="size-3.5 text-muted-foreground" />
						</Attachment>
					)}
					{file && (
						<Attachment
							size="xs"
							className={cn(
								"h-7 min-w-0 shrink flex-nowrap gap-1 bg-muted/40 pr-0.5!",
								compact &&
									"@max-[30rem]/composer:size-7 @max-[30rem]/composer:justify-center @max-[30rem]/composer:p-0!",
							)}
						>
							<ContextPathIcon
								path={file}
								directoryPaths={directoryPaths}
								paperPaths={paperPaths}
							/>
							<AttachmentContent
								className={compact ? "@max-[30rem]/composer:hidden" : undefined}
							>
								<AttachmentTitle>{label}</AttachmentTitle>
							</AttachmentContent>
							<AttachmentTrigger
								aria-label={t("composer.openContext", { file: label })}
								title={file}
								onClick={() => openMentionTarget(file)}
							/>
							<AttachmentActions
								className={compact ? "@max-[30rem]/composer:hidden" : undefined}
							>
								<AttachmentAction
									type="button"
									title={t("composer.removeContext", { file: label })}
									aria-label={t("composer.removeContext", { file: label })}
									onClick={onRemoveFile}
								>
									<X className="size-3.5" />
								</AttachmentAction>
							</AttachmentActions>
						</Attachment>
					)}
				</div>
			)}
			{attachments.files.map((file) => {
				const label = file.filename?.trim() || t("composer.attachedImage");
				const thumb = file.url || null;
				return (
					<Attachment
						key={file.id}
						size="xs"
						className={cn(
							"inline-flex items-center border bg-muted/20 text-foreground text-xs transition-colors hover:bg-muted",
							compact
								? "size-7 min-w-0 shrink-0 justify-center rounded-full p-0"
								: "h-7 min-w-0 max-w-full flex-nowrap gap-1.5 px-1.5 pr-2",
						)}
						title={t("composer.removeAttachedImage")}
					>
						<AttachmentTrigger
							aria-label={`${t("composer.removeAttachedImage")} · ${label}`}
							onClick={() => attachments.remove(file.id)}
						/>
						<AttachmentMedia variant="image" className="size-5!">
							{thumb ? (
								<img
									src={thumb}
									alt=""
									className={cn(
										"shrink-0 object-cover",
										compact ? "size-5 rounded-full" : "size-5 rounded",
									)}
								/>
							) : (
								<ImageIcon className="size-3.5 shrink-0 text-muted-foreground" />
							)}
						</AttachmentMedia>
						{compact ? null : (
							<>
								<AttachmentContent className="max-w-[10rem]">
									<AttachmentTitle title={label}>{label}</AttachmentTitle>
								</AttachmentContent>
								<X className="size-3 shrink-0 text-muted-foreground" />
							</>
						)}
					</Attachment>
				);
			})}
		</AttachmentGroup>
	);
}

/** Shared by the "+" menu image row; must run inside the PromptInput subtree. */
export function useComposerImageAttach(disabled?: boolean) {
	const { t } = useTranslation("agent");
	const attachments = usePromptInputAttachments();
	const [picking, setPicking] = useState(false);

	const attachImages = useCallback(async () => {
		if (disabled || picking) return;
		const remaining = Math.max(
			0,
			COMPOSER_IMAGE_MAX_FILES - attachments.files.length,
		);
		if (remaining <= 0) {
			notifyError(t("composer.imageMaxFilesError"));
			return;
		}
		setPicking(true);
		try {
			// Desktop: native dialog with hard extension filters (PDF greyed out /
			// not listed). Non-Tauri: fall back to HTML file input + accept.
			const picked = await pickComposerImageFiles({
				remainingSlots: remaining,
				title: t("composer.attachImage"),
				filterName: t("composer.imageFilter"),
			});
			if (picked === null) {
				attachments.openFileDialog();
				return;
			}
			if (picked.length === 0) return;
			const oversized = picked.filter(
				(file) => file.size > COMPOSER_IMAGE_MAX_BYTES,
			);
			const sized = picked.filter(
				(file) => file.size <= COMPOSER_IMAGE_MAX_BYTES,
			);
			if (oversized.length && sized.length === 0) {
				notifyError(t("composer.imageMaxSizeError"));
				return;
			}
			if (oversized.length) {
				notifyError(t("composer.imageMaxSizeError"));
			}
			if (sized.length) {
				attachments.add(sized);
			}
		} catch (error) {
			notifyError(
				error instanceof Error ? error.message : t("composer.imagePickFailed"),
			);
		} finally {
			setPicking(false);
		}
	}, [attachments, disabled, picking, t]);

	return { attachImages, picking };
}

export function ComposerSubmitControl({
	canSubmitBase,
	switching,
	submitting,
	activeTabIsRunning,
	onCancelRun,
}: {
	canSubmitBase: boolean;
	switching: boolean;
	submitting: boolean;
	activeTabIsRunning: boolean;
	onCancelRun: () => void;
}) {
	const { t } = useTranslation(["agent", "aiElements"]);
	const attachments = usePromptInputAttachments();
	const canSubmit = canSubmitBase || attachments.files.length > 0;
	const action = activeTabIsRunning
		? t("composer.queueSubmit")
		: t("aiElements:promptInput.submit");
	return (
		<>
			{activeTabIsRunning && (
				<PromptInputSubmit
					status="streaming"
					onStop={onCancelRun}
					title={t("aiElements:promptInput.stop")}
					className="size-7 shrink-0 rounded-full"
				/>
			)}
			{(!activeTabIsRunning || canSubmit) && (
				<PromptInputSubmit
					className="size-7 shrink-0 rounded-full"
					status={submitting && !activeTabIsRunning ? "submitted" : "ready"}
					variant={activeTabIsRunning ? "secondary" : "default"}
					disabled={switching || submitting || !canSubmit}
					aria-label={action}
					title={action}
				>
					{activeTabIsRunning ? <ListPlus aria-hidden /> : undefined}
				</PromptInputSubmit>
			)}
		</>
	);
}

/** Explicit mid-turn steering button; hidden unless the agent & draft qualify. */
export function ComposerSteerControl({
	canSteerRun,
	composerText,
	hasMentionedPaths,
	hasSelectedSkills,
	hasVisualDrafts,
	isAcpCommand,
	steering,
	onSteer,
}: {
	canSteerRun: boolean;
	composerText: string;
	hasMentionedPaths: boolean;
	hasSelectedSkills: boolean;
	hasVisualDrafts: boolean;
	isAcpCommand: boolean;
	steering: boolean;
	onSteer: () => void;
}) {
	const { t } = useTranslation("agent");
	const attachments = usePromptInputAttachments();
	if (
		!canSteerRun ||
		!canSteerComposerText(composerText, {
			hasMentionedPaths,
			hasSelectedSkills,
			hasVisualDrafts,
			hasAttachments: attachments.files.length > 0,
			isAcpCommand,
		})
	) {
		return null;
	}
	return (
		<PromptInputButton
			type="button"
			className="size-7 shrink-0 text-foreground"
			disabled={steering}
			onClick={onSteer}
			tooltip={t("composer.steerNow")}
			aria-label={t("composer.steerNow")}
			aria-busy={steering}
		>
			<SendHorizontal className="size-3.5" aria-hidden />
		</PromptInputButton>
	);
}
