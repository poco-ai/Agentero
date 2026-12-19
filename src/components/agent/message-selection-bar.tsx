import { useMessageSelectionStore } from "@/hooks/use-app-stores";
/**
 * Floating Apple-glass multi-message selection dock (replaces composer while
 * selecting messages for batch Copy Markdown or Save to Note).
 *
 * Concentric radius (`rounded-2xl` outer + `p-1.5` + `rounded-xl` inner buttons)
 * per `interface-details` design-1 and `apple-design` §12.
 */

import { Check, CheckCheck, Copy, FilePlus2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { messageSelectionStore } from "@/lib/agent/message-selection-store";

export type MessageSelectionBarProps = {
	scopeKey: string;
	allLineIds: string[];
	onCopySelected: (selectedIds: ReadonlySet<string>) => void;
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
	const [copied, setCopied] = useState(false);
	const count = selectedIds.size;

	useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.preventDefault();
				messageSelectionStore.getState().clear();
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, []);

	const handleCopy = () => {
		if (count === 0) return;
		onCopySelected(selectedIds);
		setCopied(true);
		setTimeout(() => {
			setCopied(false);
			messageSelectionStore.getState().clear();
		}, 900);
	};

	const handleSave = () => {
		if (count === 0) return;
		onSaveSelectedToNote(selectedIds);
	};

	return (
		<div className="apple-glass-dock content-arrive mx-auto flex w-full max-w-[min(56rem,calc(100%_-_2rem))] items-center justify-between gap-2 rounded-2xl p-2">
			<div className="flex items-center gap-1.5 pl-0.5">
				<Button
					type="button"
					variant="ghost"
					size="icon-xs"
					aria-label={t("edit.cancel")}
					className="apple-press rounded-xl"
					onClick={() => messageSelectionStore.getState().clear()}
				>
					<X className="size-3.5" />
				</Button>
				<span className="px-1 text-xs font-medium tabular-nums tracking-[-0.004em] text-foreground">
					{t("selection.count", { count })}
				</span>
				<Button
					type="button"
					variant="ghost"
					size="xs"
					onClick={() =>
						messageSelectionStore.getState().selectAll(scopeKey, allLineIds)
					}
					className="apple-press rounded-xl text-muted-foreground hover:text-foreground"
				>
					<CheckCheck className="mr-1 size-3.5" />
					{t("selection.selectAll")}
				</Button>
			</div>

			<div className="flex items-center gap-1.5">
				<Button
					type="button"
					variant="secondary"
					size="xs"
					className="apple-press rounded-xl"
					disabled={count === 0}
					onClick={handleCopy}
				>
					{copied ? (
						<Check className="mr-1 size-3.5 text-success" />
					) : (
						<Copy className="mr-1 size-3.5" />
					)}
					<span>{copied ? t("copied") : t("selection.copyMarkdown")}</span>
				</Button>
				<Button
					type="button"
					size="xs"
					className="apple-press rounded-xl"
					disabled={count === 0}
					onClick={handleSave}
				>
					<FilePlus2 className="mr-1 size-3.5" />
					<span>{t("saveNote.action")}</span>
				</Button>
			</div>
		</div>
	);
}
