import { ArrowUp, FileText, Square, X } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { type AgentDraft, mergeDraft } from "./agent-draft";
import { MobileSheet } from "./mobile-sheet";
import type { MobileReaderSource } from "./reader-source";

export function AgentSources({
	sources,
	onRemove,
}: {
	sources: MobileReaderSource[];
	onRemove?: (source: MobileReaderSource) => void;
}) {
	const { t } = useTranslation("mobile");
	const [preview, setPreview] = useState<MobileReaderSource | null>(null);
	if (!sources.length) return null;
	return (
		<div className="max-h-[clamp(2.75rem,20cqh,5.5rem)] min-w-0 overflow-y-auto">
			{sources.map((source) => {
				const page = t("readerExtra.pageLabel", { page: source.page });
				return (
					<div
						className="flex items-center gap-1"
						key={JSON.stringify([
							source.path,
							source.sha256,
							source.page,
							source.text,
						])}
					>
						<button
							type="button"
							className="flex min-h-11 min-w-0 flex-1 items-center gap-2 px-2 text-left text-sm active:opacity-60"
							onClick={() => setPreview(source)}
						>
							<FileText className="size-4 shrink-0" aria-hidden />
							<span className="truncate font-medium">{source.title}</span>
							<span className="shrink-0">{page}</span>
						</button>
						{onRemove && (
							<Button
								type="button"
								variant="ghost"
								size="icon"
								className="size-11 rounded-full"
								aria-label={t("agentDesign.removeSource", {
									title: source.title,
									page,
								})}
								onClick={() => onRemove(source)}
							>
								<X aria-hidden />
							</Button>
						)}
					</div>
				);
			})}
			<MobileSheet
				open={Boolean(preview)}
				onOpenChange={(open) => !open && setPreview(null)}
				title={t("agentDesign.source")}
				className="select-text [overflow-wrap:anywhere]"
			>
				{preview && (
					<>
						<div className="space-y-1">
							<h3 className="font-medium">{preview.title}</h3>
							<p className="text-muted-foreground text-sm">
								{t("readerExtra.pageLabel", { page: preview.page })} ·{" "}
								{preview.path}
							</p>
						</div>
						<blockquote className="whitespace-pre-wrap border-l-2 pl-3 leading-relaxed">
							{preview.text}
						</blockquote>
						{preview.truncated && (
							<p className="text-muted-foreground text-sm">
								{t("agentDesign.truncated")}
							</p>
						)}
						{preview.sha256 && (
							<details className="border-t text-muted-foreground text-sm">
								<summary className="min-h-11 cursor-pointer py-3 font-medium">
									{t("readerExtra.version")}
								</summary>
								<p>SHA-256 · {preview.sha256}</p>
							</details>
						)}
					</>
				)}
			</MobileSheet>
		</div>
	);
}

export function DraftChoice({
	draft,
	incoming,
	onChoose,
}: {
	draft: AgentDraft;
	incoming: AgentDraft;
	onChoose: (draft: AgentDraft) => void;
}) {
	const { t } = useTranslation("mobile");
	return (
		<MobileSheet
			open
			onOpenChange={(open) => !open && onChoose(draft)}
			title={t("agentDesign.draftTitle")}
		>
			{[draft, incoming].map((item) => (
				<div className="min-w-0" key={item === draft ? "current" : "incoming"}>
					<h3 className="mb-1 font-medium text-muted-foreground text-sm">
						{item === draft
							? t("readerExtra.draft")
							: t("agentDesign.incoming")}
					</h3>
					<p className="max-h-32 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]">
						{item.text}
					</p>
					<AgentSources sources={item.sources} />
				</div>
			))}
			<div className="grid gap-2">
				<Button
					className="min-h-11"
					onClick={() => onChoose(mergeDraft(draft, incoming))}
				>
					{t("readerExtra.merge")}
				</Button>
				<Button
					className="min-h-11"
					variant="outline"
					onClick={() => onChoose(incoming)}
				>
					{t("agentDesign.replace")}
				</Button>
				<Button
					className="min-h-11"
					variant="ghost"
					onClick={() => onChoose(draft)}
				>
					{t("agentDesign.keep")}
				</Button>
			</div>
		</MobileSheet>
	);
}

export function AgentComposer({
	draft,
	onChange,
	onSend,
	onStop,
	sending,
	canSend,
	canStop,
	stopping,
}: {
	draft: AgentDraft;
	onChange: (draft: AgentDraft) => void;
	onSend: () => void;
	onStop: () => void;
	sending: boolean;
	canSend: boolean;
	canStop: boolean;
	stopping: boolean;
}) {
	const { t } = useTranslation("mobile");
	const input = useRef<HTMLTextAreaElement>(null);
	// Older WebKit versions do not implement field-sizing: content.
	useLayoutEffect(() => {
		const field = input.current;
		if (!field || CSS.supports("field-sizing", "content")) return;
		const resize = () => {
			field.style.height = "auto";
			field.style.height = `${field.scrollHeight}px`;
			if (field.selectionEnd === draft.text.length)
				field.scrollTop = field.scrollHeight;
		};
		resize();
		window.addEventListener("resize", resize);
		return () => window.removeEventListener("resize", resize);
	}, [draft.text]);

	return (
		<form
			className="mx-3 my-2 shrink-0 rounded-3xl border bg-background px-1 py-0.5 focus-within:border-ring"
			onSubmit={(event) => {
				event.preventDefault();
				if (canSend) onSend();
			}}
		>
			<AgentSources
				sources={draft.sources}
				onRemove={(source) =>
					onChange({
						...draft,
						sources: draft.sources.filter((item) => item !== source),
					})
				}
			/>
			<div className="flex items-end gap-1">
				<Textarea
					ref={input}
					aria-label={t("agent.placeholder")}
					placeholder={t("agent.placeholder")}
					value={draft.text}
					onChange={(event) => onChange({ ...draft, text: event.target.value })}
					onKeyDown={(event) => {
						if (
							event.key === "Enter" &&
							(event.metaKey || event.ctrlKey) &&
							!event.nativeEvent.isComposing
						) {
							event.preventDefault();
							if (canSend) onSend();
						}
					}}
					rows={1}
					className="mobile-question min-h-11 min-w-0 flex-1 resize-none overflow-y-auto rounded-none border-0 bg-transparent px-3 py-2.5 text-base leading-6 dark:bg-transparent"
				/>
				{sending ? (
					<Button
						type="button"
						size="icon"
						className="size-11 rounded-full"
						variant="secondary"
						disabled={!canStop}
						aria-label={
							stopping ? t("agentExtra.stopping") : t("agentExtra.stop")
						}
						onClick={onStop}
					>
						<Square className="size-4 fill-current" aria-hidden />
					</Button>
				) : (
					<Button
						type="submit"
						size="icon"
						className="size-11 rounded-full"
						disabled={!canSend}
						aria-label={t("agentDesign.send")}
					>
						<ArrowUp className="size-5" aria-hidden />
					</Button>
				)}
			</div>
		</form>
	);
}
