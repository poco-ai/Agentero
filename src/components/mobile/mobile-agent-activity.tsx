import { ChevronLeft, ChevronRight } from "lucide-react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
	type AskUserQuestion,
	elicitationContentFromAnswers,
	questionsFromAskUserDtos,
	questionsFromElicitationFields,
} from "@/lib/agent/chat-state";
import type { Activity, PendingInput } from "./hooks/use-mobile-agent-chat";
import { MobileSheet } from "./mobile-sheet";

export function RunDetails({ activity }: { activity: Activity }) {
	const { t } = useTranslation("mobile");
	const { usage, files, tools, plan, status, error } = activity;
	const label = (status?: string | null) =>
		status === "completed"
			? t("agentExtra.completed")
			: status === "failed"
				? t("agentExtra.failed")
				: status === "in_progress"
					? t("agentExtra.running")
					: t("agentExtra.waiting");
	const completed = status === "completed";
	const details = usage || files?.length || tools.length || plan;
	if (!details && !error && status !== "cancelled") return null;
	return (
		<div className="text-sm [overflow-wrap:anywhere]">
			{error && (
				<p
					role="alert"
					className="select-text whitespace-pre-wrap text-destructive"
				>
					{t("agentExtra.failed")} · {error}
				</p>
			)}
			{status === "cancelled" && (
				<p role="status" className="text-muted-foreground">
					{t("agentExtra.cancelled")}
				</p>
			)}
			{details && (
				<details className="text-muted-foreground">
					<summary className="min-h-11 cursor-pointer py-3">
						{t("agentExtra.activity")}
						{completed && ` · ${t("agentExtra.completed")}`}
					</summary>
					<div className="space-y-2 border-l-2 pl-3">
						{plan?.entries.map((entry) => (
							<p key={entry.content}>
								{label(entry.status)} · {entry.content}
							</p>
						))}
						{tools.map((tool) => (
							<p key={tool.toolCallId}>
								{label(tool.status)} ·{" "}
								{tool.title || tool.kind || tool.toolCallId}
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
			)}
		</div>
	);
}

type Choice = { selected: string[]; text: string };
type Answers = Record<number, Choice>;

function Question({
	question,
	choice = { selected: [], text: "" },
	onChange,
}: {
	question: AskUserQuestion;
	choice?: Choice;
	onChange: (choice: Choice) => void;
}) {
	const { t } = useTranslation("agent");
	const name = useId();
	const { selected, text } = choice;
	const { options, multiSelect, allowOther } = question;
	return (
		<fieldset className="min-w-0">
			<legend className="mb-1 font-medium">{question.question}</legend>
			{options.map(({ label, description }) => (
				<label key={label} className="flex min-h-11 items-center gap-3 py-2">
					<input
						name={name}
						type={multiSelect ? "checkbox" : "radio"}
						className="size-5 shrink-0 accent-primary"
						checked={selected.includes(label)}
						onChange={(event) => {
							if (!multiSelect) onChange({ selected: [label], text: "" });
							else
								onChange({
									selected: event.target.checked
										? [...selected, label]
										: selected.filter((item) => item !== label),
									text,
								});
						}}
					/>
					<span>
						{label}
						{description && (
							<span className="block text-muted-foreground text-sm">
								{description}
							</span>
						)}
					</span>
				</label>
			))}
			{(!options.length || allowOther) && (
				<Input
					className="mt-2 h-11 text-base"
					aria-label={question.question}
					placeholder={
						options.length
							? t("askUserQuestion.other")
							: t("askUserQuestion.freeTextPlaceholder")
					}
					value={text}
					onChange={(event) =>
						onChange({
							selected: multiSelect ? selected : [],
							text: event.target.value,
						})
					}
				/>
			)}
		</fieldset>
	);
}

function ReviewRequest({
	input,
	disabled,
	answers,
	setAnswers,
	submit,
}: {
	input: PendingInput;
	disabled: boolean;
	answers: Answers;
	setAnswers: (answers: Answers) => void;
	submit: (body: Record<string, unknown>) => void;
}) {
	const { t } = useTranslation(["mobile", "agent"]);
	if ("options" in input) {
		const allow = input.options.find((option) => option.kind === "allow_once");
		const reject = input.options.find(
			(option) => option.kind === "reject_once",
		);
		return (
			<>
				<div className="space-y-2 select-text whitespace-pre-wrap">
					<p className="font-medium">{input.title}</p>
					{input.host && (
						<p>{t("agent:permission.remoteHost", { host: input.host })}</p>
					)}
					{input.paths?.map((path) => (
						<code key={path} className="block text-sm">
							{path}
						</code>
					))}
				</div>
				{allow ? (
					<Button
						className="min-h-11"
						variant="outline"
						disabled={disabled}
						onClick={() => submit({ optionId: allow.optionId })}
					>
						{t("agent:permission.kind.allowOnce")}
					</Button>
				) : (
					<p className="text-muted-foreground">{t("agentExtra.desktop")}</p>
				)}
				<Button
					className="min-h-11"
					variant="secondary"
					disabled={disabled}
					onClick={() => submit({ optionId: reject?.optionId ?? null })}
				>
					{t("agent:permission.kind.rejectOnce")}
				</Button>
			</>
		);
	}
	const questions =
		"questions" in input
			? questionsFromAskUserDtos(input.questions)
			: questionsFromElicitationFields(input.fields);
	const values = questions.map((question, index) => {
		const choice = answers[index];
		const parts = choice
			? [...choice.selected, choice.text.trim()].filter(Boolean)
			: [];
		return question.multiSelect ? parts : (parts[0] ?? "");
	});
	const valid = questions.every(
		(question, i) => question.required === false || values[i]?.length,
	);
	return (
		<>
			{"message" in input && (
				<p className="select-text whitespace-pre-wrap">{input.message}</p>
			)}
			{questions.map((question, index) => (
				<Question
					key={question.id ?? question.question}
					question={question}
					choice={answers[index]}
					onChange={(choice) => setAnswers({ ...answers, [index]: choice })}
				/>
			))}
			{questions.length ? (
				<Button
					className="min-h-11"
					disabled={disabled || !valid}
					onClick={() =>
						submit(
							"fields" in input
								? {
										action: "accept",
										content: elicitationContentFromAnswers(questions, values),
									}
								: {
										action: "accept",
										answers: values.map((value) =>
											Array.isArray(value) ? value.join(", ") : value,
										),
									},
						)
					}
				>
					{t("agent:askUserQuestion.submit")}
				</Button>
			) : (
				<p className="text-muted-foreground">{t("agentExtra.desktop")}</p>
			)}
			<Button
				className="min-h-11"
				variant="ghost"
				disabled={disabled}
				onClick={() => submit({ action: "cancel" })}
			>
				{t("agentDesign.cancelRequest")}
			</Button>
		</>
	);
}

export function AgentReview({
	pending,
	active,
	disabled,
	respond,
}: {
	pending: PendingInput[];
	active: boolean;
	disabled: boolean;
	respond: (
		input: PendingInput,
		body: Record<string, unknown>,
	) => Promise<boolean>;
}) {
	const { t } = useTranslation(["mobile", "agent"]);
	const [open, setOpen] = useState(false);
	const [selected, setSelected] = useState<string | null>(null);
	const [answers, setAnswers] = useState(new Map<string, Answers>());
	const input = pending.find((item) => item.requestId === selected);
	const label = t("agentExtra.pending", { count: pending.length });
	const submit = async (body: Record<string, unknown>) => {
		if (input && (await respond(input, body))) {
			setSelected((id) => (id === input.requestId ? null : id));
			setAnswers((current) => {
				const next = new Map(current);
				next.delete(input.requestId);
				return next;
			});
		}
	};
	return (
		<>
			<Button
				variant="secondary"
				className="mx-3 min-h-11 rounded-full"
				onClick={() => setOpen(true)}
			>
				{label}
				<ChevronRight aria-hidden />
			</Button>
			<MobileSheet
				open={active && open}
				onOpenChange={setOpen}
				onBack={() => {
					if (input) {
						setSelected(null);
						return false;
					}
					setOpen(false);
				}}
				title={
					input
						? "options" in input
							? t("agent:permission.title")
							: t("agentExtra.review")
						: label
				}
				fullScreen
				className="text-base [overflow-wrap:anywhere]"
			>
				{input ? (
					<>
						<Button
							variant="ghost"
							className="min-h-11 justify-self-start"
							onClick={() => setSelected(null)}
						>
							<ChevronLeft aria-hidden />
							{label}
						</Button>
						<ReviewRequest
							key={input.requestId}
							input={input}
							disabled={disabled}
							answers={answers.get(input.requestId) ?? {}}
							setAnswers={(value) =>
								setAnswers((prev) => new Map(prev).set(input.requestId, value))
							}
							submit={(body) => void submit(body)}
						/>
					</>
				) : (
					<ul className="divide-y">
						{pending.map((item) => (
							<li key={item.requestId}>
								<button
									type="button"
									className="flex min-h-11 w-full items-center justify-between gap-3 py-3 text-left active:opacity-60"
									onClick={() => setSelected(item.requestId)}
								>
									<span>
										<span className="block text-muted-foreground text-sm">
											{"options" in item
												? t("agent:permission.title")
												: t("agentDesign.question")}
										</span>
										<span className="line-clamp-3">
											{"title" in item
												? item.title
												: "message" in item
													? item.message
													: item.questions[0]?.question}
										</span>
										{"options" in item && (item.host || item.paths?.length) ? (
											<span className="line-clamp-2 text-muted-foreground text-sm">
												{[item.host, item.paths?.[0]]
													.filter(Boolean)
													.join(" · ")}
											</span>
										) : null}
									</span>
									<ChevronRight
										aria-hidden
										className="size-5 shrink-0 text-muted-foreground"
									/>
								</button>
							</li>
						))}
					</ul>
				)}
			</MobileSheet>
		</>
	);
}
