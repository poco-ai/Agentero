import { useTranslation } from "react-i18next";
import { AskUserQuestionForm } from "@/components/agent/ask-user-question-form";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import {
	elicitationContentFromAnswers,
	questionsFromAskUserDtos,
	questionsFromElicitationFields,
} from "@/lib/agent/chat-state";
import type { Activity, PendingInput } from "./hooks/use-mobile-agent-chat";

export function RunDetails({ activity }: { activity: Activity }) {
	const { t } = useTranslation("mobile");
	const { usage, files, tools, plan } = activity;
	const label = (status?: string | null) =>
		status === "completed"
			? t("agentExtra.completed")
			: status === "failed"
				? t("agentExtra.failed")
				: status === "in_progress"
					? t("agentExtra.running")
					: t("agentExtra.waiting");
	return (
		<details className="mx-4 mb-1 max-h-[25dvh] shrink-0 overflow-y-auto rounded-lg border bg-muted/30 text-sm">
			<summary className="cursor-pointer px-3 py-2">
				{t("agentExtra.activity")} · {t(`agentExtra.${activity.status}`)}
			</summary>
			<div className="space-y-2 border-t p-3 [overflow-wrap:anywhere]">
				{plan?.entries.map((entry) => (
					<p key={entry.content}>
						{label(entry.status)} · {entry.content}
					</p>
				))}
				{tools.map((tool) => (
					<p key={tool.toolCallId}>
						{label(tool.status)} · {tool.title || tool.kind || tool.toolCallId}
					</p>
				))}
				{usage && (
					<p>
						{t("agentExtra.usage", { used: usage.used, size: usage.size })}
						{usage.cost?.amount != null
							? ` · ${usage.cost.amount} ${usage.cost.currency}`
							: ""}
					</p>
				)}
				{files?.length ? (
					<div>
						<h4>{t("agentExtra.files")}</h4>
						{files.map((file) => (
							<code className="block select-text" key={file}>
								{file}
							</code>
						))}
					</div>
				) : null}
			</div>
		</details>
	);
}

export function AgentReview({
	input,
	disabled,
	respond,
	onClose,
}: {
	input: PendingInput;
	disabled: boolean;
	respond: (
		input: PendingInput,
		body: Record<string, unknown>,
	) => Promise<boolean>;
	onClose: () => void;
}) {
	const { t } = useTranslation(["mobile", "agent"]);
	const questions =
		"questions" in input
			? questionsFromAskUserDtos(input.questions)
			: "fields" in input
				? questionsFromElicitationFields(input.fields)
				: [];
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
		>
			<DialogContent className="max-h-[80dvh] max-w-md overflow-auto rounded-lg [overflow-wrap:anywhere]">
				<DialogHeader>
					<DialogTitle>
						{"options" in input
							? t("agent:permission.title")
							: t("agentExtra.review")}
					</DialogTitle>
					<DialogDescription className="select-text whitespace-pre-wrap">
						{"title" in input
							? input.title
							: "message" in input
								? input.message
								: t("agentExtra.pending", { count: 1 })}
					</DialogDescription>
				</DialogHeader>
				{"options" in input ? (
					<div className="grid gap-2">
						{input.host && (
							<p className="text-muted-foreground text-xs">
								{t("agent:permission.remoteHost", { host: input.host })}
							</p>
						)}
						{input.paths?.map((path) => (
							<code
								key={path}
								className="select-text whitespace-pre-wrap rounded-md bg-muted p-2 text-xs"
							>
								{path}
							</code>
						))}
						{input.options
							.filter(
								(option) =>
									option.kind === "allow_once" || option.kind === "reject_once",
							)
							.map((option) => (
								<Button
									key={option.optionId}
									disabled={disabled}
									variant={option.kind === "allow_once" ? "outline" : "default"}
									className="h-auto min-h-11 whitespace-normal"
									onClick={() =>
										void respond(input, { optionId: option.optionId })
									}
								>
									{option.name || option.kind}
								</Button>
							))}
						{!input.options.some((option) => option.kind === "reject_once") && (
							<Button
								variant="outline"
								disabled={disabled}
								onClick={() => void respond(input, { optionId: null })}
							>
								{t("agent:permission.deny")}
							</Button>
						)}
						{!input.options.some((option) => option.kind === "allow_once") && (
							<p className="text-muted-foreground text-sm">
								{t("agentExtra.desktop")}
							</p>
						)}
					</div>
				) : questions.length ? (
					<AskUserQuestionForm
						questions={questions}
						disabled={disabled}
						onSubmit={(answers) =>
							respond(
								input,
								"fields" in input
									? {
											action: "accept",
											content: elicitationContentFromAnswers(
												questions,
												answers,
											),
										}
									: {
											action: "accept",
											answers: answers.map((value) =>
												Array.isArray(value) ? value.join(", ") : value,
											),
										},
							)
						}
						onCancel={() => void respond(input, { action: "cancel" })}
					/>
				) : (
					<p>{t("agentExtra.desktop")}</p>
				)}
				<Button variant="ghost" onClick={onClose}>
					{t("agentExtra.later")}
				</Button>
			</DialogContent>
		</Dialog>
	);
}
