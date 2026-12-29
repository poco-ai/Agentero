/**
 * Composer pieces that read the `usePromptInputAttachments` context — they must
 * stay rendered inside the `PromptInput` provider subtree.
 */
import { SendHorizontal } from "lucide-react";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	PromptInputButton,
	PromptInputSubmit,
	usePromptInputAttachments,
} from "@/components/agent/composer/prompt-input";
import {
	COMPOSER_IMAGE_MAX_BYTES,
	COMPOSER_IMAGE_MAX_FILES,
	pickComposerImageFiles,
} from "@/lib/agent/prompt-image";
import { canSteerComposerText } from "@/lib/agent/steering";
import { cn } from "@/lib/core/utils";
import { notifyError } from "@/lib/platform/notify";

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
	showStopWhileQueuing,
	canSubmitBase,
	activeImageIds,
	switching,
	submitting,
	activeTabIsRunning,
	compact = false,
	className,
	onCancelRun,
}: {
	showStopWhileQueuing?: boolean;
	canSubmitBase: boolean;
	activeImageIds?: readonly string[];
	switching: boolean;
	submitting: boolean;
	activeTabIsRunning: boolean;
	compact?: boolean;
	className?: string;
	onCancelRun: () => void;
}) {
	const attachments = usePromptInputAttachments();
	const hasActiveImages = activeImageIds
		? attachments.files.some((file) => activeImageIds.includes(file.id))
		: attachments.files.length > 0;
	const canSubmit = canSubmitBase || hasActiveImages;
	// Streaming + empty composer → stop; with text/images/drafts → queue follow-up.
	const stop = activeTabIsRunning && !canSubmit;
	const idleEmpty = !stop && !canSubmit;
	return (
		<>
			{showStopWhileQueuing && activeTabIsRunning && canSubmit && (
				<PromptInputSubmit
					status="streaming"
					onStop={onCancelRun}
					size="icon-xs"
					variant="ghost"
					className="size-7 rounded-full"
				/>
			)}
			<PromptInputSubmit
				className={cn(
					// Filled circle: match attach/context footprint (`size-7`); solid fill like ChatGPT send.
					"size-7 shrink-0 rounded-full border-0 shadow-none disabled:opacity-100",
					// Compact: vertically centered in the single-line row.
					// Expanded: footer end. Shared bottom inset via py-2.5 / pb-2.5.
					compact ? "self-center" : "ml-auto",
					idleEmpty
						? "bg-muted text-muted-foreground/55 hover:bg-muted"
						: "bg-foreground text-background hover:bg-foreground/90",
					className,
				)}
				size="icon-xs"
				variant="ghost"
				status={
					stop
						? "streaming"
						: submitting && !activeTabIsRunning
							? "submitted"
							: "ready"
				}
				onStop={stop ? onCancelRun : undefined}
				disabled={switching || (submitting && !activeTabIsRunning) || idleEmpty}
			/>
		</>
	);
}

/** Explicit mid-turn steering button; hidden unless the agent & draft qualify. */
export function ComposerSteerControl({
	canSteerRun,
	composerText,
	activeImageIds,
	hasMentionedPaths,
	hasSelectedSkills,
	hasVisualDrafts,
	isAcpCommand,
	steering,
	onSteer,
}: {
	canSteerRun: boolean;
	composerText: string;
	activeImageIds?: readonly string[];
	hasMentionedPaths: boolean;
	hasSelectedSkills: boolean;
	hasVisualDrafts: boolean;
	isAcpCommand: boolean;
	steering: boolean;
	onSteer: () => void;
}) {
	const { t } = useTranslation("agent");
	const attachments = usePromptInputAttachments();
	const hasAttachments = activeImageIds
		? attachments.files.some((file) => activeImageIds.includes(file.id))
		: attachments.files.length > 0;
	if (
		!canSteerRun ||
		!canSteerComposerText(composerText, {
			hasMentionedPaths,
			hasSelectedSkills,
			hasVisualDrafts,
			hasAttachments,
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
