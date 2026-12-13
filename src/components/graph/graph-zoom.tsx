import { Maximize2, Minus, Plus } from "lucide-react";
import type { RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type { GraphCanvasHandle } from "./graph-canvas";
export function GraphZoom({
	canvasRef,
}: {
	canvasRef: RefObject<GraphCanvasHandle | null>;
}) {
	const { t } = useTranslation("app");
	return (
		<div className="apple-glass-dock pointer-events-auto flex items-center gap-0.5 rounded-lg p-0.5">
			<Button
				type="button"
				variant="ghost"
				size="icon-xs"
				aria-label={t("sidebarGraph.zoomOut")}
				title={t("sidebarGraph.zoomOut")}
				onClick={() => canvasRef.current?.zoomOut()}
				className="apple-press cursor-pointer text-foreground/80 hover:text-foreground"
			>
				<Minus className="size-3.5" aria-hidden />
			</Button>
			<Button
				type="button"
				variant="ghost"
				size="icon-xs"
				aria-label={t("sidebarGraph.fitView")}
				title={t("sidebarGraph.fitView")}
				onClick={() => canvasRef.current?.fitView(false)}
				className="apple-press cursor-pointer text-foreground/80 hover:text-foreground"
			>
				<Maximize2 className="size-3.5" aria-hidden />
			</Button>
			<Button
				type="button"
				variant="ghost"
				size="icon-xs"
				aria-label={t("sidebarGraph.zoomIn")}
				title={t("sidebarGraph.zoomIn")}
				onClick={() => canvasRef.current?.zoomIn()}
				className="apple-press cursor-pointer text-foreground/80 hover:text-foreground"
			>
				<Plus className="size-3.5" aria-hidden />
			</Button>
		</div>
	);
}
