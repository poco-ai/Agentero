/**
 * Viewport-aware navigation helpers for jumping to off-viewport diff changes
 * in `SidebarDiffView` (works identically for Preview blocks and Source hunks).
 */

export interface VerticalBounds {
	top: number;
	bottom: number;
}

export interface DiffJumpTargets {
	prevIndex: number | null;
	nextIndex: number | null;
}

/** Pixel tolerance so sub-pixel rounding never falsely marks a visible change as off-viewport. */
export const DEFAULT_VIEWPORT_EPSILON_PX = 4;

/** Top padding used when scrolling a tall target cleanly to the top of the viewport. */
const TALL_TARGET_TOP_MARGIN_PX = 20;

/**
 * Tolerance below `container.top` within which an already-top-aligned tall target
 * is treated as currently viewed for Down navigation (prevents getting stuck on a
 * single hunk taller than the viewport).
 */
const TOP_PIN_TOLERANCE_PX = 32;

/**
 * Given the scroll container's vertical bounds and ordered change target bounds,
 * returns the nearest off-viewport previous and next change indices:
 *
 * - `prevIndex`: the last target whose top sits above the visible viewport
 *   (`rect.top < container.top - epsilon`), skipping any tall target that spans
 *   the entire viewport (`rect.top < container.top - epsilon && rect.bottom > container.bottom + epsilon`)
 *   so clicking Up never gets stuck on an already-visible tall change.
 * - `nextIndex`: the first target whose bottom sits below the visible viewport
 *   (`rect.bottom > container.bottom + epsilon`), skipping targets that span the
 *   entire viewport or are already pinned at the top of the viewport while extending
 *   below it, so clicking Down always advances to a later change.
 */
export function computeOffViewportChangeTargets(
	container: VerticalBounds,
	targets: readonly VerticalBounds[],
	epsilonPx = DEFAULT_VIEWPORT_EPSILON_PX,
): DiffJumpTargets {
	if (targets.length === 0) {
		return { prevIndex: null, nextIndex: null };
	}

	let prevIndex: number | null = null;
	let nextIndex: number | null = null;

	for (let i = 0; i < targets.length; i++) {
		const target = targets[i];
		const aboveTop = target.top < container.top - epsilonPx;
		const belowBottom = target.bottom > container.bottom + epsilonPx;
		const spansViewport = aboveTop && belowBottom;

		if (aboveTop && !spansViewport) {
			prevIndex = i;
		}

		if (nextIndex === null && belowBottom && !spansViewport) {
			// If a taller-than-viewport target is already aligned near the top of the
			// viewport, jumping Down to it would not move forward; advance past it.
			const alreadyPinnedAtTop =
				target.top <= container.top + TOP_PIN_TOLERANCE_PX;
			if (!alreadyPinnedAtTop) {
				nextIndex = i;
			}
		}
	}

	return { prevIndex, nextIndex };
}

/**
 * Compute the target `scrollTop` that brings a change element cleanly into the
 * scroll container's viewport.
 *
 * - Normal-height changes sit comfortably in the upper-third of the viewport
 *   with both top and bottom fully visible.
 * - Changes taller than the viewport align near the top edge so the start of
 *   the change is immediately readable.
 */
export function computeScrollTopForTarget(
	currentScrollTop: number,
	container: VerticalBounds,
	target: VerticalBounds,
): number {
	const containerHeight = Math.max(0, container.bottom - container.top);
	const targetHeight = Math.max(0, target.bottom - target.top);
	const targetOffsetTop = currentScrollTop + (target.top - container.top);

	if (containerHeight === 0) {
		return Math.max(0, targetOffsetTop);
	}

	if (targetHeight >= containerHeight - TALL_TARGET_TOP_MARGIN_PX * 2) {
		return Math.max(0, targetOffsetTop - TALL_TARGET_TOP_MARGIN_PX);
	}

	const slack = containerHeight - targetHeight;
	const preferredMargin = Math.min(
		72,
		Math.max(TALL_TARGET_TOP_MARGIN_PX, Math.round(slack / 3)),
	);
	const safeMargin = Math.min(preferredMargin, Math.floor(slack / 2));
	return Math.max(0, targetOffsetTop - safeMargin);
}

/**
 * Compute the 0-based active change index (or `null` if `targets` is empty)
 * from the scroll container's vertical bounds and ordered change target bounds.
 *
 * - Prefers targets intersecting the visible viewport (within `epsilonPx`),
 *   selecting the one nearest to the upper-third reading anchor
 *   (`container.top + min(80, containerHeight * 0.28)`).
 * - If no target is currently visible (scrolled between distant hunks), picks
 *   the last target above the viewport, or `0` if all targets are below.
 */
export function computeActiveChangeIndex(
	container: VerticalBounds,
	targets: readonly VerticalBounds[],
	epsilonPx = DEFAULT_VIEWPORT_EPSILON_PX,
): number | null {
	if (targets.length === 0) return null;
	if (targets.length === 1) return 0;

	const containerHeight = Math.max(0, container.bottom - container.top);
	const anchor =
		container.top + Math.min(80, Math.round(containerHeight * 0.28));

	let bestVisibleIndex: number | null = null;
	let bestVisibleDistance = Number.POSITIVE_INFINITY;
	let lastAboveIndex: number | null = null;

	for (let i = 0; i < targets.length; i++) {
		const target = targets[i];
		const isVisible =
			target.bottom >= container.top - epsilonPx &&
			target.top <= container.bottom + epsilonPx;

		if (isVisible) {
			const distance =
				anchor < target.top
					? target.top - anchor
					: anchor > target.bottom
						? anchor - target.bottom
						: 0;
			if (distance < bestVisibleDistance) {
				bestVisibleDistance = distance;
				bestVisibleIndex = i;
			}
		} else if (target.bottom < container.top - epsilonPx) {
			lastAboveIndex = i;
		}
	}

	if (bestVisibleIndex !== null) return bestVisibleIndex;
	if (lastAboveIndex !== null) return lastAboveIndex;
	return 0;
}
