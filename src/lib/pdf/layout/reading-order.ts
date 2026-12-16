/**
 * Reading order for PDF text runs inside one layout box.
 *
 * A bolder or larger word sticks up, so its top is higher than the words
 * beside it, while the bottoms still share a baseline. Group by that bottom,
 * left to right, then the next line down.
 */

export type ReadingBox = {
	x: number;
	y: number;
	width: number;
	height: number;
	/**
	 * Nominal em size (font size) when the caller knows it. Some PDFs embed a
	 * `/FontBBox` several em tall (broken subset metrics), so PDFium reports a
	 * 8pt glyph with a 29pt box while the real line pitch is 10pt. When this is
	 * set the baseline tolerance follows it instead of the padded box height.
	 */
	size?: number;
};

export type ReadingLine<T> = {
	items: T[];
	top: number;
	bottom: number;
};

function boxBottom(box: ReadingBox): number {
	return box.y + box.height;
}

/** Box height unless the caller supplied the real em size. */
function toleranceHeight(box: ReadingBox): number {
	return box.size !== undefined && box.size > 0 ? box.size : box.height;
}

/** Descenders and bold boxes shift the bottom by a fraction of the line, not a full line gap. */
export function baselineTolerance(heightA: number, heightB: number): number {
	const positive = [heightA, heightB].filter((height) => height > 0);
	const height = positive.length
		? Math.min(...positive)
		: Math.max(heightA, heightB, 1);
	return Math.max(1.5, height * 0.45);
}

function medianSorted(values: readonly number[]): number {
	const mid = Math.floor(values.length / 2);
	if (values.length % 2 === 1) return values[mid] ?? 0;
	return ((values[mid - 1] ?? 0) + (values[mid] ?? 0)) / 2;
}

/** Insert into an ascending array. Median reads stay O(1) as a line grows. */
function insertSorted(values: number[], value: number): void {
	let low = 0;
	let high = values.length;
	while (low < high) {
		const mid = (low + high) >> 1;
		if ((values[mid] ?? 0) <= value) low = mid + 1;
		else high = mid;
	}
	values.splice(low, 0, value);
}

/** Box whose PDFium /FontBBox height is >2.2× its nominal em size. */
function isOversizedBox(box: ReadingBox): boolean {
	return box.size !== undefined && box.size > 0 && box.height > box.size * 2.2;
}

function overlapsHorizontally(a: ReadingBox, b: ReadingBox): boolean {
	const overlap = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
	const minWidth = Math.min(a.width, b.width);
	return minWidth > 0 && overlap > minWidth * 0.5;
}

export function groupReadingLines<T>(
	items: readonly T[],
	boxOf: (item: T) => ReadingBox,
): ReadingLine<T>[] {
	type Bucket = {
		items: T[];
		normalBoxes: ReadingBox[];
		bottoms: number[];
		tolerances: number[];
	};
	const normal: T[] = [];
	const oversized: T[] = [];
	for (const item of items) {
		if (isOversizedBox(boxOf(item))) oversized.push(item);
		else normal.push(item);
	}
	const hasNormal = normal.length > 0;
	const primary = hasNormal ? normal : items;
	const deferred = hasNormal ? oversized : [];

	const buckets: Bucket[] = [];
	const placeByBaseline = (item: T, pool: Bucket[], recordNormal: boolean) => {
		const box = boxOf(item);
		const bottom = boxBottom(box);
		let best: Bucket | null = null;
		let bestDistance = Number.POSITIVE_INFINITY;
		for (const bucket of pool) {
			const distance = Math.abs(bottom - medianSorted(bucket.bottoms));
			const limit = baselineTolerance(
				toleranceHeight(box),
				medianSorted(bucket.tolerances),
			);
			if (distance <= limit && distance < bestDistance) {
				best = bucket;
				bestDistance = distance;
			}
		}
		if (best) {
			best.items.push(item);
			if (recordNormal) best.normalBoxes.push(box);
			insertSorted(best.bottoms, bottom);
			insertSorted(best.tolerances, toleranceHeight(box));
		} else {
			buckets.push({
				items: [item],
				normalBoxes: recordNormal ? [box] : [],
				bottoms: [bottom],
				tolerances: [toleranceHeight(box)],
			});
		}
	};

	const ordered = primary.slice().sort((a, b) => {
		const left = boxOf(a);
		const right = boxOf(b);
		return boxBottom(left) - boxBottom(right) || left.x - right.x;
	});
	for (const item of ordered) {
		placeByBaseline(item, buckets, hasNormal);
	}

	// An isolated glyph with an inflated /FontBBox (e.g. a 40pt caption bar
	// glyph at 10pt em size) can have a bottom colliding with a lower line.
	// Attach it to the normal line matching its top or bottom without colliding
	// horizontally with existing text, and keep its inflated box out of line bounds.
	const normalBuckets = buckets.slice();
	for (const item of deferred) {
		const box = boxOf(item);
		const bottom = boxBottom(box);
		const tolHeight = toleranceHeight(box);
		let best: Bucket | null = null;
		let bestCollides = true;
		let bestDistance = Number.POSITIVE_INFINITY;
		for (const bucket of normalBuckets) {
			const bucketTop = Math.min(...bucket.normalBoxes.map((b) => b.y));
			const bucketBaseline = medianSorted(bucket.bottoms);
			const limit = baselineTolerance(
				tolHeight,
				medianSorted(bucket.tolerances),
			);
			const topDist = Math.abs(box.y - bucketTop);
			const bottomDist = Math.abs(bottom - bucketBaseline);
			if (topDist > limit && bottomDist > limit) continue;
			const collides = bucket.normalBoxes.some((b) =>
				overlapsHorizontally(box, b),
			);
			const distance = Math.min(topDist, bottomDist);
			if (
				!best ||
				(bestCollides && !collides) ||
				(bestCollides === collides && distance < bestDistance)
			) {
				best = bucket;
				bestCollides = collides;
				bestDistance = distance;
			}
		}
		if (best) {
			best.items.push(item);
		} else {
			const outlierBuckets = buckets.filter((b) => b.normalBoxes.length === 0);
			placeByBaseline(item, outlierBuckets, false);
		}
	}

	const lines = buckets.map((bucket) => {
		const lineItems = bucket.items
			.slice()
			.sort((a, b) => boxOf(a).x - boxOf(b).x || boxOf(a).y - boxOf(b).y);
		const bounds = bucket.normalBoxes.length
			? bucket.normalBoxes
			: lineItems.map(boxOf);
		return {
			items: lineItems,
			top: Math.min(...bounds.map((box) => box.y)),
			bottom: Math.max(...bounds.map(boxBottom)),
			baseline: medianSorted(bucket.bottoms),
		};
	});
	lines.sort(
		(a, b) => a.baseline - b.baseline || a.top - b.top || a.bottom - b.bottom,
	);
	return lines.map(({ items: lineItems, top, bottom }) => ({
		items: lineItems,
		top,
		bottom,
	}));
}

export function orderByReadingLine<T>(
	items: readonly T[],
	boxOf: (item: T) => ReadingBox,
): T[] {
	return groupReadingLines(items, boxOf).flatMap((line) => line.items);
}
