/**
 * Reading-mode hover overlay for visual layout regions (figures, charts,
 * tables, algorithms, numbered formulas). Reveals a subtle frame and a
 * top-right copy-as-Markdown-image icon on hover without blocking text
 * selection, links, or scrolling.
 */

import { memo, useEffect, useMemo, useRef } from "react";
import { FigureCopyButton } from "@/components/viewer/figure-copy-button";
import { bboxArea, type PdfLayoutRegion, pointInBbox } from "@/lib/pdf/layout";

type PdfFigureCopyLayerProps = {
	regions: readonly PdfLayoutRegion[];
	markdownByRegionId: ReadonlyMap<string, string>;
	onEnsureImages?: () => void;
};

function pickRegionByBbox(
	regions: readonly PdfLayoutRegion[],
	x: number,
	y: number,
): PdfLayoutRegion | null {
	let best: PdfLayoutRegion | null = null;
	let bestArea = Number.POSITIVE_INFINITY;
	for (const region of regions) {
		if (!pointInBbox(x, y, region.bbox)) continue;
		const area = bboxArea(region.bbox);
		if (
			!best ||
			area + 1e-12 < bestArea ||
			(Math.abs(area - bestArea) <= 1e-12 && region.score > best.score)
		) {
			best = region;
			bestArea = area;
		}
	}
	return best;
}

export const PdfFigureCopyLayer = memo(function PdfFigureCopyLayer({
	regions,
	markdownByRegionId,
	onEnsureImages,
}: PdfFigureCopyLayerProps) {
	const rootRef = useRef<HTMLDivElement>(null);

	const copyableRegions = useMemo(
		() => regions.filter((region) => markdownByRegionId.has(region.id)),
		[regions, markdownByRegionId],
	);

	useEffect(() => {
		const root = rootRef.current;
		const shell = root?.parentElement;
		if (!root || !shell || copyableRegions.length === 0) return;

		let raf = 0;
		let pending: PointerEvent | null = null;
		let hoveredId: string | null = null;

		const elementOf = (id: string) =>
			root.querySelector<HTMLElement>(
				`[data-layout-figure-copy="${CSS.escape(id)}"]`,
			);

		const setHovered = (id: string | null) => {
			if (id === hoveredId) return;
			if (hoveredId) elementOf(hoveredId)?.classList.remove("is-hot");
			hoveredId = id;
			if (id) elementOf(id)?.classList.add("is-hot");
		};

		const hasActiveSelection = () => {
			if (
				shell.closest("[data-pdf-root]")?.hasAttribute("data-pdf-selecting")
			) {
				return true;
			}
			const selected = document.getSelection();
			return Boolean(
				selected &&
					!selected.isCollapsed &&
					selected.toString().trim() &&
					selected.anchorNode &&
					shell.contains(selected.anchorNode),
			);
		};

		const applyHover = () => {
			raf = 0;
			const event = pending;
			pending = null;
			if (!event) return;
			const target = event.target;
			const copyOwner =
				target instanceof Element
					? target
							.closest("[data-layout-copy-button]")
							?.closest("[data-layout-figure-copy]")
							?.getAttribute("data-layout-figure-copy")
					: null;
			if (copyOwner) {
				setHovered(copyOwner);
				return;
			}
			if (
				event.buttons !== 0 ||
				hasActiveSelection() ||
				(target instanceof Element &&
					target.closest("[data-pdf-chrome], [data-selection-menu]"))
			) {
				setHovered(null);
				return;
			}
			const rect = shell.getBoundingClientRect();
			if (!rect.width || !rect.height) {
				setHovered(null);
				return;
			}
			const x = (event.clientX - rect.left) / rect.width;
			const y = (event.clientY - rect.top) / rect.height;
			if (x < 0 || y < 0 || x > 1 || y > 1) {
				setHovered(null);
				return;
			}
			setHovered(pickRegionByBbox(copyableRegions, x, y)?.id ?? null);
		};

		const onMove = (event: PointerEvent) => {
			pending = event;
			if (raf) return;
			raf = requestAnimationFrame(applyHover);
		};

		const onLeave = () => {
			if (raf) cancelAnimationFrame(raf);
			raf = 0;
			pending = null;
			setHovered(null);
		};

		shell.addEventListener("pointermove", onMove);
		shell.addEventListener("pointerleave", onLeave);
		return () => {
			shell.removeEventListener("pointermove", onMove);
			shell.removeEventListener("pointerleave", onLeave);
			if (raf) cancelAnimationFrame(raf);
			setHovered(null);
		};
	}, [copyableRegions]);

	if (copyableRegions.length === 0) return null;

	return (
		<div ref={rootRef} className="contents">
			{copyableRegions.map((region) => {
				const markdown = markdownByRegionId.get(region.id);
				if (!markdown) return null;
				const isFormula = region.kind === "formula";
				const boxStyle = {
					left: `${region.bbox.x * 100}%`,
					top: `${region.bbox.y * 100}%`,
					width: `${region.bbox.w * 100}%`,
					height: `${region.bbox.h * 100}%`,
				};
				return (
					<div
						key={region.id}
						data-layout-figure-copy={region.id}
						className="contents"
					>
						<div
							className="pdf-figure-copy-frame"
							style={boxStyle}
							aria-hidden="true"
						/>
						<div className="pdf-figure-copy-anchor" style={boxStyle}>
							<FigureCopyButton
								markdown={markdown}
								variant="pdf"
								compact={isFormula}
								onEnsureImages={onEnsureImages}
								className={isFormula ? "top-1 right-1" : "top-1.5 right-1.5"}
							/>
						</div>
					</div>
				);
			})}
		</div>
	);
});
