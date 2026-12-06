/**
 * Virtual file-tree surfaces pinned above the Agent window's new-conversation
 * button.
 *
 * These rows are shortcuts, not files: each one opens the same dock surface its
 * file-tree row opens. The list is curated rather than derived from the whole
 * tree — only the always-on research surfaces belong next to the conversation
 * rail. Today that is the Plaza's CCF deadlines panel; the experiments board
 * (`agentero:experiments`) joins it once that surface lands.
 */

import {
	PLAZA_SOURCES,
	type PlazaSource,
	type PlazaSourceIcon,
	plazaSourceLabel,
} from "@/lib/plaza";
import { openPlazaSource } from "@/lib/workspace/navigation";

/** Plaza sources that also get a pinned shortcut row, in display order. */
const PINNED_PLAZA_SOURCE_IDS = ["ccf-deadlines"] as const;

/** Settings the shortcut list reacts to; passed in so the rail stays reactive. */
export type AgentRailSurfaceContext = {
	/** Plaza is a Settings switch: its rows disappear together with the panels. */
	plazaEnabled: boolean;
};

export type AgentRailSurface = {
	/** Stable React key; the Plaza source id today. */
	id: string;
	/** Icon name the components layer resolves through `PLAZA_SOURCE_ICONS`. */
	icon: PlazaSourceIcon;
	label: string;
	/** Whether this row applies under the current settings. */
	visible: (context: AgentRailSurfaceContext) => boolean;
	/** Opens the surface's dock tab — the same action as the tree row. */
	open: () => void;
};

function plazaSourceById(id: string): PlazaSource | null {
	return PLAZA_SOURCES.find((source) => source.id === id) ?? null;
}

/**
 * Rows to render, in display order, filtered to what the current settings
 * allow. Sources removed from the Plaza registry are skipped instead of leaving
 * a dead shortcut.
 */
export function agentRailSurfaces(
	context: AgentRailSurfaceContext,
): AgentRailSurface[] {
	const out: AgentRailSurface[] = [];
	for (const id of PINNED_PLAZA_SOURCE_IDS) {
		const source = plazaSourceById(id);
		if (!source) continue;
		out.push({
			id: source.id,
			icon: source.icon,
			label: plazaSourceLabel(source),
			visible: ({ plazaEnabled }) => plazaEnabled,
			open: () => openPlazaSource(source),
		});
	}
	return out.filter((surface) => surface.visible(context));
}
