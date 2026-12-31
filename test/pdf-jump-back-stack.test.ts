import { describe, expect, it } from "vitest";
import {
	createJumpBackStack,
	JUMP_BACK_DEDUPE_DISTANCE_PX,
	JUMP_BACK_STACK_MAX,
	peekJumpOrigin,
	popJumpOrigin,
	pushJumpOrigin,
} from "@/lib/pdf/jump-back-stack";

describe("jump back stack", () => {
	it("keeps only the latest origin and clears after one pop", () => {
		let stack = createJumpBackStack();
		stack = pushJumpOrigin(stack, { x: 0, y: 0, page: 3 });
		stack = pushJumpOrigin(stack, { x: 0, y: 5000, page: 12 });

		expect(stack.entries).toHaveLength(1);
		const first = popJumpOrigin(stack);
		expect(first?.origin).toEqual({ x: 0, y: 5000, page: 12 });
		expect(popJumpOrigin(first?.stack ?? stack)).toBeNull();
	});

	it("peek returns the newest origin without popping", () => {
		let stack = createJumpBackStack();
		expect(peekJumpOrigin(stack)).toBeNull();
		stack = pushJumpOrigin(stack, { x: 10, y: 20, page: 4 });
		expect(peekJumpOrigin(stack)).toEqual({ x: 10, y: 20, page: 4 });
		expect(peekJumpOrigin(stack)).toEqual({ x: 10, y: 20, page: 4 });
		expect(stack.entries).toHaveLength(1);
	});

	it("skips a near-duplicate and replaces with a different page", () => {
		let stack = createJumpBackStack();
		stack = pushJumpOrigin(stack, { x: 100, y: 200, page: 5 });
		const same = pushJumpOrigin(stack, {
			x: 100 + JUMP_BACK_DEDUPE_DISTANCE_PX - 1,
			y: 200,
			page: 5,
		});
		expect(same).toBe(stack);
		expect(same.entries).toHaveLength(1);

		// A different page replaces the single remembered origin instead of stacking.
		stack = pushJumpOrigin(stack, {
			x: 100 + JUMP_BACK_DEDUPE_DISTANCE_PX - 1,
			y: 200,
			page: 6,
		});
		expect(stack.entries).toHaveLength(1);
		expect(peekJumpOrigin(stack)?.page).toBe(6);
	});

	it("keeps only the newest origin across repeated jumps", () => {
		let stack = createJumpBackStack();
		for (let i = 0; i < JUMP_BACK_STACK_MAX + 5; i++) {
			stack = pushJumpOrigin(stack, { x: 0, y: i * 1000, page: i + 1 });
		}
		expect(stack.entries).toHaveLength(JUMP_BACK_STACK_MAX);
		expect(peekJumpOrigin(stack)?.page).toBe(JUMP_BACK_STACK_MAX + 5);
		expect(stack.entries[0]?.page).toBe(JUMP_BACK_STACK_MAX + 5);
	});

	it("never mutates the input stack (safe for React state)", () => {
		const stack = createJumpBackStack();
		const pushed = pushJumpOrigin(stack, { x: 0, y: 0, page: 1 });
		expect(stack.entries).toHaveLength(0);
		expect(pushed.entries).toHaveLength(1);
		const popped = popJumpOrigin(pushed) ?? { stack: pushed, origin: null };
		expect(pushed.entries).toHaveLength(1);
		expect(popped.stack.entries).toHaveLength(0);
	});
});
