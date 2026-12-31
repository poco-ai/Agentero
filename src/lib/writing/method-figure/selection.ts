import type { Region } from "./ledger";

export type Point = Region["points"][number];
export const regionLimit = 8;
export const unit = (n: number) => Math.max(0, Math.min(1, n));
export function bounds(points: Point[]) {
	const xs = points.map((p) => p.x);
	const ys = points.map((p) => p.y);
	const x = Math.min(...xs);
	const y = Math.min(...ys);
	return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

export function center(region: Region): Point {
	const { x, y, width, height } = bounds(region.points);
	return { x: x + width / 2, y: y + height / 2 };
}

/** Show the real pixels in a square attachment without encoding a new image
 * on every drag. The clipped preview uses the original image aspect ratio. */
export function regionThumbnail(region: Region, ratio: number) {
	const { x, y, width, height } = bounds(region.points);
	const scale = Math.min(48, 0.86 / Math.max(width, height / ratio));
	return {
		width: `${scale * 100}%`,
		left: `${50 - (x + width / 2) * scale * 100}%`,
		top: `${50 - ((y + height / 2) * scale * 100) / ratio}%`,
	};
}

/** Normalize against the displayed image rectangle, including after zoom or resize. */
export function relativePoint(
	point: { clientX: number; clientY: number },
	rect: DOMRect,
): Point {
	return {
		x: unit((point.clientX - rect.left) / rect.width),
		y: unit((point.clientY - rect.top) / rect.height),
	};
}

export function finishRegion(
	region: Region,
	rect: DOMRect,
): Region | undefined {
	const { width, height } = bounds(region.points);
	if (width * rect.width < 5 && height * rect.height < 5) {
		// A single click pins a small, visible area. Keep the same pixel radius on both axes.
		const { x, y } = region.points[0];
		const dx = 35 / rect.width,
			dy = 35 / rect.height;
		return {
			id: region.id,
			kind: "box",
			note: "",
			points: [
				{ x: unit(x - dx), y: unit(y - dy) },
				{ x: unit(x + dx), y: unit(y + dy) },
			],
		};
	}
	if (width * rect.width < 4 || height * rect.height < 4) return;
	if (region.kind === "lasso") {
		const area = region.points.reduce((sum, p, i, a) => {
			const next = a[(i + 1) % a.length];
			return sum + p.x * next.y - next.x * p.y;
		}, 0);
		if (Math.abs(area) * rect.width * rect.height < 32) return;
	}
	return region;
}

export function outline(region: Region) {
	if (region.kind === "lasso") return region.points;
	const { x, y, width, height } = bounds(region.points);
	return [
		{ x, y },
		{ x: x + width, y },
		{ x: x + width, y: y + height },
		{ x, y: y + height },
	];
}

/** Move a mark as a unit. A corner drag keeps the opposite corner fixed. */
export function adjustRegion(
	region: Region,
	start: Point,
	end: Point,
	corner?: number,
): Region {
	if (region.kind === "box" && corner != null) {
		const fixed = outline(region)[(corner + 2) % 4];
		return { ...region, points: [fixed, end] };
	}
	const box = bounds(region.points);
	const dx = Math.min(1 - box.x - box.width, Math.max(-box.x, end.x - start.x));
	const dy = Math.min(
		1 - box.y - box.height,
		Math.max(-box.y, end.y - start.y),
	);
	return {
		...region,
		points: region.points.map((p) => ({
			x: unit(p.x + dx),
			y: unit(p.y + dy),
		})),
	};
}

export function describeRegion(
	region: Region,
	frame = { x: 0, y: 0, width: 1, height: 1 },
) {
	const b = bounds(region.points);
	const percent = (v: number) => Math.round(100 * unit(v));
	const left = percent((b.x - frame.x) / frame.width);
	const top = percent((b.y - frame.y) / frame.height);
	const right = percent((b.x + b.width - frame.x) / frame.width);
	const bottom = percent((b.y + b.height - frame.y) / frame.height);
	return `x ${left}–${right}%, y ${top}–${bottom}%`;
}

/** Keep neighboring arrows visible to the model, but only copy the selected
 * pixels back. Choose one shared crop so several comments cost a single turn. */
export function cropFrame(regions: Region[], width: number, height: number) {
	if (!regions.length) return { x: 0, y: 0, width, height };
	const box = bounds(regions.flatMap((r) => r.points));
	const w = Math.max(256, width * box.width * 2.15);
	const h = Math.max(256, height * box.height * 2.15);
	const ratio = Math.max(9 / 16, Math.min(16 / 9, w / h));
	const cw = Math.min(width, Math.ceil(Math.max(w, h * ratio)));
	const ch = Math.min(height, Math.ceil(Math.max(h, w / ratio)));
	const x = Math.round(
		Math.max(0, Math.min(width - cw, (box.x + box.width / 2) * width - cw / 2)),
	);
	const y = Math.round(
		Math.max(
			0,
			Math.min(height - ch, (box.y + box.height / 2) * height - ch / 2),
		),
	);
	return { x, y, width: cw, height: ch };
}

export function regionRequest(regions: Region[], request: string) {
	return [
		request.trim(),
		...regions.map(
			(r) =>
				`[${describeRegion(r)}] ${(r.note.trim() || request.trim()).replace(/\s+/g, " ")}`,
		),
	]
		.filter(Boolean)
		.join("\n");
}
