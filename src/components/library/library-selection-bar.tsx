/**
 * Floating batch-action pill for the library table. Rises in while rows are
 * selected and sinks out once the selection clears; overlays the bottom of the
 * view (no layout shift, so a marquee drag never moves rows under the pointer).
 */
import {
	Circle,
	CircleCheck,
	Copy,
	FolderInput,
	MessageSquarePlus,
	Quote,
	ScanText,
	Trash2,
	X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { usePaperCompletionActions } from "@/components/library/hooks/use-paper-completion-actions";
import { FloatingPill } from "@/components/shared/pill";
import { SelectionPill } from "@/components/shared/selection-pill";
import type { PaperLibraryRow } from "@/lib/paper/types";

export function LibrarySelectionBar({
	count,
	itemCount = count,
	onAddToChat,
	onMarkRead,
	onMarkUnread,
	onExportCitations,
	onCopy,
	onMove,
	onReanalyzeLayout,
	resourcePapers,
	onDelete,
	onClear,
}: {
	count: number;
	/** Total selected cards/rows (keeps bar visible when selecting empty folders). */
	itemCount?: number;
	onAddToChat: () => void;
	onMarkRead?: () => void;
	onMarkUnread?: () => void;
	/** Open the export panel scoped to the selected papers. */
	onExportCitations?: () => void;
	onCopy?: () => void;
	onMove?: () => void;
	onReanalyzeLayout?: () => void;
	resourcePapers: readonly PaperLibraryRow[];
	onDelete: () => void;
	onClear: () => void;
}) {
	const { t } = useTranslation("sidebar");
	const completionActions = usePaperCompletionActions(resourcePapers, onClear);
	const countLabel =
		count > 0
			? t("papersLibrary.selection.count", { count })
			: t("papersLibrary.selection.countItems", { count: itemCount });
	const deleteLabel =
		count > 0
			? t("papersLibrary.selection.delete", { count })
			: t("papersLibrary.selection.deleteItems", { count: itemCount });
	const actions = [
		{
			id: "add-to-chat",
			label: t("fileTree.addToChat"),
			icon: <MessageSquarePlus className="size-3.5" />,
			onSelect: onAddToChat,
		},
		...(onExportCitations
			? [
					{
						id: "export-citations",
						label: t("papersLibrary.exportCitations"),
						icon: <Quote className="size-3.5" />,
						onSelect: onExportCitations,
					},
				]
			: []),
		...(onCopy
			? [
					{
						id: "copy",
						label: t("papersLibrary.copy.action"),
						icon: <Copy className="size-3.5" />,
						onSelect: onCopy,
					},
				]
			: []),
		...(onMove
			? [
					{
						id: "move",
						label: t("papersLibrary.move.action"),
						icon: <FolderInput className="size-3.5" />,
						onSelect: onMove,
					},
				]
			: []),
		...(onReanalyzeLayout
			? [
					{
						id: "reanalyze-layout",
						label: t("papersLibrary.rowReanalyzeLayout"),
						icon: <ScanText className="size-3.5" />,
						onSelect: onReanalyzeLayout,
					},
				]
			: []),
		...completionActions,
		{
			id: "delete",
			label: deleteLabel,
			icon: <Trash2 className="size-3.5" />,
			onSelect: onDelete,
			destructive: true,
		},
	];
	if (onMarkRead) {
		actions.splice(1, 0, {
			id: "mark-read",
			label: t("papersLibrary.selection.markRead"),
			icon: <CircleCheck className="size-3.5" />,
			onSelect: onMarkRead,
		});
	}
	if (onMarkUnread) {
		actions.splice(onMarkRead ? 2 : 1, 0, {
			id: "mark-unread",
			label: t("papersLibrary.selection.markUnread"),
			icon: <Circle className="size-3.5" />,
			onSelect: onMarkUnread,
		});
	}
	// Mounted at count 0 too: the pill needs its lane to sink out.
	return (
		<FloatingPill
			show={count > 0 || itemCount > 0}
			className="bottom-4 z-(--z-header) px-3"
		>
			<SelectionPill
				countLabel={countLabel}
				ariaLabel={countLabel}
				actions={actions}
				onDismiss={onClear}
				dismissLabel={t("papersLibrary.selection.clear")}
				dismissIcon={<X className="size-3.5" />}
			/>
		</FloatingPill>
	);
}
