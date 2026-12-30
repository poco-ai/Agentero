/**
 * Composer pieces that read the `usePromptInputAttachments` context — they must
 * stay rendered inside the `PromptInput` provider subtree.
 */
import { ListPlus, SendHorizontal } from "lucide-react";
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
	canSubmitBase,
	switching,
	submitting,
	activeTabIsRunning,
	hasQueuedMessages,
	onCancelRun,
}: {
	canSubmitBase: boolean;
	switching: boolean;
	submitting: boolean;
	activeTabIsRunning: boolean;
	hasQueuedMessages?: boolean;
	onCancelRun: () => void;
}) {
	const { t } = useTranslation(["agent", "aiElements"]);
	const attachments = usePromptInputAttachments();
	const canSubmit = canSubmitBase || attachments.files.length > 0;
	const willQueue = activeTabIsRunning || hasQueuedMessages;
	const action = willQueue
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
					{willQueue ? <ListPlus aria-hidden /> : undefined}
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
	const hasAttachments = attachments.files.length > 0;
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
