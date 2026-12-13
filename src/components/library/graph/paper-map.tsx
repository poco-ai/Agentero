import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	GraphCanvas,
	type GraphCanvasHandle,
	type GraphHoverState,
} from "@/components/graph/graph-canvas";
import { GraphZoom } from "@/components/graph/graph-zoom";
import type { SimilarityPaper } from "@/lib/core/bindings";
import { colorScale, type PaperNetwork, similarityCanvas } from "./model";

type Props = {
	graph: PaperNetwork;
	visible: boolean;
	origin: string;
	selected: string;
	path: string[];
	onSelect: (id: string) => void;
	onOpen: (p: SimilarityPaper) => void;
};
export function PaperMap({
	graph,
	visible,
	origin,
	selected,
	path,
	onSelect,
	onOpen,
}: Props) {
	const ref = useRef<GraphCanvasHandle>(null);
	const [hover, setHover] = useState<GraphHoverState>(null);
	const data = useMemo(() => similarityCanvas(graph, origin), [graph, origin]);
	const { years } = useMemo(() => colorScale(graph.nodes), [graph.nodes]);
	const { t } = useTranslation("sidebar", { keyPrefix: "papersLibrary.map" });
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
				onSelectNode={(id) => onSelect(id ?? origin)}
				onDoubleClickNode={(node) => {
					const paper = graph.nodes.find((p) => p.id === node.id);
					if (paper) onOpen(paper);
				}}
				onHoverChange={setHover}
			/>
			{hover?.kind === "node" && (
				<div className="pointer-events-none absolute inset-x-3 top-2 mx-auto w-fit max-w-[90%] rounded-md bg-popover px-2 py-1 text-xs shadow-sm">
					{hover.node.title}
				</div>
			)}
			<div className="absolute right-2 bottom-2">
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
