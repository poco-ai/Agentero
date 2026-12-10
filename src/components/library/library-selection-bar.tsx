/**
 * Floating batch-action pill for the library table. Rises in while rows are
 * selected and sinks out once the selection clears; overlays the bottom of the
 * view (no layout shift, so a marquee drag never moves rows under the pointer).
 */
import {
	Copy,
	FolderInput,
	MessageSquarePlus,
	ScanText,
	Trash2,
	XIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { FloatingPill } from "@/components/ui/pill";
import { SelectionPill } from "@/components/ui/selection-pill";

export function LibrarySelectionBar({
	count,
	onAddToChat,
	onCopy,
	onMove,
	onReanalyzeLayout,
	onDelete,
	onClear,
}: {
	count: number;
	onAddToChat: () => void;
	onCopy?: () => void;
	onMove?: () => void;
	onReanalyzeLayout?: () => void;
	onDelete: () => void;
	onClear: () => void;
}) {
	const { t } = useTranslation("sidebar");
	const countLabel = t("papersLibrary.selection.count", { count });
	const actions = [
		{
			id: "add-to-chat",
			label: t("fileTree.addToChat"),
			icon: <MessageSquarePlus className="size-3.5" />,
			onSelect: onAddToChat,
		},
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
		{
			id: "delete",
			label: t("papersLibrary.selection.delete", { count }),
			icon: <Trash2 className="size-3.5" />,
			onSelect: onDelete,
			destructive: true,
		},
	];
	// Mounted at count 0 too: the pill needs its lane to sink out.
	return (
		<FloatingPill show={count > 0} className="bottom-4 z-30 px-3">
			<SelectionPill
				countLabel={countLabel}
				ariaLabel={countLabel}
				actions={actions}
				onDismiss={onClear}
				dismissLabel={t("papersLibrary.selection.clear")}
				dismissIcon={<XIcon className="size-3.5" />}
			/>
		</FloatingPill>
	);
}
