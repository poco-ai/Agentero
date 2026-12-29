import { ChevronDown } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAgentResponse } from "@/components/agent/hooks/use-agent-response";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
	Questionnaire,
	QuestionnaireActions,
	QuestionnaireChoice,
	QuestionnaireChoiceDescription,
	QuestionnaireChoices,
	QuestionnaireError,
	QuestionnaireInput,
	QuestionnaireItem,
	QuestionnaireNext,
	QuestionnairePrevious,
	QuestionnaireProgress,
	QuestionnaireSkip,
	QuestionnaireSubmit,
	QuestionnaireTitle,
} from "@/components/ui/questionnaire";
import { Spinner } from "@/components/ui/spinner";
import { useImeGuard } from "@/hooks/use-ime-guard";
import type { AskUserAnswer, AskUserQuestion } from "@/lib/agent/chat-state";
import { cn } from "@/lib/core/utils";

/** ACP response adapters consume labels in question order; UI state belongs to Questionnaire. */
export function AskUserQuestionForm({
	questions,
	disabled = false,
	title,
	className,
	onSubmit,
	onCancel,
	onResolved,
}: {
	questions: AskUserQuestion[];
	disabled?: boolean;
	title?: string;
	className?: string;
	onSubmit: (answers: AskUserAnswer[]) => Promise<boolean>;
	onCancel?: () => void | Promise<void>;
	onResolved?: () => void;
}) {
	const { t } = useTranslation("agent");
	const { compositionProps, isBlockedByIme } = useImeGuard();
	const id = useId();
	const [expanded, setExpanded] = useState(true);
	const { respond, busy, status } = useAgentResponse<AskUserAnswer[]>({
		id: `agent-questionnaire:${id}`,
		cancellable: Boolean(onCancel && questions.length),
		disabled,
		onRespond: async (answers) => {
			if (answers !== null) return onSubmit(answers);
			await onCancel?.();
			return true;
		},
		onResolved,
	});
	if (!questions.length) return null;
	const items = questions.map((question, index) => ({
		name: `question-${index}`,
		required: question.required !== false,
		choices: question.options.map((option) => ({
			value: option.label,
			disabled: busy,
		})),
	}));
	const submit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (busy) return;
		// Read before disabling controls: disabled inputs do not belong to FormData.
		const data = new FormData(event.currentTarget);
		const answers = items.map((item, index) => {
			const values = data
				.getAll(item.name)
				.map((value) => String(value).trim())
				.filter(Boolean);
			return questions[index].multiSelect ? values : (values[0] ?? "");
		});
		void respond(answers);
	};
	const label = title || questions[0].question;

	return (
		<Card
			size="sm"
			className={cn(
				"mx-3 mb-3 min-h-0 max-h-[min(75%,34rem)] shrink-0 py-2",
				className,
			)}
		>
			<Collapsible
				open={expanded}
				onOpenChange={setExpanded}
				className="flex min-h-0 flex-col"
			>
				<Questionnaire
					items={items}
					shortcuts="numbers"
					onSubmit={submit}
					{...compositionProps}
					onKeyDownCapture={(event) => {
						// WebKit may finish composition just before the confirming Enter.
						if (event.key === "Enter" && isBlockedByIme(event)) {
							event.stopPropagation();
							if (!event.nativeEvent.isComposing) event.preventDefault();
						} else if (
							event.key === "Escape" &&
							onCancel &&
							!isBlockedByIme(event)
						) {
							event.preventDefault();
							event.stopPropagation();
							if (!event.repeat) void respond(null);
						} else if (busy || !expanded) {
							// Keep hidden choices mounted for draft answers, but ignore hotkeys.
							event.stopPropagation();
						}
					}}
					className="min-h-0 gap-0"
					aria-label={label}
					aria-busy={busy}
				>
					<div className="flex shrink-0 items-center gap-1 px-2">
						<CollapsibleTrigger asChild>
							<Button
								type="button"
								variant="ghost"
								size="sm"
								aria-label={t(
									expanded
										? "askUserQuestion.collapse"
										: "askUserQuestion.expand",
								)}
								className="group min-w-0 shrink px-1 aria-expanded:bg-transparent"
							>
								<ChevronDown className="group-data-[state=closed]:-rotate-90" />
								<span className="truncate">{t("askUserQuestion.title")}</span>
							</Button>
						</CollapsibleTrigger>
						{questions.length > 1 && (
							<QuestionnaireProgress
								className="min-w-0 shrink-0"
								aria-label={label}
								render={(props, state) => (
									<div
										{...props}
										role="progressbar"
										aria-valuetext={t("askUserQuestion.progress", state)}
									>
										{t("askUserQuestion.progress", state)}
									</div>
								)}
							/>
						)}
						{status === "sending" && <Spinner />}
						{onCancel && status !== "sent" && (
							<Button
								type="button"
								variant="ghost"
								size="sm"
								className="ml-auto text-muted-foreground"
								disabled={busy}
								onClick={() => void respond(null)}
							>
								{t("askUserQuestion.cancel")}
							</Button>
						)}
					</div>
					{status === "failed" && (
						<Alert variant="destructive">{t("messages.responseFailed")}</Alert>
					)}
					<CollapsibleContent
						forceMount
						className="flex min-h-0 flex-col data-[state=closed]:hidden"
					>
						<div className="agentero-scroll min-h-0 space-y-2 px-3 py-2 wrap-anywhere">
							{title && (
								<p className="text-sm text-muted-foreground">{title}</p>
							)}
							{questions.map((question, index) => (
								<QuestionnaireItem
									key={items[index].name}
									name={items[index].name}
									required={items[index].required}
									multiple={question.multiSelect}
									className="gap-2"
									aria-disabled={busy}
								>
									<QuestionnaireTitle className="mb-2! text-sm font-semibold">
										{question.question}
										{question.multiSelect && (
											<Badge
												variant="secondary"
												shape="chip"
												className="ml-1.5 align-middle"
											>
												{t("askUserQuestion.multiSelect")}
											</Badge>
										)}
									</QuestionnaireTitle>
									<QuestionnaireError className="mt-0 text-xs">
										{t("askUserQuestion.answerRequired")}
									</QuestionnaireError>
									<QuestionnaireChoices className="gap-1.5">
										{question.options.map((option) => (
											<QuestionnaireChoice
												key={option.label}
												value={option.label}
												disabled={busy}
												className="min-h-9 gap-2 px-2.5 py-2"
											>
												<span className="font-medium">{option.label}</span>
												{option.description && (
													<QuestionnaireChoiceDescription className="text-xs">
														{option.description}
													</QuestionnaireChoiceDescription>
												)}
											</QuestionnaireChoice>
										))}
										{(question.allowOther || !question.options.length) && (
											<QuestionnaireInput
												disabled={busy}
												className="h-9 min-h-9 text-sm data-filled:not-[name]:text-muted-foreground"
												aria-label={
													question.options.length
														? t("askUserQuestion.other")
														: question.question
												}
												placeholder={
													question.options.length
														? t("askUserQuestion.other")
														: t("askUserQuestion.freeTextPlaceholder")
												}
											/>
										)}
									</QuestionnaireChoices>
								</QuestionnaireItem>
							))}
						</div>
						<QuestionnaireActions className="min-h-8 shrink-0 gap-1 border-t px-3 pt-2">
							<QuestionnairePrevious
								variant="ghost"
								className="min-h-8 px-2 text-muted-foreground"
								disabled={busy}
							>
								{t("askUserQuestion.prev")}
							</QuestionnairePrevious>
							<QuestionnaireSkip
								variant="ghost"
								className="min-h-8 px-2 text-muted-foreground"
								disabled={busy}
							>
								{t("askUserQuestion.skip")}
							</QuestionnaireSkip>
							<QuestionnaireNext className="min-h-8 px-2" disabled={busy}>
								{t("askUserQuestion.next")}
							</QuestionnaireNext>
							<QuestionnaireSubmit className="min-h-8 px-2" disabled={busy}>
								{t(
									status === "sent"
										? "askUserQuestion.submitted"
										: "askUserQuestion.submit",
								)}
							</QuestionnaireSubmit>
						</QuestionnaireActions>
					</CollapsibleContent>
				</Questionnaire>
			</Collapsible>
		</Card>
	);
}
