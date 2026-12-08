/**
 * Plaza panels the Agent window hosts as tabs of its own.
 *
 * The conversation rail already lists the always-on research surfaces (广场 →
 * CCF 截稿); opening one here hands out a tab beside the conversations instead
 * of dropping back to the workspace, so the running conversation stays on
 * screen. Panel ids are the virtual path, which cannot collide with slot ids.
 */

import { plazaSourceForPath, plazaTitleForPath } from "@/lib/plaza";

/** Dockview component id the Agent workspace registers for these panels. */
export const AGENT_SURFACE_COMPONENT = "agent-surface";

/**
 * True for virtual paths the Agent workspace renders as a surface tab. The
 * pinned rail only needs panels that draw natively (no embedded browser), and
 * CCF 截稿 is the one pinned surface today.
 */
export function isAgentSurfacePath(path: string | null | undefined): boolean {
	if (!path) return false;
	return plazaSourceForPath(path)?.panel === "ccfDeadlines";
}

/** Tab title for an Agent surface path, following the Plaza source label. */
export function agentSurfaceTitle(path: string): string {
	return plazaTitleForPath(path);
}

/** The slice of the Dockview API opening a surface needs; keeps it testable. */
export type AgentSurfaceDock = {
	getPanel: (id: string) => { api: { setActive: () => void } } | undefined;
	addPanel: (options: {
		id: string;
		component: string;
		title: string;
		renderer: "onlyWhenVisible";
		params: { path: string };
	}) => { api: { setActive: () => void } };
};

/**
 * Focus the surface's tab, adding it beside the active conversation when it is
 * not open yet. Returns whether a new panel was created, so the caller keeps
 * its own bookkeeping in sync; unknown paths are ignored.
 */
export function openAgentSurfacePanel(
	dock: AgentSurfaceDock,
	path: string,
): boolean {
	if (!isAgentSurfacePath(path)) return false;
	const existing = dock.getPanel(path);
	if (existing) {
		existing.api.setActive();
		return false;
	}
	const panel = dock.addPanel({
		id: path,
		component: AGENT_SURFACE_COMPONENT,
		title: agentSurfaceTitle(path),
		renderer: "onlyWhenVisible",
		params: { path },
	});
	panel.api.setActive();
	return true;
}
