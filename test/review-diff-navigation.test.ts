import { describe, expect, it } from "vitest";
import {
	computeActiveChangeIndex,
	computeOffViewportChangeTargets,
	computeScrollTopForTarget,
	type VerticalBounds,
} from "@/lib/review/diff-navigation";

describe("diff-navigation viewport helpers", () => {
	const viewport: VerticalBounds = { top: 100, bottom: 600 };

	it("returns null targets when there are no changes or all changes are visible", () => {
		expect(computeOffViewportChangeTargets(viewport, [])).toEqual({
			prevIndex: null,
			nextIndex: null,
		});

		expect(
			computeOffViewportChangeTargets(viewport, [
				{ top: 100, bottom: 180 },
				{ top: 260, bottom: 420 },
				{ top: 500, bottom: 600 },
			]),
		).toEqual({ prevIndex: null, nextIndex: null });
	});

	it("respects the 4px epsilon boundary tolerance", () => {
		expect(
			computeOffViewportChangeTargets(viewport, [
				{ top: 96, bottom: 200 }, // 4px above top -> within epsilon
				{ top: 500, bottom: 604 }, // 4px below bottom -> within epsilon
			]),
		).toEqual({ prevIndex: null, nextIndex: null });

		expect(
			computeOffViewportChangeTargets(viewport, [
				{ top: 95, bottom: 200 }, // 5px above top -> off-viewport prev
				{ top: 500, bottom: 605 }, // 5px below bottom -> off-viewport next
			]),
		).toEqual({ prevIndex: 0, nextIndex: 1 });
	});

	it("picks the last above-viewport target for prev and first below-viewport target for next", () => {
		const targets: VerticalBounds[] = [
			{ top: -400, bottom: -320 }, // 0: above
			{ top: -120, bottom: -20 }, // 1: above (closest to viewport top)
			{ top: 160, bottom: 260 }, // 2: visible
			{ top: 680, bottom: 760 }, // 3: below (closest to viewport bottom)
			{ top: 900, bottom: 980 }, // 4: below
		];
		expect(computeOffViewportChangeTargets(viewport, targets)).toEqual({
			prevIndex: 1,
			nextIndex: 3,
		});
	});

	it("skips a single tall target spanning the entire viewport in favor of earlier/later targets", () => {
		const targets: VerticalBounds[] = [
			{ top: -300, bottom: -200 }, // 0: earlier target
			{ top: 20, bottom: 720 }, // 1: spans entire viewport [100..600]
			{ top: 820, bottom: 920 }, // 2: later target
		];
		expect(computeOffViewportChangeTargets(viewport, targets)).toEqual({
			prevIndex: 0,
			nextIndex: 2,
		});

		// When the spanning tall target is the only change, both buttons disable cleanly.
		expect(
			computeOffViewportChangeTargets(viewport, [{ top: 20, bottom: 720 }]),
		).toEqual({
			prevIndex: null,
			nextIndex: null,
		});
	});

	it("advances past a taller-than-viewport target already aligned at the top when jumping down", () => {
		// After jumping Down to a 650px-tall hunk, it aligns near container.top + 20.
		const targets: VerticalBounds[] = [
			{ top: 120, bottom: 770 }, // 0: tall hunk pinned near top of viewport [100..600]
			{ top: 840, bottom: 920 }, // 1: next hunk below
		];
		expect(computeOffViewportChangeTargets(viewport, targets)).toEqual({
			prevIndex: null,
			nextIndex: 1,
		});
	});

	it("computes scrollTop that places normal targets fully in view and aligns tall targets near top", () => {
		// Normal 80px target below viewport at top=740 (offset 640 from viewport top=100).
		const nextTop = computeScrollTopForTarget(200, viewport, {
			top: 740,
			bottom: 820,
		});
		// Target offset = 200 + 640 = 840; upper-third margin = 72 -> scrollTop = 768.
		expect(nextTop).toBe(768);
		const newTargetTop = 100 + (840 - nextTop);
		const newTargetBottom = newTargetTop + 80;
		expect(newTargetTop).toBeGreaterThanOrEqual(viewport.top);
		expect(newTargetBottom).toBeLessThanOrEqual(viewport.bottom);

		// Tall 700px target aligns 20px below container top.
		const tallTop = computeScrollTopForTarget(0, viewport, {
			top: 900,
			bottom: 1600,
		});
		expect(tallTop).toBe(780);
	});

	it("computes the active change index across scroll positions", () => {
		expect(computeActiveChangeIndex(viewport, [])).toBeNull();
		expect(
			computeActiveChangeIndex(viewport, [{ top: 700, bottom: 780 }]),
		).toBe(0);

		// Target covering the upper-third anchor (100 + 80 = 180) wins over earlier clipped or lower targets.
		expect(
			computeActiveChangeIndex(viewport, [
				{ top: 60, bottom: 115 }, // 0: clipped at top
				{ top: 160, bottom: 260 }, // 1: covers anchor 180
				{ top: 480, bottom: 560 }, // 2: lower in viewport
			]),
		).toBe(1);

		// When scrolled to the very top and all changes are below the viewport, clamps to first (0).
		expect(
			computeActiveChangeIndex(viewport, [
				{ top: 700, bottom: 760 },
				{ top: 900, bottom: 960 },
			]),
		).toBe(0);

		// When scrolled between distant hunks (none currently visible), selects the last hunk above.
		expect(
			computeActiveChangeIndex(viewport, [
				{ top: -500, bottom: -420 }, // 0: above
				{ top: -180, bottom: -100 }, // 1: most recently passed above
				{ top: 760, bottom: 840 }, // 2: below
			]),
		).toBe(1);
	});
});
