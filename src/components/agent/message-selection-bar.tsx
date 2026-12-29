import { Check, CheckCheck, Copy, FilePlus2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { MessageAction } from "@/components/agent/message";
import { Separator } from "@/components/ui/separator";
import { useMessageSelectionStore } from "@/hooks/use-app-stores";
import { messageSelectionStore } from "@/lib/agent/message-selection-store";

export type MessageSelectionBarProps = {
	scopeKey: string;
	allLineIds: string[];
	onCopySelected: (selectedIds: ReadonlySet<string>) => Promise<boolean>;
	onSaveSelectedToNote: (selectedIds: ReadonlySet<string>) => void;
};

export function MessageSelectionBar({
	scopeKey,
	allLineIds,
	onCopySelected,
	onSaveSelectedToNote,
}: MessageSelectionBarProps) {
	const { t } = useTranslation("agent");
	const selectedIds = useMessageSelectionStore((s) => s.selectedIds);
	const [copiedIds, setCopiedIds] = useState<ReadonlySet<string> | null>(null);
	const count = selectedIds.size;
	const copied = copiedIds === selectedIds;
	const copyLabel = copied ? t("copied") : t("selection.copyMarkdown");

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented || event.isComposing)
				return;
			event.preventDefault();
			messageSelectionStore.getState().clear();
		};
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, []);

	// A new selection during the confirmation must survive the old timeout.
	useEffect(() => {
		if (!copied) return;
		const timer = window.setTimeout(() => {
			const selection = messageSelectionStore.getState();
			if (
				selection.scopeKey === scopeKey &&
				selection.selectedIds === selectedIds
			)
				selection.clear();
		}, 900);
		return () => window.clearTimeout(timer);
	}, [copied, scopeKey, selectedIds]);

	return (
		<div className="@container/batch mx-auto flex w-full max-w-4xl items-center gap-1 rounded-xl border bg-card p-1.5 shadow-xs">
			<MessageAction
				size="icon-sm"
				tooltip={t("edit.cancel")}
				onClick={() => messageSelectionStore.getState().clear()}
			>
				<X />
			</MessageAction>
			<span
				role="status"
				className="mr-auto truncate px-1 text-xs font-medium tabular-nums"
			>
				{t("selection.count", { count })}
			</span>
			<MessageAction
				size="sm"
				tooltip={t("selection.selectAll")}
				className="@max-[15rem]/batch:w-7 @max-[15rem]/batch:px-0"
				onClick={() =>
					messageSelectionStore.getState().selectAll(scopeKey, allLineIds)
				}
			>
				<CheckCheck />
				<span aria-hidden className="@max-[15rem]/batch:hidden">
					{t("selection.selectAll")}
				</span>
			</MessageAction>
			<Separator orientation="vertical" className="mx-1 my-1" />
			<MessageAction
				size="sm"
				tooltip={copyLabel}
				className="@max-[29rem]/batch:w-7 @max-[29rem]/batch:px-0"
				disabled={!count}
				onClick={async () => {
					if (
						(await onCopySelected(selectedIds)) &&
						messageSelectionStore.getState().selectedIds === selectedIds
					)
						setCopiedIds(selectedIds);
				}}
			>
				{copied ? <Check className="size-3.5 text-success" /> : <Copy />}
				<span aria-hidden className="@max-[29rem]/batch:hidden">
					{copyLabel}
				</span>
			</MessageAction>
			<MessageAction
				size="sm"
				variant="default"
				tooltip={t("saveNote.action")}
				className="@max-[29rem]/batch:w-7 @max-[29rem]/batch:px-0"
				disabled={!count}
				onClick={() => onSaveSelectedToNote(selectedIds)}
			>
				<FilePlus2 />
				<span aria-hidden className="@max-[29rem]/batch:hidden">
					{t("saveNote.action")}
				</span>
			</MessageAction>
		</div>
	);
}
