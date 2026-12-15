import {
	animate,
	motion,
	useMotionValue,
	useReducedMotion,
	useTransform,
} from "motion/react";
import {
	type PointerEvent,
	type ReactNode,
	useCallback,
	useLayoutEffect,
	useRef,
} from "react";
import type { MobileTab } from "./mobile-nav";

type Drag = {
	id: number;
	x: number;
	y: number;
	start: number;
	width: number;
	claimed: boolean;
};

// Both a page and a tab move one viewport per unit. Preserve this fraction
// through rotation and when a drag interrupts a settling animation.
function useSwipe(
	position: number,
	direction: 1 | -1,
	onChange: (value: number) => void,
	max = 1,
) {
	const reduced = useReducedMotion();
	const progress = useMotionValue(position);
	const x = useTransform(progress, (value) => `${direction * value * 100}%`);
	const drag = useRef<Drag | null>(null);

	const settle = useCallback(
		(value: number, complete?: () => void) => {
			if (reduced) {
				progress.jump(value);
				complete?.();
				return;
			}
			animate(progress, value, {
				type: "spring",
				stiffness: 470,
				damping: 44,
				velocity: progress.getVelocity(),
				onComplete: complete,
			});
		},
		[progress, reduced],
	);

	useLayoutEffect(() => {
		if (!drag.current && progress.get() !== position) settle(position);
	}, [position, progress, settle]);

	function cancel() {
		if (drag.current?.claimed) settle(position);
		drag.current = null;
	}

	function down(e: PointerEvent<HTMLElement>) {
		if (!e.isPrimary) return cancel();
		if (
			e.button !== 0 ||
			!(e.target instanceof Element) ||
			!e.currentTarget.contains(e.target)
		)
			return;
		if (
			e.target.closest(
				"textarea, input, select, a, pre, [contenteditable=true], [data-no-swipe], [data-pdf-chrome], [data-pdf-selecting]",
			)
		)
			return;
		const rect = e.currentTarget.getBoundingClientRect();
		if (
			direction === 1 &&
			(e.clientX - rect.left > 28 || e.target.closest("button"))
		)
			return;
		if (window.getSelection()?.toString()) return;
		drag.current = {
			id: e.pointerId,
			x: e.clientX,
			y: e.clientY,
			start: progress.get(),
			width: rect.width,
			claimed: false,
		};
	}

	function move(e: PointerEvent<HTMLElement>) {
		const state = drag.current;
		if (!state || e.pointerId !== state.id) return;
		const dx = (e.clientX - state.x) * direction;
		if (!state.claimed) {
			const dy = Math.abs(e.clientY - state.y);
			if (Math.max(Math.abs(dx), dy) < 9) return;
			if (
				Math.abs(dx) < dy * 1.3 ||
				(dx < 0 && state.start <= 0) ||
				(dx > 0 && state.start >= max) ||
				window.getSelection()?.toString()
			)
				return cancel();
			e.currentTarget.setPointerCapture(e.pointerId);
			progress.stop();
			state.claimed = true;
		}
		if (!reduced)
			progress.set(Math.max(0, Math.min(max, state.start + dx / state.width)));
	}

	function up(e: PointerEvent<HTMLElement>) {
		const state = drag.current;
		drag.current = null;
		if (!state?.claimed) return;
		const end = reduced
			? state.start + ((e.clientX - state.x) * direction) / state.width
			: progress.get() + progress.getVelocity() * 0.18;
		const delta = end - position;
		const next =
			delta > 0.42
				? Math.min(max, position + 1)
				: delta < -0.42
					? Math.max(0, position - 1)
					: position;
		if (next === position) settle(position);
		else if (direction === 1) settle(1, () => onChange(1));
		else onChange(next);
	}

	return {
		x,
		events: {
			onPointerDownCapture: down,
			onPointerMoveCapture: move,
			onPointerUpCapture: up,
			onPointerCancelCapture: cancel,
		},
	};
}

const MOBILE_TABS: readonly MobileTab[] = ["library", "feed", "agent"];

export function MobileTabs({
	tab,
	onTab,
	library,
	feed,
	agent,
	covered,
}: {
	tab: MobileTab;
	onTab: (tab: MobileTab) => void;
	library: ReactNode;
	feed: ReactNode;
	agent: ReactNode;
	covered: boolean;
}) {
	const index = Math.max(0, MOBILE_TABS.indexOf(tab));
	const { x, events } = useSwipe(
		index,
		-1,
		(value) => onTab(MOBILE_TABS[value] ?? "library"),
		MOBILE_TABS.length - 1,
	);
	return (
		<div className="min-h-0 flex-1 overflow-hidden" {...events} inert={covered}>
			<motion.div className="mobile-pages flex h-full" style={{ x }}>
				<div className="h-full w-full shrink-0" inert={tab !== "library"}>
					{library}
				</div>
				<div className="h-full w-full shrink-0" inert={tab !== "feed"}>
					{feed}
				</div>
				<div className="h-full w-full shrink-0" inert={tab !== "agent"}>
					{agent}
				</div>
			</motion.div>
		</div>
	);
}

export function EdgeSwipeBack({
	active,
	onBack,
	children,
}: {
	active: boolean;
	onBack: () => void;
	children: ReactNode;
}) {
	const { x, events } = useSwipe(0, 1, onBack);
	return (
		<motion.div
			{...events}
			style={{ x }}
			inert={!active}
			className={`mobile-reader-layer absolute inset-0 z-40 flex min-h-0 flex-col bg-background ${active ? "" : "invisible pointer-events-none"}`}
		>
			{children}
		</motion.div>
	);
}
