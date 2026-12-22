import { Maximize2, Minus, Plus } from "lucide-react";
import type { RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/core/utils";
import type { GraphCanvasHandle } from "./graph-canvas";
import { MINIMAP_HEIGHT } from "./graph-minimap";

export function GraphZoom({
	canvasRef,
	orientation = "horizontal",
}: {
	canvasRef: RefObject<GraphCanvasHandle | null>;
	orientation?: "horizontal" | "vertical";
}) {
	const { t } = useTranslation("app");
	const zoomOutItem = {
		key: "zoom-out",
		label: t("sidebarGraph.zoomOut"),
		onClick: () => canvasRef.current?.zoomOut(),
		icon: <Minus className="size-3.5" aria-hidden />,
	};
	const fitViewItem = {
		key: "fit-view",
		label: t("sidebarGraph.fitView"),
		onClick: () => canvasRef.current?.fitView(false),
		icon: <Maximize2 className="size-3.5" aria-hidden />,
	};
	const zoomInItem = {
		key: "zoom-in",
		label: t("sidebarGraph.zoomIn"),
		onClick: () => canvasRef.current?.zoomIn(),
		icon: <Plus className="size-3.5" aria-hidden />,
	};

	const isVertical = orientation === "vertical";
	const items = isVertical
		? [zoomInItem, fitViewItem, zoomOutItem]
		: [zoomOutItem, fitViewItem, zoomInItem];

	return (
		<div
			style={isVertical ? { height: MINIMAP_HEIGHT } : undefined}
			className={cn(
				"apple-glass-dock pointer-events-auto flex items-center",
				isVertical
					? "flex-col justify-between rounded-[10px] p-1"
					: "gap-0.5 rounded-lg p-0.5",
			)}
		>
			{items.map((item) => (
				<Button
					key={item.key}
					type="button"
					variant="ghost"
					size="icon-xs"
					aria-label={item.label}
					title={item.label}
					onClick={item.onClick}
					className="apple-press cursor-pointer text-foreground/80 hover:text-foreground"
				>
					{item.icon}
				</Button>
			))}
		</div>
	);
}
