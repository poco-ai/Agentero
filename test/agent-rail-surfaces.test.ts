import { describe, expect, it } from "vitest";

import { agentRailSurfaces } from "@/lib/workspace/agent-rail-surfaces";

const enabled = { plazaEnabled: true };

describe("agentRailSurfaces", () => {
	it("pins the CCF deadlines panel in the conversation rail", () => {
		const surfaces = agentRailSurfaces(enabled);

		expect(surfaces.map((surface) => surface.id)).toEqual(["ccf-deadlines"]);
		expect(surfaces[0]?.icon).toBe("calendarClock");
		expect(surfaces[0]?.path).toBe("agentero:plaza/ccf-deadlines");
	});

	it("drops Plaza shortcuts while Plaza is disabled in Settings", () => {
		expect(agentRailSurfaces({ plazaEnabled: false })).toEqual([]);
	});
});
