import type { AgentDescriptor, AgentSteerOutcome } from "./api";
import type { ChatLine } from "./chat-state";
import {
	extractMentionPaths,
	extractSelectionTokens,
	extractSkillIds,
	stripInlineTokens,
} from "./composer-inline-tokens";
import { type AcpCommand, matchAcpCommandText } from "./slash-commands";

export type SteerableQueuedPrompt = {
	text: string;
	contextPaths: readonly string[];
	skillIds: readonly string[];
	selections: readonly unknown[];
	visualDrafts: readonly unknown[];
	images?: readonly unknown[];
};

/** The steer action only appears for a live turn whose agent supports steering. */
export function canSteerRun(
	running: boolean,
	agent: Pick<AgentDescriptor, "supportsSteering"> | null | undefined,
	steeringReady: boolean,
): boolean {
	return running && steeringReady && Boolean(agent?.supportsSteering);
}

/**
 * Steering sends plain text through `_session/steering` without envelope
 * attachments, skills, mentions, selections, visual crops, or slash commands.
 */
export function canSteerComposerText(
	textRaw: string,
	context: {
		hasMentionedPaths: boolean;
		hasSelectedSkills: boolean;
		hasVisualDrafts: boolean;
		hasAttachments: boolean;
		isAcpCommand?: boolean;
	},
): boolean {
	const text = stripInlineTokens(textRaw).trim();
	if (!text) return false;
	if (text === "/fork" || text.startsWith("/fork ")) return false;
	if (context.isAcpCommand) return false;
	if (
		context.hasMentionedPaths ||
		context.hasSelectedSkills ||
		context.hasVisualDrafts ||
		context.hasAttachments
	) {
		return false;
	}
	if (
		extractSelectionTokens(textRaw).length > 0 ||
		extractMentionPaths(textRaw).length > 0 ||
		extractSkillIds(textRaw).length > 0
	) {
		return false;
	}
	return true;
}

export type SteerUiAction = "append-injected" | "queue" | "keep-draft";

export function steeringUiAction(outcome: AgentSteerOutcome): SteerUiAction {
	switch (outcome) {
		case "injected":
			return "append-injected";
		case "promptRequired":
			return "queue";
		case "failed":
			return "keep-draft";
	}
}

/** Append an accepted mid-turn steer as a user line without opening a new assistant line. */
export function appendInjectedSteer(
	lines: ChatLine[],
	userLine: ChatLine,
): ChatLine[] {
	return [...lines, userLine];
}

/**
 * Locate the active streaming assistant line even when injected user steer
 * lines were appended after it during the same turn.
 */
export function findLastStreamingAgentIndex(
	lines: readonly ChatLine[],
): number {
	for (let index = lines.length - 1; index >= 0; index -= 1) {
		const line = lines[index];
		if (line?.kind === "agent" && line.streaming) return index;
	}
	return -1;
}

/** Shared gate for queued items in both the queue UI and `steerQueued`. */
export function isQueuedPromptSteerable(
	item: SteerableQueuedPrompt,
	options: {
		slashCommands?: AcpCommand[];
		passiveFilePath?: string | null;
	} = {},
): boolean {
	if (item.selections.length > 0) return false;
	const isAcpCommand =
		matchAcpCommandText(
			options.slashCommands ?? [],
			stripInlineTokens(item.text).trim(),
		) !== null;
	const hasExplicitContextPath = item.contextPaths.some(
		(path) => path !== options.passiveFilePath,
	);
	return canSteerComposerText(item.text, {
		hasMentionedPaths: hasExplicitContextPath,
		hasSelectedSkills: item.skillIds.length > 0,
		hasVisualDrafts: item.visualDrafts.length > 0,
		hasAttachments: (item.images?.length ?? 0) > 0,
		isAcpCommand,
	});
}
