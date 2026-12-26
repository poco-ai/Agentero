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
			// A spring may have advanced since pointerdown while resolving intent.
			state.start = progress.get();
			if (
				Math.abs(dx) < dy * 1.3 ||
				(dx < 0 && state.start <= 0) ||
				(dx > 0 && state.start >= 1) ||
				window.getSelection()?.toString()
			)
				return cancel();
			e.currentTarget.setPointerCapture(e.pointerId);
			progress.stop();
			state.claimed = true;
		}
		if (!reduced)
			progress.set(Math.max(0, Math.min(1, state.start + dx / state.width)));
	}

	function up(e: PointerEvent<HTMLElement>) {
		const state = drag.current;
		drag.current = null;
		if (!state?.claimed) return;
		const end = reduced
			? state.start + ((e.clientX - state.x) * direction) / state.width
			: progress.get() + progress.getVelocity() * 0.18;
		const next = Number(end > (position ? 0.58 : 0.42));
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

export function MobileTabs({
	tab,
	onTab,
	library,
	agent,
	covered,
}: {
	tab: MobileTab;
	onTab: (tab: MobileTab) => void;
	library: ReactNode;
	agent: ReactNode;
	covered: boolean;
}) {
	const { x, events } = useSwipe(Number(tab === "agent"), -1, (value) =>
		onTab(value ? "agent" : "library"),
	);
	return (
		<div className="min-h-0 flex-1 overflow-hidden" {...events} inert={covered}>
			<motion.div className="mobile-pages flex h-full" style={{ x }}>
				<div className="h-full w-full shrink-0" inert={tab !== "library"}>
					{library}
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
	swipeEnabled = true,
	className = "mobile-reader-layer absolute inset-0 z-40 flex min-h-0 flex-col bg-background",
	onBack,
	children,
}: {
	active: boolean;
	swipeEnabled?: boolean;
	className?: string;
	onBack: () => void;
	children: ReactNode;
}) {
	const { x, events } = useSwipe(0, 1, onBack);
	return (
		<motion.div
			{...(swipeEnabled ? events : undefined)}
			style={{ x }}
			inert={!active}
			className={`${className} ${active ? "" : "invisible pointer-events-none"}`}
		>
			{children}
		</motion.div>
	);
}
