import { beforeEach, describe, expect, it, vi } from "vitest";

const { openPlazaSource } = vi.hoisted(() => ({ openPlazaSource: vi.fn() }));
vi.mock("@/lib/workspace/navigation", () => ({ openPlazaSource }));

import { agentRailSurfaces } from "@/lib/workspace/agent-rail-surfaces";

const enabled = { plazaEnabled: true };

beforeEach(() => {
	openPlazaSource.mockClear();
});

describe("agentRailSurfaces", () => {
	it("pins the CCF deadlines panel above the conversation list", () => {
		const surfaces = agentRailSurfaces(enabled);

		expect(surfaces.map((surface) => surface.id)).toEqual(["ccf-deadlines"]);
		expect(surfaces[0]?.icon).toBe("calendarClock");
	});

	it("opens the same virtual path as the file-tree row", () => {
		agentRailSurfaces(enabled)[0]?.open();

		expect(openPlazaSource).toHaveBeenCalledOnce();
		expect(openPlazaSource).toHaveBeenCalledWith(
			expect.objectContaining({ path: "agentero:plaza/ccf-deadlines" }),
		);
	});

	it("drops Plaza shortcuts while Plaza is disabled in Settings", () => {
		expect(agentRailSurfaces({ plazaEnabled: false })).toEqual([]);
	});
});
