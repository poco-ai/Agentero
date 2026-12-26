import {
	type ChangeEvent,
	type ComponentPropsWithRef,
	useEffect,
	useRef,
} from "react";
import { cn } from "@/lib/core/utils";

/** Idle gap after which a continuous pixel wheel stream starts a new gesture. */
const WHEEL_GESTURE_IDLE_MS = 140;
/** Minimum pixel delta treated as an immediate discrete wheel tick. */
const WHEEL_DISCRETE_DELTA_PX = 24;
/** Accumulated pixel delta required per subsequent step in a trackpad stream. */
const WHEEL_STREAM_STEP_PX = 28;

function decimalPlaces(value: number): number {
	if (!Number.isFinite(value)) return 0;
	const text = String(value).toLowerCase();
	const expIndex = text.indexOf("e-");
	if (expIndex !== -1) {
		const exp = Number.parseInt(text.slice(expIndex + 2), 10);
		const mantissa = text.slice(0, expIndex);
		const dotIndex = mantissa.indexOf(".");
		return exp + (dotIndex === -1 ? 0 : mantissa.length - dotIndex - 1);
	}
	const dotIndex = text.indexOf(".");
	return dotIndex === -1 ? 0 : text.length - dotIndex - 1;
}

/** Step a range value cleanly without binary floating-point drift. */
export function stepRangeValue(
	current: number,
	direction: -1 | 1,
	{ min, max, step }: { min: number; max: number; step: number },
): number {
	const safeStep = Number.isFinite(step) && step > 0 ? step : 1;
	const base = Number.isFinite(current) ? current : min;
	const precision = Math.max(
		decimalPlaces(safeStep),
		decimalPlaces(min),
		decimalPlaces(max),
	);
	const rounded = Number((base + direction * safeStep).toFixed(precision));
	return Math.min(max, Math.max(min, rounded));
}

/**
 * Attach a non-passive wheel listener that maps vertical scrolling to discrete
 * slider steps while keeping trackpad micro-deltas controllable and preventing
 * parent scroll containers from jumping at range boundaries.
 */
export function attachWheelStepListener(
	target: HTMLElement,
	onStep: (direction: -1 | 1) => void,
): () => void {
	let accumulated = 0;
	let lastDirection: -1 | 1 | 0 = 0;
	let lastEventAt = 0;

	const handleWheel = (event: WheelEvent) => {
		if (event.ctrlKey || event.metaKey || event.deltaY === 0) return;

		event.preventDefault();
		event.stopPropagation();

		const direction: -1 | 1 = event.deltaY < 0 ? 1 : -1;
		const absDelta = Math.abs(event.deltaY);
		const now = Date.now();
		const isDiscrete =
			event.deltaMode !== 0 || absDelta >= WHEEL_DISCRETE_DELTA_PX;
		const isFreshGesture =
			lastDirection !== direction || now - lastEventAt > WHEEL_GESTURE_IDLE_MS;

		lastEventAt = now;
		lastDirection = direction;

		if (isDiscrete || isFreshGesture) {
			accumulated = 0;
			onStep(direction);
			return;
		}

		accumulated += absDelta;
		if (accumulated >= WHEEL_STREAM_STEP_PX) {
			accumulated = 0;
			onStep(direction);
		}
	};

	target.addEventListener("wheel", handleWheel, { passive: false });
	return () => target.removeEventListener("wheel", handleWheel);
}

function toFiniteNumber(
	value: number | string | readonly string[] | undefined,
	fallback: number,
): number {
	const num = typeof value === "number" ? value : Number(value);
	return Number.isFinite(num) ? num : fallback;
}

export interface RangeSliderProps
	extends Omit<ComponentPropsWithRef<"input">, "type"> {
	onValueChange?: (value: number) => void;
	/** Step size used for wheel adjustments; defaults to `step` (or `1`). */
	wheelStep?: number;
	/** Optional custom stepping function for non-linear or unit-converted ranges. */
	onWheelStep?: (currentValue: number, direction: -1 | 1) => number;
}

/**
 * Unified Apple-style native range slider with hover wheel adjustment.
 * Uses a non-passive wheel listener so scrolling over the control steps its
 * value without scrolling the surrounding pane.
 */
export function RangeSlider({
	className,
	min = 0,
	max = 100,
	step = 1,
	wheelStep,
	value,
	disabled = false,
	onChange,
	onValueChange,
	onWheelStep,
	ref,
	...props
}: RangeSliderProps) {
	const inputRef = useRef<HTMLInputElement | null>(null);
	const numericMin = toFiniteNumber(min, 0);
	const numericMax = toFiniteNumber(max, 100);
	const numericStep = step === "any" ? 1 : toFiniteNumber(step, 1);
	const effectiveWheelStep =
		wheelStep !== undefined && Number.isFinite(wheelStep) && wheelStep > 0
			? wheelStep
			: numericStep;
	const controlledValue =
		value !== undefined ? toFiniteNumber(value, numericMin) : undefined;
	const pendingValueRef = useRef<number | undefined>(controlledValue);

	useEffect(() => {
		pendingValueRef.current = controlledValue;
	}, [controlledValue]);

	const latestRef = useRef({
		min: numericMin,
		max: numericMax,
		wheelStep: effectiveWheelStep,
		controlledValue,
		onValueChange,
		onWheelStep,
	});
	latestRef.current = {
		min: numericMin,
		max: numericMax,
		wheelStep: effectiveWheelStep,
		controlledValue,
		onValueChange,
		onWheelStep,
	};

	useEffect(() => {
		const el = inputRef.current;
		if (!el || disabled) return;

		return attachWheelStepListener(el, (direction) => {
			const latest = latestRef.current;
			const current =
				latest.controlledValue !== undefined
					? (pendingValueRef.current ?? latest.controlledValue)
					: el.valueAsNumber;
			const rawNext = latest.onWheelStep
				? latest.onWheelStep(current, direction)
				: stepRangeValue(current, direction, {
						min: latest.min,
						max: latest.max,
						step: latest.wheelStep,
					});
			const next = Math.min(latest.max, Math.max(latest.min, rawNext));
			if (next === current) return;

			if (latest.controlledValue === undefined) {
				el.value = String(next);
			} else {
				pendingValueRef.current = next;
			}
			latest.onValueChange?.(next);
		});
	}, [disabled]);

	const setRefs = (node: HTMLInputElement | null) => {
		inputRef.current = node;
		if (typeof ref === "function") {
			ref(node);
		} else if (ref) {
			ref.current = node;
		}
	};

	const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
		const next = event.currentTarget.valueAsNumber;
		if (controlledValue !== undefined && Number.isFinite(next)) {
			pendingValueRef.current = next;
		}
		onChange?.(event);
		if (Number.isFinite(next)) {
			onValueChange?.(next);
		}
	};

	return (
		<input
			{...props}
			ref={setRefs}
			type="range"
			min={min}
			max={max}
			step={step}
			value={value}
			disabled={disabled}
			onChange={handleChange}
			className={cn("apple-range", className)}
		/>
	);
}
