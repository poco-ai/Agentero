// @vitest-environment happy-dom

import { createSlatePlugin, KEYS } from "platejs";
import { createPlateEditor, Plate, PlateContent } from "platejs/react";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	applyEvictedEquationPlaceholder,
	clearEvictedEquationPlaceholderStyles,
	EquationElement,
	InlineEquationElement,
	measureEquationBox,
	resetEquationBoxCache,
} from "@/components/editor/nodes/block/equation-node";
import { resetInViewPools } from "@/hooks/use-in-view";

type ObserverRecord = {
	callback: IntersectionObserverCallback;
	options?: IntersectionObserverInit;
	observed: Element[];
};

let observers: ObserverRecord[] = [];

class MockIntersectionObserver {
	callback: IntersectionObserverCallback;
	options?: IntersectionObserverInit;
	observed: Element[] = [];
	constructor(
		callback: IntersectionObserverCallback,
		options?: IntersectionObserverInit,
	) {
		this.callback = callback;
		this.options = options;
		observers.push(this as unknown as ObserverRecord);
	}
	observe(element: Element) {
		this.observed.push(element);
	}
	unobserve(element: Element) {
		this.observed = this.observed.filter((item) => item !== element);
	}
	disconnect() {
		this.observed = [];
	}
}

function makeRect(top: number, height: number, width: number): DOMRect {
	return {
		top,
		bottom: top + height,
		left: 0,
		right: width,
		width,
		height,
		x: 0,
		y: top,
		toJSON: () => ({}),
	} as DOMRect;
}

function feed(
	observer: ObserverRecord,
	target: Element,
	isIntersecting: boolean,
) {
	observer.callback(
		[
			{
				isIntersecting,
				target,
			} as unknown as IntersectionObserverEntry,
		],
		observer as unknown as IntersectionObserver,
	);
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
	observers = [];
	resetInViewPools();
	resetEquationBoxCache();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => {
		root.unmount();
	});
	container.remove();
	resetInViewPools();
	resetEquationBoxCache();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("equation placeholder measurement and baseline preservation", () => {
	it("measures inline baseline depth via temporary probe and cleans up the probe", () => {
		const el = document.createElement("span");
		el.innerHTML = `<span class="katex">x</span>`;
		el.getBoundingClientRect = () => makeRect(100, 28, 60);

		const originalGetRect = HTMLElement.prototype.getBoundingClientRect;
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
			function (this: HTMLElement) {
				if (this === el) return makeRect(100, 28, 60);
				if (this.dataset.equationBaselineProbe !== undefined) {
					// Baseline sits at y=120 inside [100, 128] => 8px below baseline.
					return makeRect(120, 0, 0);
				}
				return originalGetRect.call(this);
			},
		);

		const box = measureEquationBox(el, true);
		expect(box).toEqual({ width: 60, height: 28, baselineDepth: 8 });
		expect(el.querySelector("[data-equation-baseline-probe]")).toBeNull();

		const displayBox = measureEquationBox(el, false);
		expect(displayBox).toEqual({ width: 60, height: 28, baselineDepth: 0 });
	});

	it("preserves inline baseline with a single strut on eviction and clears styles on re-render", () => {
		const el = document.createElement("span");
		el.innerHTML = `<span class="katex"><span>a</span><span>b</span></span>`;

		applyEvictedEquationPlaceholder(
			el,
			{ width: 60, height: 28, baselineDepth: 8 },
			{ preserveBox: true, preserveHeight: false },
		);

		expect(el.style.display).toBe("inline-block");
		expect(el.style.width).toBe("60px");
		expect(el.style.height).toBe("28px");
		expect(el.style.lineHeight).toBe("0");
		expect(el.style.fontSize).toBe("0px");
		expect(el.children).toHaveLength(1);
		const strut = el.firstElementChild as HTMLElement;
		expect(strut.dataset.equationBaselineStrut).toBe("");
		expect(strut.getAttribute("aria-hidden")).toBe("true");
		expect(strut.style.display).toBe("inline-block");
		expect(strut.style.width).toBe("0px");
		expect(strut.style.height).toBe("28px");
		expect(strut.style.verticalAlign).toBe("-8px");

		clearEvictedEquationPlaceholderStyles(el);
		expect(el.style.display).toBe("");
		expect(el.style.width).toBe("");
		expect(el.style.height).toBe("");
		expect(el.style.lineHeight).toBe("");
		expect(el.style.fontSize).toBe("");
		expect(el.style.minHeight).toBe("");

		// When baselineDepth is 0, no strut child is needed.
		applyEvictedEquationPlaceholder(
			el,
			{ width: 24, height: 18, baselineDepth: 0 },
			{ preserveBox: true, preserveHeight: false },
		);
		expect(el.children).toHaveLength(0);
		expect(el.style.lineHeight).toBe("");
		expect(el.style.fontSize).toBe("");
	});

	it("preserves display equation height or falls back to 64px before first render", () => {
		const el = document.createElement("div");
		applyEvictedEquationPlaceholder(
			el,
			{ width: 0, height: 0, baselineDepth: 0 },
			{ preserveBox: false, preserveHeight: true },
		);
		expect(el.style.minHeight).toBe("64px");

		applyEvictedEquationPlaceholder(
			el,
			{ width: 400, height: 92, baselineDepth: 0 },
			{ preserveBox: false, preserveHeight: true },
		);
		expect(el.style.minHeight).toBe("92px");
		expect(el.children).toHaveLength(0);
	});

	it("defers equation eviction while scrolling and reuses cached dimensions for repeated formulas", async () => {
		vi.useFakeTimers();

		const ParagraphPlugin = createSlatePlugin({
			key: KEYS.p,
			node: { isElement: true },
		});
		const InlineEqPlugin = createSlatePlugin({
			key: KEYS.inlineEquation,
			node: { isElement: true, isInline: true, isVoid: true },
		}).withComponent(InlineEquationElement);
		const BlockEqPlugin = createSlatePlugin({
			key: KEYS.equation,
			node: { isElement: true, isVoid: true },
		}).withComponent(EquationElement);

		const originalGetRect = HTMLElement.prototype.getBoundingClientRect;
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
			function (this: HTMLElement) {
				if (this.dataset.equationBaselineProbe !== undefined) {
					return makeRect(118, 0, 0);
				}
				if (this.className?.includes("font-mono")) {
					return makeRect(100, 24, 52);
				}
				if (this.className?.includes("agentero-scroll-x-only")) {
					return makeRect(200, 88, 300);
				}
				// Ensure wrapper elements are non-zero so useInView subscribes.
				return makeRect(0, 24, 60);
			},
		);

		const scrollEl = document.createElement("div");
		scrollEl.style.overflowY = "auto";
		container.append(scrollEl);
		const scrollRoot = createRoot(scrollEl);

		const editor = createPlateEditor({
			plugins: [ParagraphPlugin, InlineEqPlugin, BlockEqPlugin],
			value: [
				{
					type: KEYS.p,
					children: [
						{ text: "A " },
						{
							type: KEYS.inlineEquation,
							texExpression: "\\frac{a}{b}",
							children: [{ text: "" }],
						},
						{ text: " and " },
						{
							type: KEYS.inlineEquation,
							texExpression: "\\frac{a}{b}",
							children: [{ text: "" }],
						},
						{ text: "" },
					],
				},
				{
					type: KEYS.equation,
					texExpression: "E = mc^2",
					children: [{ text: "" }],
				},
			],
		});

		try {
			await act(async () => {
				scrollRoot.render(
					createElement(
						Plate,
						{ editor, readOnly: true },
						createElement(PlateContent),
					),
				);
			});

			// All three equations share the scroll container's enter + evict observers.
			expect(observers).toHaveLength(2);
			const [enter, exit] = observers;
			expect(enter.options?.root).toBe(scrollEl);
			expect(enter.options?.rootMargin).toBe("1200px 0px");
			expect(exit.options?.root).toBe(scrollEl);
			expect(exit.options?.rootMargin).toBe("2400px 0px");
			expect(enter.observed).toHaveLength(3);

			const [firstInlineWrapper, secondInlineWrapper, displayWrapper] =
				enter.observed;

			// Enter only the first inline equation and the display equation.
			await act(async () => {
				feed(enter, firstInlineWrapper, true);
				feed(enter, displayWrapper, true);
			});

			const katexContainers =
				scrollEl.querySelectorAll<HTMLElement>(".font-mono");
			expect(katexContainers).toHaveLength(2);
			expect(katexContainers[0].querySelector(".katex")).not.toBeNull();
			// Second inline equation has not entered yet.
			expect(katexContainers[1].querySelector(".katex")).toBeNull();

			// Evicting the first inline equation is deferred during scrolling.
			await act(async () => {
				feed(exit, firstInlineWrapper, false);
			});
			expect(katexContainers[0].querySelector(".katex")).not.toBeNull();

			// Scrolling postpones eviction.
			await act(async () => {
				vi.advanceTimersByTime(100);
				scrollEl.dispatchEvent(new Event("scroll"));
				vi.advanceTimersByTime(100);
			});
			expect(katexContainers[0].querySelector(".katex")).not.toBeNull();

			// After scroll settles past 180ms, eviction replaces KaTeX with sized baseline placeholder.
			await act(async () => {
				vi.advanceTimersByTime(180);
			});
			expect(katexContainers[0].querySelector(".katex")).toBeNull();
			expect(katexContainers[0].style.width).toBe("52px");
			expect(katexContainers[0].style.height).toBe("24px");
			const strut = katexContainers[0].querySelector<HTMLElement>(
				"[data-equation-baseline-strut]",
			);
			expect(strut).not.toBeNull();
			expect(strut?.style.verticalAlign).toBe("-6px");

			// Re-entering clears placeholder styles and restores KaTeX.
			await act(async () => {
				feed(enter, firstInlineWrapper, true);
			});
			expect(katexContainers[0].querySelector(".katex")).not.toBeNull();
			expect(katexContainers[0].style.display).toBe("");
			expect(katexContainers[0].style.lineHeight).toBe("");
			expect(katexContainers[0].style.fontSize).toBe("");

			// A newly mounted offscreen equation with the same TeX gets the cached
			// footprint immediately before its first render.
			const editor2 = createPlateEditor({
				plugins: [ParagraphPlugin, InlineEqPlugin, BlockEqPlugin],
				value: [
					{
						type: KEYS.p,
						children: [
							{ text: "" },
							{
								type: KEYS.inlineEquation,
								texExpression: "\\frac{a}{b}",
								children: [{ text: "" }],
							},
							{ text: "" },
						],
					},
					{
						type: KEYS.equation,
						texExpression: "E = mc^2",
						children: [{ text: "" }],
					},
				],
			});
			const scrollEl2 = document.createElement("div");
			scrollEl2.style.overflowY = "auto";
			container.append(scrollEl2);
			const scrollRoot2 = createRoot(scrollEl2);
			try {
				await act(async () => {
					scrollRoot2.render(
						createElement(
							Plate,
							{ editor: editor2, readOnly: true },
							createElement(PlateContent),
						),
					);
				});
				const cachedInline = scrollEl2.querySelector<HTMLElement>(".font-mono");
				expect(cachedInline?.style.width).toBe("52px");
				expect(cachedInline?.style.height).toBe("24px");
				expect(
					cachedInline?.querySelector<HTMLElement>(
						"[data-equation-baseline-strut]",
					)?.style.verticalAlign,
				).toBe("-6px");
				const cachedDisplay = scrollEl2.querySelector<HTMLElement>(
					".agentero-scroll-x-only",
				);
				expect(cachedDisplay?.style.minHeight).toBe("88px");
			} finally {
				await act(async () => {
					scrollRoot2.unmount();
				});
				scrollEl2.remove();
			}

			// Keep reference to secondInlineWrapper used cleanly.
			expect(secondInlineWrapper).toBeDefined();
			expect(originalGetRect).toBeDefined();
		} finally {
			await act(async () => {
				scrollRoot.unmount();
			});
			scrollEl.remove();
		}
	});
});
