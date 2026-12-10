import { nextLineId } from "@/lib/pdf-visual/ids";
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

/**
 * Insert an accepted mid-turn steer in chronological order.
 *
 * When the active streaming assistant bubble has not received any output yet,
 * place the user steer immediately before it so no empty split bubble appears.
 * Otherwise, freeze the pre-steer assistant bubble and open a fresh
 * continuation bubble beneath the injected user message.
 */
export function appendInjectedSteer(
	lines: ChatLine[],
	userLine: ChatLine,
	continuationLineId?: string,
): ChatLine[] {
	const streamingIndex = findLastStreamingAgentIndex(lines);
	if (streamingIndex < 0) {
		return [...lines, userLine];
	}
	const streamingLine = lines[streamingIndex];
	if (streamingLine?.kind !== "agent") {
		return [...lines, userLine];
	}
	if (streamingLine.parts.length === 0) {
		const next = [...lines];
		next.splice(streamingIndex, 0, userLine);
		return next;
	}
	const next = [...lines];
	next[streamingIndex] = {
		...streamingLine,
		streaming: false,
	};
	return [
		...next,
		userLine,
		{
			id: continuationLineId ?? nextLineId("agent"),
			kind: "agent",
			parts: [],
			streaming: true,
			steeredContinuation: true,
		},
	];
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
