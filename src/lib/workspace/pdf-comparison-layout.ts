import type { DockviewApi, SerializedDockview } from "dockview-react";
import { alignScrollSyncFrom } from "@/lib/pdf/scroll-sync";

export type PdfComparisonDirection = "right" | "below";

/** Below this settled column width the pair stacks instead of squeezing. */
const STACKED_COMPARISON_REM = 48;

function rootRem(): number {
	if (typeof document === "undefined") return 16;
	return (
		Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
	);
}

/** Pick the comparison split from the width the pair actually has. */
export function pdfComparisonDirection(
	width: number,
	rem = rootRem(),
): PdfComparisonDirection {
	return width >= STACKED_COMPARISON_REM * rem ? "right" : "below";
}

type GridNode = SerializedDockview["grid"]["root"];

function comparisonSplit(
	node: GridNode,
	horizontal: boolean,
	sourceGroup: string,
	translationGroup: string,
): PdfComparisonDirection | undefined {
	if (node.type !== "branch" || !Array.isArray(node.data)) return;
	const groupId = (child: GridNode | undefined) =>
		child?.type === "leaf" && !Array.isArray(child.data)
			? child.data.id
			: undefined;
	const sourceIndex = node.data.findIndex(
		(child) => groupId(child) === sourceGroup,
	);
	if (
		sourceIndex >= 0 &&
		groupId(node.data[sourceIndex + 1]) === translationGroup
	) {
		return horizontal ? "right" : "below";
	}
	for (const child of node.data) {
		const split = comparisonSplit(
			child,
			!horizontal,
			sourceGroup,
			translationGroup,
		);
		if (split) return split;
	}
}

/**
 * How `companionGroup` sits relative to `sourceGroup` in the grid: right/below
 * when it is the immediate sibling on that axis. Undefined for unrelated or
 * non-adjacent groups (including a third column/row).
 */
export function comparisonDirectionBetween(
	grid: SerializedDockview["grid"],
	sourceGroup: string,
	companionGroup: string,
): PdfComparisonDirection | undefined {
	return comparisonSplit(
		grid.root,
		grid.orientation === "HORIZONTAL",
		sourceGroup,
		companionGroup,
	);
}

/**
 * Re-orient every PDF comparison after its surface has settled. The source
 * resolver returns the companion's source panel, or null for unrelated tabs.
 *
 * Only one direction is automatic: a side-by-side pair that has grown too
 * narrow for two readable columns re-stacks. A stacked pair stays stacked at
 * any width — flipping the user's chosen 上下对照 layout while resizing would
 * change the comparison direction without a gesture.
 */
export function settlePdfComparisons(
	api: DockviewApi,
	sourceForPanel: (panelId: string) => string | null,
): number {
	if (api.hasMaximizedGroup()) return 0;
	let changed = 0;
	for (const companion of api.panels) {
		const sourceId = sourceForPanel(companion.id);
		if (!sourceId || sourceId === companion.id) continue;
		const source = api.getPanel(sourceId);
		const sourceGroup = source?.api.group;
		const group = companion.api.group;
		if (!sourceGroup || group === sourceGroup || group.panels.length !== 1) {
			continue;
		}
		const { grid } = api.toJSON();
		const split = comparisonSplit(
			grid.root,
			grid.orientation === "HORIZONTAL",
			sourceGroup.id,
			group.id,
		);
		if (!split) continue;
		// A stacked pair (below) is readable at any width, so it stays stacked:
		// un-stacking it without a user gesture would silently flip the chosen
		// 上下对照 direction the moment the reading column grows past the
		// split threshold (e.g. widening the reading area beside a notes pane).
		// Only a side-by-side pair that has grown too narrow re-stacks — two
		// unreadable columns are a genuine readability bug.
		if (split === "below") continue;
		const width = sourceGroup.api.width + group.api.width;
		if (pdfComparisonDirection(width) === "right") continue;

		const activeId = api.activePanel?.id;
		const anchorId =
			activeId === companion.id || activeId === sourceId ? activeId : null;
		group.api.moveTo({
			group: sourceGroup,
			position: "bottom",
			skipSetActive: true,
		});
		const span = sourceGroup.api.height + group.api.height;
		const half = Math.round(span / 2);
		group.api.setSize({ height: half });
		if (anchorId) alignScrollSyncFrom(anchorId, true);
		changed += 1;
	}
	return changed;
}
