import { nextLineId } from "@/lib/agent/ids";
import type { AgentDescriptor } from "./api";
import { type ChatLine, findLastStreamingAgentIndex } from "./chat-state";
import {
	extractImageIds,
	extractMentionPaths,
	extractSelectionTokens,
	extractSkillIds,
	stripInlineTokens,
} from "./composer-inline-tokens";
import { matchAcpCommandDraft } from "./prompt-references";
import type { AcpCommand } from "./slash-commands";

export { findLastStreamingAgentIndex };

export type SteerableQueuedPrompt = {
	editText?: string;
	delivery?: "sending" | "failed";
	text: string;
	contextPaths: readonly string[];
	passiveFilePath?: string | null;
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
	if (text === "/swarm" || text.startsWith("/swarm ")) return false;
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
		extractSkillIds(textRaw).length > 0 ||
		extractImageIds(textRaw).length > 0
	) {
		return false;
	}
	return true;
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
			id: nextLineId("agent"),
			kind: "agent",
			parts: [],
			streaming: true,
			steeredContinuation: true,
		},
	];
}

/** Shared gate for queued items in both the queue UI and `steerQueued`. */
export function isQueuedPromptSteerable(
	item: SteerableQueuedPrompt,
	options: {
		slashCommands?: AcpCommand[];
		passiveFilePath?: string | null;
	} = {},
): boolean {
	if (
		item.editText !== undefined ||
		item.delivery ||
		item.selections.length > 0
	)
		return false;
	const isAcpCommand =
		matchAcpCommandDraft(options.slashCommands ?? [], item.text) !== null;
	// A queued prompt keeps the open file from enqueue time, even when
	// explicitly null. Only legacy snapshots lack the field entirely.
	const { passiveFilePath = options.passiveFilePath } = item;
	const hasExplicitContextPath = item.contextPaths.some(
		(path) => path !== passiveFilePath,
	);
	return canSteerComposerText(item.text, {
		hasMentionedPaths: hasExplicitContextPath,
		hasSelectedSkills: item.skillIds.length > 0,
		hasVisualDrafts: item.visualDrafts.length > 0,
		hasAttachments: (item.images?.length ?? 0) > 0,
		isAcpCommand,
	});
}
