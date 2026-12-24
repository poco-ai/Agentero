import { describe, expect, it, vi } from "vitest";

import {
	AGENT_SURFACE_COMPONENT,
	type AgentSurfaceDock,
	agentSurfaceTitle,
	isAgentSurfacePath,
	openAgentSurfacePanel,
} from "@/lib/workspace/agent-rail-surfaces";

const CCF_PATH = "agentero:plaza/ccf-deadlines";
type AddPanelOptions = Parameters<AgentSurfaceDock["addPanel"]>[0];

function fakeDock() {
	const panels = new Map<
		string,
		{ api: { setActive: ReturnType<typeof vi.fn> } }
	>();
	const getPanel = vi.fn((id: string) => panels.get(id));
	const addPanel = vi.fn((options: AddPanelOptions) => {
		const panel = { api: { setActive: vi.fn() } };
		panels.set(options.id, panel);
		return panel;
	});
	const dock: AgentSurfaceDock = { getPanel, addPanel };
	return { dock, panels, addPanel };
}

describe("agent surfaces", () => {
	it("hosts the CCF deadlines panel as an Agent-window tab", () => {
		expect(isAgentSurfacePath(CCF_PATH)).toBe(true);
		// Title follows the Plaza source label in whichever locale is active.
		expect(["CCF 截稿", "CCF Deadlines"]).toContain(
			agentSurfaceTitle(CCF_PATH),
		);
	});

	it("keeps embedded Plaza pages and session slots in their own docks", () => {
		// Embedded sources need a real browser pane, which the Agent dock lacks.
		expect(isAgentSurfacePath("agentero:plaza/arxiv-rec")).toBe(false);
		expect(isAgentSurfacePath("agentero:plaza/cool-papers")).toBe(false);
		expect(isAgentSurfacePath("agentero:plaza")).toBe(false);
		expect(isAgentSurfacePath("4f1c1a2e-slot-id")).toBe(false);
		expect(isAgentSurfacePath(null)).toBe(false);
	});

	it("adds the surface beside the active conversation, keyed by its path", () => {
		const { dock, addPanel } = fakeDock();

		expect(openAgentSurfacePanel(dock, CCF_PATH)).toBe(true);
		expect(addPanel).toHaveBeenCalledWith({
			id: CCF_PATH,
			component: AGENT_SURFACE_COMPONENT,
			title: agentSurfaceTitle(CCF_PATH),
			renderer: "onlyWhenVisible",
			params: { path: CCF_PATH },
		});
	});

	it("focuses the open tab instead of adding a second copy", () => {
		const { dock, panels, addPanel } = fakeDock();
		openAgentSurfacePanel(dock, CCF_PATH);
		const setActive = panels.get(CCF_PATH)?.api.setActive;
		setActive?.mockClear();

		expect(openAgentSurfacePanel(dock, CCF_PATH)).toBe(false);
		expect(addPanel).toHaveBeenCalledOnce();
		expect(setActive).toHaveBeenCalledOnce();
	});

	it("ignores paths the Agent dock cannot render", () => {
		const { dock, addPanel } = fakeDock();

		expect(openAgentSurfacePanel(dock, "agentero:plaza/arxiv-rec")).toBe(false);
		expect(addPanel).not.toHaveBeenCalled();
	});
});
