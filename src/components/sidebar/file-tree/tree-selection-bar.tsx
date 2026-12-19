/**
 * Floating batch-action pill for the vault tree's explicit selection mode.
 * Mirrors the library table's selection bar (same visual language) without
 * replacing the fixed sidebar header. Rises in and sinks out like it does.
 */
import { FolderInput, Trash2 } from "lucide-react";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { FloatingPill } from "@/components/shared/pill";
import { SelectionPill } from "@/components/shared/selection-pill";

export function TreeSelectionBar({
	count,
	compact = false,
	canMove,
	onMove,
	onDelete,
	onDone,
}: {
	/** Selected rows; the pill shows from two on. */
	count: number;
	/** Narrow sidebar: count as a bare number so the pill fits 160px. */
	compact?: boolean;
	canMove: boolean;
	onMove: (anchor: { x: number; y: number }) => void;
	onDelete: () => void;
	onDone: () => void;
}) {
	const { t } = useTranslation("sidebar");
	const anchorRef = useRef<HTMLDivElement>(null);
	const countLabel = compact
		? String(count)
		: t("fileTree.selectedCount", { count });
	return (
		// Mounted below two rows too: the pill needs its lane to sink out.
		<FloatingPill show={count >= 2} className="bottom-2 z-30 px-2">
			<div ref={anchorRef} className="pointer-events-auto">
				<SelectionPill
					countLabel={countLabel}
					ariaLabel={t("fileTree.selectedCount", { count })}
					className="py-1.5"
					buttonSize="icon-xs"
					actions={[
						...(canMove
							? [
									{
										id: "move",
										label: t("fileTree.moveSelected", { count }),
										icon: <FolderInput className="size-3.5" />,
										onSelect: () => {
											const rect = anchorRef.current?.getBoundingClientRect();
											if (!rect) return;
											onMove({ x: rect.left, y: rect.top });
										},
									},
								]
							: []),
						{
							id: "delete",
							label: t("fileTree.deleteSelected", { count }),
							icon: <Trash2 className="size-3.5" />,
							onSelect: onDelete,
							destructive: true,
						},
					]}
					onDismiss={onDone}
					dismissLabel={t("fileTree.clearSelection")}
				/>
			</div>
		</FloatingPill>
	);
}
