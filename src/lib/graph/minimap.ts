import type { GraphNode, Point2D } from "./types";

export interface WorldBounds {
	minX: number;
	maxX: number;
	minY: number;
	maxY: number;
}

export interface MinimapRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface MinimapCamera {
	x: number;
	y: number;
	zoom: number;
}

export interface MinimapViewport {
	width: number;
	height: number;
}

export interface MinimapProjectionOptions {
	width: number;
	height: number;
	/** Inner minimap margin in CSS pixels. Defaults to 8. */
	padding?: number;
	/** World-space margin added around node centers. Defaults to 42. */
	nodeMargin?: number;
	/** Minimum world-space span so 1-node graphs stay cleanly framed. Defaults to 160. */
	minWorldSpan?: number;
}

export interface MinimapProjection {
	bounds: WorldBounds;
	/** Minimap CSS pixels per world unit (uniform across X and Y). */
	scale: number;
	offsetX: number;
	offsetY: number;
	width: number;
	height: number;
	padding: number;
}

export interface MinimapViewportRectOptions {
	/** Minimum inset from minimap edges in CSS pixels. Defaults to 2. */
	inset?: number;
	/** Minimum visible width/height in CSS pixels. Defaults to 10. */
	minSize?: number;
}

/**
 * Compute an aspect-preserving world <-> minimap projection that fits all
 * currently visible positioned nodes inside the minimap with clean padding.
 * Returns `null` when no visible nodes have finite positions.
 */
export function computeMinimapProjection(
	nodes: readonly GraphNode[],
	positions: ReadonlyMap<string, Point2D>,
	options: MinimapProjectionOptions,
): MinimapProjection | null {
	if (nodes.length === 0 || options.width <= 0 || options.height <= 0) {
		return null;
	}

	const padding = Math.max(0, options.padding ?? 8);
	const nodeMargin = Math.max(0, options.nodeMargin ?? 42);
	const minWorldSpan = Math.max(1, options.minWorldSpan ?? 160);

	let rawMinX = Number.POSITIVE_INFINITY;
	let rawMaxX = Number.NEGATIVE_INFINITY;
	let rawMinY = Number.POSITIVE_INFINITY;
	let rawMaxY = Number.NEGATIVE_INFINITY;

	for (const node of nodes) {
		const pos = positions.get(node.id);
		if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) continue;
		if (pos.x < rawMinX) rawMinX = pos.x;
		if (pos.x > rawMaxX) rawMaxX = pos.x;
		if (pos.y < rawMinY) rawMinY = pos.y;
		if (pos.y > rawMaxY) rawMaxY = pos.y;
	}

	if (!Number.isFinite(rawMinX)) {
		return null;
	}

	let minX = rawMinX - nodeMargin;
	let maxX = rawMaxX + nodeMargin;
	let minY = rawMinY - nodeMargin;
	let maxY = rawMaxY + nodeMargin;

	if (maxX - minX < minWorldSpan) {
		const cx = (minX + maxX) / 2;
		minX = cx - minWorldSpan / 2;
		maxX = cx + minWorldSpan / 2;
	}
	if (maxY - minY < minWorldSpan) {
		const cy = (minY + maxY) / 2;
		minY = cy - minWorldSpan / 2;
		maxY = cy + minWorldSpan / 2;
	}

	const innerW = Math.max(1, options.width - padding * 2);
	const innerH = Math.max(1, options.height - padding * 2);
	const worldW = Math.max(1, maxX - minX);
	const worldH = Math.max(1, maxY - minY);
	const scale = Math.min(innerW / worldW, innerH / worldH);

	const worldCenterX = (minX + maxX) / 2;
	const worldCenterY = (minY + maxY) / 2;

	return {
		bounds: { minX, maxX, minY, maxY },
		scale,
		offsetX: options.width / 2 - worldCenterX * scale,
		offsetY: options.height / 2 - worldCenterY * scale,
		width: options.width,
		height: options.height,
		padding,
	};
}

/** Project a world coordinate into minimap CSS pixel space. */
export function worldToMinimap(
	projection: MinimapProjection,
	wx: number,
	wy: number,
): Point2D {
	return {
		x: wx * projection.scale + projection.offsetX,
		y: wy * projection.scale + projection.offsetY,
	};
}

/** Inverse-project a minimap CSS pixel coordinate back into world space. */
export function minimapToWorld(
	projection: MinimapProjection,
	mx: number,
	my: number,
): Point2D {
	return {
		x: (mx - projection.offsetX) / projection.scale,
		y: (my - projection.offsetY) / projection.scale,
	};
}

function clampAxisInterval(
	rawStart: number,
	rawEnd: number,
	minBound: number,
	maxBound: number,
	minSize: number,
): { start: number; size: number } {
	const available = Math.max(0, maxBound - minBound);
	const effectiveMin = Math.min(minSize, available);

	if (rawEnd <= minBound) {
		return { start: minBound, size: effectiveMin };
	}
	if (rawStart >= maxBound) {
		return { start: maxBound - effectiveMin, size: effectiveMin };
	}

	const start = Math.max(minBound, Math.min(maxBound, rawStart));
	const end = Math.max(minBound, Math.min(maxBound, rawEnd));
	const span = end - start;

	if (span >= effectiveMin) {
		return { start, size: span };
	}

	const center = (rawStart + rawEnd) / 2;
	const clampedStart = Math.max(
		minBound,
		Math.min(maxBound - effectiveMin, center - effectiveMin / 2),
	);
	return { start: clampedStart, size: effectiveMin };
}

/**
 * Compute the main canvas's currently visible world viewport projected into
 * minimap CSS pixels, clamped cleanly inside the minimap frame with a minimum
 * readable handle size.
 */
export function computeMinimapViewportRect(
	projection: MinimapProjection,
	camera: MinimapCamera,
	viewport: MinimapViewport,
	options?: MinimapViewportRectOptions,
): MinimapRect {
	const safeZoom = Math.max(0.05, camera.zoom);
	const halfWorldW = viewport.width / (2 * safeZoom);
	const halfWorldH = viewport.height / (2 * safeZoom);

	const topLeft = worldToMinimap(
		projection,
		camera.x - halfWorldW,
		camera.y - halfWorldH,
	);
	const bottomRight = worldToMinimap(
		projection,
		camera.x + halfWorldW,
		camera.y + halfWorldH,
	);

	const inset = Math.max(0, options?.inset ?? 2);
	const minSize = Math.max(2, options?.minSize ?? 10);

	const horiz = clampAxisInterval(
		topLeft.x,
		bottomRight.x,
		inset,
		Math.max(inset, projection.width - inset),
		minSize,
	);
	const vert = clampAxisInterval(
		topLeft.y,
		bottomRight.y,
		inset,
		Math.max(inset, projection.height - inset),
		minSize,
	);

	return {
		x: horiz.start,
		y: vert.start,
		width: horiz.size,
		height: vert.size,
	};
}
