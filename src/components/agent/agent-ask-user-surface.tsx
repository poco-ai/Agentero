/**
 * Structured ask-user UI (elicitation / Grok ext / tool-promote).
 * While active, replaces the bottom composer (mutually exclusive with free-text input).
 */
import { useMemo } from "react";
import { AskUserQuestionForm } from "@/components/agent/ask-user-question-form";
import type { AskUserRequest, ElicitationRequest } from "@/lib/agent";
import { respondAskUser, respondElicitation } from "@/lib/agent/api";
import {
	type AskUserAnswer,
	type AskUserQuestion,
	elicitationContentFromAnswers,
	formatAskUserAnswers,
	questionsFromAskUserDtos,
	questionsFromElicitationFields,
	type ToolAskUserRequest,
} from "@/lib/agent/chat-state";

/** True when the panel should show a questionnaire and hide the composer. */
export function isAskUserSurfaceActive(input: {
	elicitationRequest: ElicitationRequest | null;
	askUserRequest: AskUserRequest | null;
	toolAskUserRequest: ToolAskUserRequest | null;
}): boolean {
	if (
		input.elicitationRequest &&
		questionsFromElicitationFields(input.elicitationRequest.fields).length > 0
	) {
		return true;
	}
	if (
		input.askUserRequest &&
		questionsFromAskUserDtos(input.askUserRequest.questions).length > 0
	) {
		return true;
	}
	return Boolean(
		input.toolAskUserRequest && input.toolAskUserRequest.questions.length > 0,
	);
}

export function AgentAskUserSurface({
	elicitationRequest,
	onElicitationResolved,
	askUserRequest,
	onAskUserResolved,
	toolAskUserRequest,
	onToolAskUserResolved,
	onAnswerToolAskUser,
	onRecordAskUserAnswers,
	disabled = false,
	className,
}: {
	elicitationRequest: ElicitationRequest | null;
	onElicitationResolved: () => void;
	askUserRequest: AskUserRequest | null;
	onAskUserResolved: () => void;
	toolAskUserRequest: ToolAskUserRequest | null;
	onToolAskUserResolved: () => void;
	onAnswerToolAskUser: (input: {
		answer: string;
		toolCallId: string;
		questions: AskUserQuestion[];
		answers: AskUserAnswer[];
	}) => Promise<boolean>;
	/** Persist the answered/cancelled questionnaire on the matching transcript tool card. */
	onRecordAskUserAnswers: (input: {
		sessionId: string;
		toolCallId: string | null | undefined;
		questions: AskUserQuestion[];
		answers?: AskUserAnswer[];
		cancelled?: boolean;
	}) => void;
	disabled?: boolean;
	className?: string;
}) {
	const elicitationQuestions = useMemo(
		() =>
			elicitationRequest
				? questionsFromElicitationFields(elicitationRequest.fields)
				: [],
		[elicitationRequest],
	);
	const askUserQuestions = useMemo(
		() =>
			askUserRequest ? questionsFromAskUserDtos(askUserRequest.questions) : [],
		[askUserRequest],
	);

	// Render only the highest-priority form. Keying by request isolates the
	// upstream answer state, even when successive requests have identical fields.
	const elicitation = elicitationQuestions.length ? elicitationRequest : null;
	const ask = askUserQuestions.length ? askUserRequest : null;
	const request = elicitation ?? ask ?? toolAskUserRequest;
	if (!request) return null;

	const questions = elicitation
		? elicitationQuestions
		: ask
			? askUserQuestions
			: (toolAskUserRequest?.questions ?? []);
	if (!questions.length) return null;
	const message = elicitation?.message?.trim();
	const record = (answers?: AskUserAnswer[]) =>
		onRecordAskUserAnswers({
			sessionId: request.sessionId,
			toolCallId: request.toolCallId,
			questions,
			...(answers ? { answers } : { cancelled: true }),
		});

	return (
		<AskUserQuestionForm
			key={
				"requestId" in request
					? request.requestId
					: `tool:${request.sessionId}:${request.toolCallId}`
			}
			className={className}
			title={
				message && !/^input\s+requested\.?$/i.test(message)
					? message
					: undefined
			}
			questions={questions}
			disabled={disabled}
			onSubmit={async (answers) => {
				if (elicitation) {
					await respondElicitation({
						requestId: elicitation.requestId,
						action: "accept",
						content: elicitationContentFromAnswers(questions, answers),
					});
				} else if (ask) {
					await respondAskUser({
						requestId: ask.requestId,
						action: "accept",
						answers: answers.map((answer) =>
							Array.isArray(answer) ? answer.join(", ") : answer,
						),
					});
				} else if (toolAskUserRequest) {
					return onAnswerToolAskUser({
						answer: formatAskUserAnswers(questions, answers),
						toolCallId: toolAskUserRequest.toolCallId,
						questions,
						answers,
					});
				}
				record(answers);
				return true;
			}}
			onCancel={async () => {
				if (elicitation) {
					await respondElicitation({
						requestId: elicitation.requestId,
						action: "cancel",
					});
				} else if (ask) {
					await respondAskUser({ requestId: ask.requestId, action: "cancel" });
				}
				record();
			}}
			onResolved={
				elicitation
					? onElicitationResolved
					: ask
						? onAskUserResolved
						: onToolAskUserResolved
			}
		/>
	);
}
