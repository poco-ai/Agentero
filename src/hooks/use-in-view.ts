import { type RefObject, useEffect, useRef, useState } from "react";

/** One callback per observed element; several hooks can share an element. */
type InViewListener = (inView: boolean) => void;

type ObserverPool = {
	root: Element | null;
	rootMargin: string;
	observer: IntersectionObserver;
	listeners: Map<Element, Set<InViewListener>>;
};

type EvictionScheduler = {
	root: Element | null;
	delayMs: number;
	pending: Set<() => void>;
	timer: ReturnType<typeof setTimeout> | null;
	idleHandle: number | null;
	scrollTarget: EventTarget | null;
	onScroll: () => void;
};

const SCROLL_OVERFLOW_RE = /^(auto|scroll|overlay)$/;
const EVICT_IDLE_TIMEOUT_MS = 100;

/**
 * Shared observers, keyed by (root, rootMargin).
 *
 * A per-hook observer does not scale here: a math-heavy note holds thousands of
 * equations, and with an enter *and* an evict band that was ~11k observers and
 * ~11k observed targets, re-evaluated by the browser on every scroll and layout
 * pass. That alone kept the main thread busy and fed the shake. Pooling per
 * scroll root keeps two observers per scroll container without cross-talking
 * across split panes or clipping `rootMargin` against an inner scroll container.
 */
const viewportPools = new Map<string, ObserverPool>();
const rootPools = new WeakMap<Element, Map<string, ObserverPool>>();
const activePools = new Set<ObserverPool>();

const viewportEvictSchedulers = new Map<number, EvictionScheduler>();
const rootEvictSchedulers = new WeakMap<
	Element,
	Map<number, EvictionScheduler>
>();
const activeEvictSchedulers = new Set<EvictionScheduler>();

function resolveOverflowY(style: CSSStyleDeclaration): string {
	if (style.overflowY) return style.overflowY;
	if (!style.overflow) return "";
	const parts = style.overflow.trim().split(/\s+/);
	return parts.length > 1 ? parts[1] : parts[0];
}

/**
 * Find the nearest ancestor scroll container for `element`, falling back to
 * `null` (the viewport).
 *
 * Prefer an ancestor that actually overflows vertically (or has explicit
 * `overflow-y: scroll`) over an intermediate non-overflowing `overflow-y: auto`
 * box (for example, an unconstrained wrapper whose `overflow-x: hidden` causes
 * CSS to compute `overflow-y` as `auto`). When no ancestor currently overflows
 * (e.g. a short document or a headless test DOM), fall back to the nearest
 * `auto`/`overlay` ancestor.
 */
export function findScrollRoot(element: Element): Element | null {
	const view = element.ownerDocument?.defaultView;
	if (!view) return null;
	const { body, documentElement } = element.ownerDocument;
	let current = element.parentElement;
	let fallback: Element | null = null;
	while (current && current !== body && current !== documentElement) {
		const overflowY = resolveOverflowY(view.getComputedStyle(current));
		if (SCROLL_OVERFLOW_RE.test(overflowY)) {
			if (
				overflowY === "scroll" ||
				current.scrollHeight > current.clientHeight + 1
			) {
				return current;
			}
			if (!fallback) fallback = current;
		}
		current = current.parentElement;
	}
	return fallback;
}

function getPoolMap(
	root: Element | null,
	create: boolean,
): Map<string, ObserverPool> | undefined {
	if (!root) return viewportPools;
	let map = rootPools.get(root);
	if (!map && create) {
		map = new Map<string, ObserverPool>();
		rootPools.set(root, map);
	}
	return map;
}

function poolFor(
	root: Element | null,
	rootMargin: string,
): ObserverPool | null {
	if (typeof IntersectionObserver === "undefined") return null;
	const map = getPoolMap(root, true);
	if (!map) return null;
	const existing = map.get(rootMargin);
	if (existing) return existing;
	const listeners = new Map<Element, Set<InViewListener>>();
	const observer = new IntersectionObserver(
		(entries) => {
			for (const entry of entries) {
				const set = listeners.get(entry.target);
				if (!set) continue;
				for (const listener of [...set]) listener(entry.isIntersecting);
			}
		},
		{ root, rootMargin },
	);
	const pool: ObserverPool = { root, rootMargin, observer, listeners };
	map.set(rootMargin, pool);
	activePools.add(pool);
	return pool;
}

function subscribe(
	root: Element | null,
	rootMargin: string,
	element: Element,
	listener: InViewListener,
): () => void {
	const pool = poolFor(root, rootMargin);
	if (!pool) return () => {};
	let set = pool.listeners.get(element);
	const isNew = !set;
	if (!set) {
		set = new Set();
		pool.listeners.set(element, set);
	}
	set.add(listener);
	if (isNew) {
		pool.observer.observe(element);
	}
	return () => {
		const current = pool.listeners.get(element);
		if (!current) return;
		current.delete(listener);
		if (current.size === 0) {
			pool.listeners.delete(element);
			pool.observer.unobserve(element);
			if (pool.listeners.size === 0) {
				pool.observer.disconnect();
				activePools.delete(pool);
				const map = getPoolMap(root, false);
				if (map?.get(rootMargin) === pool) {
					map.delete(rootMargin);
					if (root && map.size === 0) {
						rootPools.delete(root);
					}
				}
			}
		}
	};
}

function getEvictSchedulerMap(
	root: Element | null,
	create: boolean,
): Map<number, EvictionScheduler> | undefined {
	if (!root) return viewportEvictSchedulers;
	let map = rootEvictSchedulers.get(root);
	if (!map && create) {
		map = new Map<number, EvictionScheduler>();
		rootEvictSchedulers.set(root, map);
	}
	return map;
}

function clearEvictionHandles(scheduler: EvictionScheduler): void {
	if (scheduler.timer !== null) {
		clearTimeout(scheduler.timer);
		scheduler.timer = null;
	}
	if (
		scheduler.idleHandle !== null &&
		typeof cancelIdleCallback === "function"
	) {
		cancelIdleCallback(scheduler.idleHandle);
		scheduler.idleHandle = null;
	}
}

function teardownEvictScheduler(scheduler: EvictionScheduler): void {
	clearEvictionHandles(scheduler);
	if (scheduler.scrollTarget) {
		scheduler.scrollTarget.removeEventListener("scroll", scheduler.onScroll);
		scheduler.scrollTarget = null;
	}
	scheduler.pending.clear();
	activeEvictSchedulers.delete(scheduler);
	const map = getEvictSchedulerMap(scheduler.root, false);
	if (map?.get(scheduler.delayMs) === scheduler) {
		map.delete(scheduler.delayMs);
		if (scheduler.root && map.size === 0) {
			rootEvictSchedulers.delete(scheduler.root);
		}
	}
}

function flushEvictScheduler(scheduler: EvictionScheduler): void {
	const tasks = [...scheduler.pending];
	teardownEvictScheduler(scheduler);
	for (const task of tasks) task();
}

function armEvictTimer(scheduler: EvictionScheduler): void {
	clearEvictionHandles(scheduler);
	scheduler.timer = setTimeout(() => {
		scheduler.timer = null;
		if (typeof requestIdleCallback === "function") {
			scheduler.idleHandle = requestIdleCallback(
				() => {
					scheduler.idleHandle = null;
					flushEvictScheduler(scheduler);
				},
				{ timeout: EVICT_IDLE_TIMEOUT_MS },
			);
			return;
		}
		flushEvictScheduler(scheduler);
	}, scheduler.delayMs);
}

function scheduleEviction(
	root: Element | null,
	delayMs: number,
	task: () => void,
): () => void {
	const map = getEvictSchedulerMap(root, true);
	if (!map) {
		task();
		return () => {};
	}
	let scheduler = map.get(delayMs);
	if (!scheduler) {
		const created: EvictionScheduler = {
			root,
			delayMs,
			pending: new Set(),
			timer: null,
			idleHandle: null,
			scrollTarget: null,
			onScroll: () => {
				if (created.pending.size === 0) return;
				armEvictTimer(created);
			},
		};
		scheduler = created;
		map.set(delayMs, scheduler);
		activeEvictSchedulers.add(scheduler);
	}
	scheduler.pending.add(task);
	if (!scheduler.scrollTarget) {
		const target: EventTarget | null =
			root ?? (typeof window !== "undefined" ? window : null);
		if (target) {
			target.addEventListener("scroll", scheduler.onScroll, { passive: true });
			scheduler.scrollTarget = target;
		}
	}
	if (scheduler.timer === null && scheduler.idleHandle === null) {
		armEvictTimer(scheduler);
	}
	const activeScheduler = scheduler;
	return () => {
		activeScheduler.pending.delete(task);
		if (activeScheduler.pending.size === 0) {
			teardownEvictScheduler(activeScheduler);
		}
	};
}

/** Test helper: drop every shared observer and pending eviction timer. */
export function resetInViewPools(): void {
	for (const pool of [...activePools]) {
		pool.observer.disconnect();
		if (pool.root) rootPools.delete(pool.root);
	}
	activePools.clear();
	viewportPools.clear();

	for (const scheduler of [...activeEvictSchedulers]) {
		teardownEvictScheduler(scheduler);
	}
	activeEvictSchedulers.clear();
	viewportEvictSchedulers.clear();
}

/** Double every px length in a `rootMargin`, for the eviction band. */
function widenMargin(margin: string, factor = 2): string {
	return margin.replace(
		/(-?\d+(?:\.\d+)?)px/g,
		(_match, value: string) => `${Number(value) * factor}px`,
	);
}

/**
 * True once `ref`'s element is within `rootMargin` of its scroll root (or
 * immediately when `enabled` is false / IntersectionObserver is unavailable).
 *
 * By default `root` is auto-resolved to the nearest scrollable ancestor so
 * `rootMargin` is not clipped to 0px by an inner scroll container; pass
 * `root: null` to explicitly observe against the viewport or pass an explicit
 * scroll root element.
 *
 * Used to defer expensive leaf work (image bytes, Mermaid, KaTeX) until the
 * block is about to be seen, so a long document does not pay for every heavy
 * node on first paint.
 *
 * `keepAlive` (default true) latches on the first hit: the work is done once.
 * Pass `false` for content whose *presence* itself is the cost — a rendered
 * KaTeX formula is hundreds of nodes, so a math-heavy note that has been
 * scrolled through would otherwise keep every formula in the DOM forever and
 * make each later style/layout pass (a pane resize, a theme switch) cost
 * hundreds of milliseconds.
 *
 * Eviction uses a second, wider band (`evictRootMargin`, default twice
 * `rootMargin`). A single threshold oscillates: rendering changes the element's
 * own box, which moves it back across the same threshold, which evicts it, which
 * moves it back — the document visibly shakes at the boundary. The dead band
 * between the two margins absorbs the size change.
 *
 * When `evictDelayMs > 0`, eviction is deferred until the scroll root has been
 * idle for `evictDelayMs` milliseconds (and an idle callback fires when
 * supported), and cancelled immediately if the element re-enters either band.
 */
export function useInView(
	ref: RefObject<Element | null>,
	options?: {
		enabled?: boolean;
		root?: Element | null;
		rootMargin?: string;
		evictRootMargin?: string;
		keepAlive?: boolean;
		evictDelayMs?: number;
	},
): boolean {
	const enabled = options?.enabled ?? true;
	const root = options?.root;
	const keepAlive = options?.keepAlive ?? true;
	const rootMargin = options?.rootMargin ?? "800px 0px";
	const evictRootMargin =
		options?.evictRootMargin ?? widenMargin(rootMargin, 2);
	const evictDelayMs = options?.evictDelayMs ?? 0;
	const [inView, setInView] = useState(!enabled);
	const inViewRef = useRef(inView);
	inViewRef.current = inView;
	const latchedRef = useRef(false);

	useEffect(() => {
		if (!enabled) {
			inViewRef.current = true;
			setInView(true);
			return;
		}
		const element = ref.current;
		// A zero-area target (e.g. an empty placeholder) cannot be observed
		// reliably; treat it as visible so its content is never stuck unrendered.
		const rect = element?.getBoundingClientRect();
		if (!element || typeof IntersectionObserver === "undefined") {
			inViewRef.current = true;
			setInView(true);
			return;
		}
		if (rect && rect.width === 0 && rect.height === 0) {
			inViewRef.current = true;
			setInView(true);
			return;
		}
		const resolvedRoot = root !== undefined ? root : findScrollRoot(element);
		if (keepAlive) {
			if (latchedRef.current) return;
			let disposed = false;
			let unsubscribe: (() => void) | undefined;
			unsubscribe = subscribe(resolvedRoot, rootMargin, element, (hit) => {
				if (!hit || disposed) return;
				disposed = true;
				latchedRef.current = true;
				inViewRef.current = true;
				setInView(true);
				unsubscribe?.();
			});
			if (disposed) {
				unsubscribe();
				return;
			}
			return () => {
				disposed = true;
				unsubscribe?.();
			};
		}

		let cancelEviction: (() => void) | null = null;
		const clearPendingEviction = () => {
			cancelEviction?.();
			cancelEviction = null;
		};
		const unsubscribeEnter = subscribe(
			resolvedRoot,
			rootMargin,
			element,
			(hit) => {
				if (!hit) return;
				clearPendingEviction();
				if (!inViewRef.current) {
					inViewRef.current = true;
					setInView(true);
				}
			},
		);
		const unsubscribeExit = subscribe(
			resolvedRoot,
			evictRootMargin,
			element,
			(hit) => {
				if (hit) {
					clearPendingEviction();
					return;
				}
				if (!inViewRef.current) return;
				if (evictDelayMs > 0) {
					clearPendingEviction();
					cancelEviction = scheduleEviction(resolvedRoot, evictDelayMs, () => {
						cancelEviction = null;
						inViewRef.current = false;
						setInView(false);
					});
					return;
				}
				inViewRef.current = false;
				setInView(false);
			},
		);
		return () => {
			clearPendingEviction();
			unsubscribeEnter();
			unsubscribeExit();
		};
	}, [
		enabled,
		keepAlive,
		ref,
		root,
		rootMargin,
		evictRootMargin,
		evictDelayMs,
	]);

	return inView;
}
