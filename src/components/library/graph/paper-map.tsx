import { useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	GraphCanvas,
	type GraphCanvasHandle,
	type GraphHoverState,
	type GraphMinimapFrame,
} from "@/components/graph/graph-canvas";
import { GraphHoverTooltip } from "@/components/graph/graph-hover-tooltip";
import {
	GraphMinimap,
	type GraphMinimapHandle,
	MINIMAP_HEIGHT,
} from "@/components/graph/graph-minimap";
import { GraphZoom } from "@/components/graph/graph-zoom";
import type { SimilarityPaper } from "@/lib/core/bindings";
import { colorScale, type PaperNetwork, similarityCanvas } from "./model";

type Props = {
	graph: PaperNetwork;
	visible: boolean;
	origin: string;
	selected: string;
	detailsOpen?: boolean;
	path: string[];
	onSelect: (id: string | null) => void;
	onOpen: (p: SimilarityPaper) => void;
};
export function PaperMap({
	graph,
	visible,
	origin,
	selected,
	detailsOpen = false,
	path,
	onSelect,
	onOpen,
}: Props) {
	const ref = useRef<GraphCanvasHandle>(null);
	const minimapRef = useRef<GraphMinimapHandle>(null);
	const [hover, setHover] = useState<GraphHoverState>(null);
	const [viewportWidth, setViewportWidth] = useState(440);
	const [viewportHeight, setViewportHeight] = useState(520);
	const data = useMemo(() => similarityCanvas(graph, origin), [graph, origin]);
	const { years } = useMemo(() => colorScale(graph.nodes), [graph.nodes]);
	const { t } = useTranslation("sidebar", { keyPrefix: "papersLibrary.map" });
	const handleViewportResize = useCallback(
		({ width, height }: { width: number; height: number }) => {
			setViewportWidth(width);
			setViewportHeight(height);
		},
		[],
	);
	const handleCanvasFrame = useCallback((frame: GraphMinimapFrame) => {
		minimapRef.current?.renderFrame(frame);
	}, []);
	const handleMinimapNavigate = useCallback(
		(worldX: number, worldY: number, immediate: boolean) => {
			ref.current?.centerOnWorld(worldX, worldY, immediate);
		},
		[],
	);
	const handleMinimapReady = useCallback(() => {
		ref.current?.requestRedraw();
	}, []);
	const zoomClusterHeight = 28;
	const minimapStackGap = 6;
	const showMinimap =
		graph.nodes.length > 0 &&
		viewportWidth >= 220 &&
		viewportHeight - 10 - 16 >=
			zoomClusterHeight + minimapStackGap + MINIMAP_HEIGHT + 4;
	const activeTooltipHover =
		hover &&
		!(detailsOpen && hover.kind === "node" && hover.node.id === selected)
			? hover
			: null;
	return (
		<div className="relative min-h-0 flex-1">
			<GraphCanvas
				ref={ref}
				graph={data}
				scope="global"
				layout="force"
				sizeBy="citations"
				nodeStyle="year-bubble"
				expandPaperNotes={false}
				focusNodeId={origin}
				selectedNodeId={selected}
				path={path}
				inspectorHeight={0}
				visible={visible}
				lineageDirectionLabel=""
				lineageNoteTrackLabel=""
				fitTrigger={0}
				onSelectNode={onSelect}
				onDoubleClickNode={(node) => {
					const paper = graph.nodes.find((p) => p.id === node.id);
					if (paper) onOpen(paper);
				}}
				onHoverChange={setHover}
				onViewportResize={handleViewportResize}
				onFrameRendered={handleCanvasFrame}
			/>
			<GraphHoverTooltip
				hover={activeTooltipHover}
				nodeMap={data.nodeMap}
				viewportWidth={viewportWidth}
			/>
			<div className="pointer-events-none absolute right-2.5 bottom-2.5 z-10 flex flex-col items-end gap-1.5">
				{showMinimap ? (
					<GraphMinimap
						ref={minimapRef}
						onNavigate={handleMinimapNavigate}
						onReady={handleMinimapReady}
						className="pointer-events-auto"
					/>
				) : null}
				<GraphZoom canvasRef={ref} />
			</div>
			<div className="pointer-events-none absolute bottom-3 left-2 flex items-center gap-1 text-[10px] text-muted-foreground">
				<span className="hidden @min-[440px]:inline">● {t("cited")}</span>
				{years.length > 1 && (
					<>
						{years[0]}
						<span
							className="h-1.5 w-14 rounded-full"
							style={{
								background:
									"linear-gradient(90deg in oklab,var(--map-old),var(--map-new))",
							}}
						/>
						{years.at(-1)}
					</>
				)}
			</div>
			<select
				className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:max-w-[85%] focus:bg-popover"
				aria-label={t("details")}
				value={selected}
				onChange={(event) => onSelect(event.target.value)}
			>
				{graph.nodes.map((n) => (
					<option key={n.id} value={n.id}>
						{n.title}
					</option>
				))}
			</select>
		</div>
	);
}
