// @vitest-environment happy-dom

import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	findScrollRoot,
	resetInViewPools,
	useInView,
} from "@/hooks/use-in-view";

type ObserverRecord = {
	callback: IntersectionObserverCallback;
	options?: IntersectionObserverInit;
	observed: Element[];
	observeCount: number;
	unobserveCount: number;
	disconnected: boolean;
};

let observers: ObserverRecord[] = [];

class MockIntersectionObserver {
	callback: IntersectionObserverCallback;
	options?: IntersectionObserverInit;
	observed: Element[] = [];
	observeCount = 0;
	unobserveCount = 0;
	disconnected = false;
	constructor(
		callback: IntersectionObserverCallback,
		options?: IntersectionObserverInit,
	) {
		this.callback = callback;
		this.options = options;
		observers.push(this as unknown as ObserverRecord);
	}
	observe(element: Element) {
		this.observeCount += 1;
		this.observed.push(element);
	}
	unobserve(element: Element) {
		this.unobserveCount += 1;
		this.observed = this.observed.filter((item) => item !== element);
	}
	disconnect() {
		this.disconnected = true;
	}
}

let root: Root;
let container: HTMLDivElement;
let latest: boolean | null = null;

function mockRect(
	node: Element,
	rect: { top?: number; left?: number; width: number; height: number },
) {
	const top = rect.top ?? 0;
	const left = rect.left ?? 0;
	node.getBoundingClientRect = () =>
		({
			top,
			left,
			bottom: top + rect.height,
			right: left + rect.width,
			width: rect.width,
			height: rect.height,
			x: left,
			y: top,
			toJSON: () => ({}),
		}) as DOMRect;
}

function Fixture({
	keepAlive,
	size = { width: 40, height: 12 },
	rootOption,
	evictDelayMs,
}: {
	keepAlive: boolean;
	size?: { width: number; height: number };
	rootOption?: Element | null;
	evictDelayMs?: number;
}) {
	const ref = useRef<HTMLDivElement>(null);
	const inView = useInView(ref, {
		keepAlive,
		rootMargin: "1200px 0px",
		...(rootOption !== undefined ? { root: rootOption } : {}),
		...(evictDelayMs !== undefined ? { evictDelayMs } : {}),
	});
	latest = inView;
	return createElement("div", {
		ref: (node: HTMLDivElement | null) => {
			ref.current = node;
			if (node) mockRect(node, size);
		},
		"data-in-view": String(inView),
	});
}

async function mount(props: Parameters<typeof Fixture>[0]) {
	await act(async () => {
		root.render(createElement(Fixture, props));
	});
}

/** Shared pools dispatch by `entry.target`, so entries must carry it. */
function feed(
	observer: ObserverRecord,
	isIntersecting: boolean,
	target: Element = observer.observed[0],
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

function parseVerticalMarginPx(rootMargin?: string): number {
	const match = rootMargin?.match(/(-?\d+(?:\.\d+)?)px/);
	return match ? Number(match[1]) : 0;
}

beforeEach(() => {
	observers = [];
	latest = null;
	resetInViewPools();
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
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("useInView", () => {
	it("latches on the first hit with a single shared observer", async () => {
		await mount({ keepAlive: true });

		// One pool for the margin, shared by every consumer — not one observer per
		// hook (a math-heavy note would otherwise hold thousands).
		expect(observers).toHaveLength(1);
		const observer = observers[0];
		expect(observer.observed).toHaveLength(1);
		expect(observer.options?.root).toBeNull();
		expect(observer.options?.rootMargin).toBe("1200px 0px");

		await act(async () => {
			feed(observer, true);
		});
		expect(latest).toBe(true);
		// Latched consumer unsubscribes immediately and cleans up its empty pool.
		expect(observer.observed).toHaveLength(0);
		expect(observer.disconnected).toBe(true);

		await act(async () => {
			feed(observer, false);
		});
		// Latched: the work is done once.
		expect(latest).toBe(true);
	});

	it("separates the enter and evict bands without observer churn when keepAlive is false", async () => {
		await mount({ keepAlive: false });
		// Two margins => two shared observers: rendering changes the element's own
		// box, so a single threshold would evict and re-enter forever.
		expect(observers).toHaveLength(2);
		const [enter, exit] = observers;
		expect(enter.options?.rootMargin).toBe("1200px 0px");
		expect(exit.options?.rootMargin).toBe("2400px 0px");
		expect(enter.observeCount).toBe(1);
		expect(exit.observeCount).toBe(1);

		await act(async () => {
			feed(enter, true);
		});
		expect(latest).toBe(true);

		// Still inside the wider eviction band: must not flip — this is the dead
		// band that stops the boundary from oscillating.
		await act(async () => {
			feed(exit, true);
		});
		expect(latest).toBe(true);

		// Scrolled well past: the heavy content gives its nodes back.
		await act(async () => {
			feed(exit, false);
		});
		expect(latest).toBe(false);

		await act(async () => {
			feed(enter, true);
		});
		expect(latest).toBe(true);

		// Toggling inView must not tear down and re-observe the element.
		expect(enter.observeCount).toBe(1);
		expect(enter.unobserveCount).toBe(0);
		expect(exit.observeCount).toBe(1);
		expect(exit.unobserveCount).toBe(0);
	});

	it("shares one observer across many consumers on the same root and margin", async () => {
		const refA = { current: null } as React.RefObject<HTMLDivElement | null>;
		const refB = { current: null } as React.RefObject<HTMLDivElement | null>;
		const sized =
			(ref: React.RefObject<HTMLDivElement | null>) =>
			(node: HTMLDivElement | null) => {
				ref.current = node;
				if (node) mockRect(node, { width: 40, height: 12 });
			};
		function Many() {
			useInView(refA, { keepAlive: false, rootMargin: "1200px 0px" });
			useInView(refB, { keepAlive: false, rootMargin: "1200px 0px" });
			return createElement("div", null, [
				createElement("div", { key: "a", ref: sized(refA) }),
				createElement("div", { key: "b", ref: sized(refB) }),
			]);
		}
		await act(async () => {
			root.render(createElement(Many));
		});

		// Still two pools total (enter + evict), each observing both elements.
		expect(observers).toHaveLength(2);
		expect(observers[0].observed).toHaveLength(2);
		expect(observers[1].observed).toHaveLength(2);
	});

	it("treats a zero-area target as visible so content cannot get stuck", async () => {
		await mount({ keepAlive: false, size: { width: 0, height: 0 } });

		expect(latest).toBe(true);
	});

	it("unobserves and disconnects empty observer pools once the last listener unmounts", async () => {
		await mount({ keepAlive: false });
		expect(observers[0].observed).toHaveLength(1);
		expect(observers[0].disconnected).toBe(false);

		await act(async () => {
			root.unmount();
		});

		expect(observers[0].observed).toHaveLength(0);
		expect(observers[1].observed).toHaveLength(0);
		expect(observers[0].disconnected).toBe(true);
		expect(observers[1].disconnected).toBe(true);
	});

	it("auto-resolves the nearest scrollable ancestor and isolates pools per scroll root", async () => {
		const refA = { current: null } as React.RefObject<HTMLDivElement | null>;
		const refB = { current: null } as React.RefObject<HTMLDivElement | null>;
		const refViewport = {
			current: null,
		} as React.RefObject<HTMLDivElement | null>;
		let scrollRootA: HTMLDivElement | null = null;
		let scrollRootB: HTMLDivElement | null = null;
		const sized =
			(ref: React.RefObject<HTMLDivElement | null>) =>
			(node: HTMLDivElement | null) => {
				ref.current = node;
				if (node) mockRect(node, { width: 40, height: 12 });
			};

		function SplitPanes({ showB = true }: { showB?: boolean }) {
			useInView(refA, { keepAlive: false, rootMargin: "1200px 0px" });
			useInView(refB, {
				enabled: showB,
				keepAlive: false,
				rootMargin: "1200px 0px",
			});
			useInView(refViewport, {
				keepAlive: false,
				root: null,
				rootMargin: "1200px 0px",
			});
			return createElement("div", null, [
				createElement(
					"div",
					{
						key: "pane-a",
						ref: (node: HTMLDivElement | null) => {
							scrollRootA = node;
						},
						style: { overflowY: "auto" },
					},
					[
						createElement("div", { key: "a", ref: sized(refA) }),
						createElement("div", { key: "vp", ref: sized(refViewport) }),
					],
				),
				showB
					? createElement(
							"div",
							{
								key: "pane-b",
								ref: (node: HTMLDivElement | null) => {
									scrollRootB = node;
								},
								style: { overflowY: "scroll" },
							},
							createElement("div", { ref: sized(refB) }),
						)
					: null,
			]);
		}

		await act(async () => {
			root.render(createElement(SplitPanes, { showB: true }));
		});

		// Three distinct roots (scrollRootA, viewport null, scrollRootB) x 2 bands = 6 observers.
		expect(observers).toHaveLength(6);
		const forA = observers.filter((o) => o.options?.root === scrollRootA);
		const forB = observers.filter((o) => o.options?.root === scrollRootB);
		const forViewport = observers.filter((o) => o.options?.root === null);
		expect(forA).toHaveLength(2);
		expect(forB).toHaveLength(2);
		expect(forViewport).toHaveLength(2);

		// Closing pane B disconnects only pane B's observers; pane A stays active.
		await act(async () => {
			root.render(createElement(SplitPanes, { showB: false }));
		});
		expect(forB.every((o) => o.disconnected)).toBe(true);
		expect(forA.every((o) => !o.disconnected)).toBe(true);
		expect(forViewport.every((o) => !o.disconnected)).toBe(true);
	});

	it("skips a non-overflowing inner auto wrapper when an outer scroll container actually overflows", () => {
		const outer = document.createElement("div");
		outer.style.overflowY = "auto";
		Object.defineProperty(outer, "clientHeight", { value: 400 });
		Object.defineProperty(outer, "scrollHeight", { value: 3000 });

		const inner = document.createElement("div");
		inner.style.overflowX = "hidden";
		inner.style.overflowY = "auto";
		Object.defineProperty(inner, "clientHeight", { value: 3000 });
		Object.defineProperty(inner, "scrollHeight", { value: 3000 });

		const target = document.createElement("span");
		inner.append(target);
		outer.append(inner);
		container.append(outer);

		expect(findScrollRoot(target)).toBe(outer);

		// When neither ancestor currently overflows, fall back to the nearest candidate.
		const shortOuter = document.createElement("div");
		shortOuter.style.overflowY = "auto";
		const shortTarget = document.createElement("span");
		shortOuter.append(shortTarget);
		container.append(shortOuter);
		expect(findScrollRoot(shortTarget)).toBe(shortOuter);
	});

	it("defers eviction during active scrolling and cancels it when re-entering", async () => {
		vi.useFakeTimers();
		let idleCallback: (() => void) | null = null;
		const cancelIdle = vi.fn(() => {
			idleCallback = null;
		});
		const requestIdle = vi.fn((cb: () => void) => {
			idleCallback = cb;
			return 42;
		});
		vi.stubGlobal("requestIdleCallback", requestIdle);
		vi.stubGlobal("cancelIdleCallback", cancelIdle);

		const scrollEl = document.createElement("div");
		scrollEl.style.overflowY = "auto";
		container.append(scrollEl);
		const scrollRoot = createRoot(scrollEl);

		try {
			await act(async () => {
				scrollRoot.render(
					createElement(Fixture, { keepAlive: false, evictDelayMs: 180 }),
				);
			});

			const [enter, exit] = observers;
			expect(enter.options?.root).toBe(scrollEl);

			await act(async () => {
				feed(enter, true);
			});
			expect(latest).toBe(true);

			// Leave the eviction band -> eviction is deferred, not immediate.
			await act(async () => {
				feed(exit, false);
			});
			expect(latest).toBe(true);

			// Continuous scrolling keeps postponing eviction.
			await act(async () => {
				vi.advanceTimersByTime(120);
				scrollEl.dispatchEvent(new Event("scroll"));
				vi.advanceTimersByTime(120);
				scrollEl.dispatchEvent(new Event("scroll"));
				vi.advanceTimersByTime(120);
			});
			expect(latest).toBe(true);
			expect(requestIdle).not.toHaveBeenCalled();

			// Re-entering the wider eviction band cancels the pending eviction.
			await act(async () => {
				feed(exit, true);
				vi.advanceTimersByTime(500);
			});
			expect(latest).toBe(true);
			expect(requestIdle).not.toHaveBeenCalled();

			// Leaving again and letting scroll settle triggers idle eviction.
			await act(async () => {
				feed(exit, false);
				vi.advanceTimersByTime(180);
			});
			expect(requestIdle).toHaveBeenCalledTimes(1);
			// Still rendered until idle callback runs; another scroll cancels idle.
			expect(latest).toBe(true);
			await act(async () => {
				scrollEl.dispatchEvent(new Event("scroll"));
			});
			expect(cancelIdle).toHaveBeenCalledWith(42);
			expect(latest).toBe(true);

			// Settle again and run the idle callback.
			await act(async () => {
				vi.advanceTimersByTime(180);
			});
			expect(idleCallback).not.toBeNull();
			await act(async () => {
				idleCallback?.();
			});
			expect(latest).toBe(false);
		} finally {
			await act(async () => {
				scrollRoot.unmount();
			});
		}
	});

	it("keeps a 1200px enter / 2400px evict band working inside a clipping scroll container (#1388)", async () => {
		// Geometry-aware IntersectionObserver mock replicating browser clipping:
		// when root is null (viewport), an intermediate overflow-y: auto container
		// clips the target rect to the container's visible rect before rootMargin
		// is applied; when root is the scroll container itself, rootMargin expands
		// the container's clip rect directly.
		const VIEWPORT_HEIGHT = 485;
		const CONTAINER_HEIGHT = 200;
		const geoObservers: GeoObserver[] = [];

		class GeoObserver {
			callback: IntersectionObserverCallback;
			root: Element | null;
			marginPx: number;
			observed = new Set<Element>();
			constructor(
				callback: IntersectionObserverCallback,
				options?: IntersectionObserverInit,
			) {
				this.callback = callback;
				this.root = (options?.root as Element | null) ?? null;
				this.marginPx = parseVerticalMarginPx(options?.rootMargin);
				geoObservers.push(this);
			}
			private intersects(target: Element): boolean {
				const targetRect = target.getBoundingClientRect();
				if (this.root) {
					const rootRect = this.root.getBoundingClientRect();
					return (
						targetRect.bottom >= rootRect.top - this.marginPx &&
						targetRect.top <= rootRect.bottom + this.marginPx
					);
				}
				// Viewport root: intermediate scroll ancestor clips target before margin.
				const scrollAncestor = findScrollRoot(target);
				if (scrollAncestor) {
					const clip = scrollAncestor.getBoundingClientRect();
					const clippedTop = Math.max(targetRect.top, clip.top);
					const clippedBottom = Math.min(targetRect.bottom, clip.bottom);
					if (clippedBottom <= clippedTop) return false;
					return (
						clippedBottom >= -this.marginPx &&
						clippedTop <= VIEWPORT_HEIGHT + this.marginPx
					);
				}
				return (
					targetRect.bottom >= -this.marginPx &&
					targetRect.top <= VIEWPORT_HEIGHT + this.marginPx
				);
			}
			observe(target: Element) {
				this.observed.add(target);
				this.emit(target);
			}
			unobserve(target: Element) {
				this.observed.delete(target);
			}
			disconnect() {
				this.observed.clear();
			}
			emit(target: Element) {
				this.callback(
					[
						{
							isIntersecting: this.intersects(target),
							target,
						} as unknown as IntersectionObserverEntry,
					],
					this as unknown as IntersectionObserver,
				);
			}
			refreshAll() {
				for (const target of this.observed) this.emit(target);
			}
		}

		vi.stubGlobal("IntersectionObserver", GeoObserver);

		const scrollEl = document.createElement("div");
		scrollEl.style.overflowY = "auto";
		mockRect(scrollEl, { top: 0, width: 600, height: CONTAINER_HEIGHT });
		Object.defineProperty(scrollEl, "clientHeight", {
			value: CONTAINER_HEIGHT,
		});
		Object.defineProperty(scrollEl, "scrollHeight", { value: 5000 });
		container.append(scrollEl);
		const scrollRoot = createRoot(scrollEl);

		let targetTop = CONTAINER_HEIGHT + 500; // 500px below scroll container viewport
		let autoInView = false;
		let viewportInView = false;
		let targetNode: HTMLDivElement | null = null;

		function FormulaHarness() {
			const autoRef = useRef<HTMLDivElement>(null);
			const vpRef = useRef<HTMLDivElement>(null);
			autoInView = useInView(autoRef, {
				keepAlive: false,
				rootMargin: "1200px 0px",
			});
			viewportInView = useInView(vpRef, {
				keepAlive: false,
				root: null,
				rootMargin: "1200px 0px",
			});
			const attach =
				(ref: React.RefObject<HTMLDivElement | null>, record = false) =>
				(node: HTMLDivElement | null) => {
					ref.current = node;
					if (record) targetNode = node;
					if (node) {
						node.getBoundingClientRect = () =>
							({
								top: targetTop,
								bottom: targetTop + 24,
								left: 0,
								right: 120,
								width: 120,
								height: 24,
								x: 0,
								y: targetTop,
								toJSON: () => ({}),
							}) as DOMRect;
					}
				};
			return createElement("div", null, [
				createElement("div", { key: "auto", ref: attach(autoRef, true) }),
				createElement("div", { key: "vp", ref: attach(vpRef) }),
			]);
		}

		try {
			await act(async () => {
				scrollRoot.render(createElement(FormulaHarness));
			});

			expect(targetNode).not.toBeNull();
			// With scroll container root, 500px below is inside the 1200px enter band.
			expect(autoInView).toBe(true);
			// Control: with viewport root (null), scroll container clips it to false.
			expect(viewportInView).toBe(false);

			// Move to 1800px below (outside 1200px enter, inside 2400px evict band): stays rendered.
			targetTop = CONTAINER_HEIGHT + 1800;
			await act(async () => {
				for (const observer of geoObservers) observer.refreshAll();
			});
			expect(autoInView).toBe(true);

			// Move to 3000px below (outside 2400px evict band): now evicted.
			targetTop = CONTAINER_HEIGHT + 3000;
			await act(async () => {
				for (const observer of geoObservers) observer.refreshAll();
			});
			expect(autoInView).toBe(false);

			// Scroll back to 500px below: immediately re-enters.
			targetTop = CONTAINER_HEIGHT + 500;
			await act(async () => {
				for (const observer of geoObservers) observer.refreshAll();
			});
			expect(autoInView).toBe(true);
		} finally {
			await act(async () => {
				scrollRoot.unmount();
			});
		}
	});
});
