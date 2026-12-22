import type { PdfTextRun } from "@embedpdf/models";
import { figureCaptionKey } from "@/lib/pdf/layout/figure-caption-text";
import { groupReadingLines } from "@/lib/pdf/layout/reading-order";
import type { PdfLayoutRegion } from "@/lib/pdf/layout/types";

type CaptionTextRun = Pick<PdfTextRun, "text" | "rect"> &
	Partial<Pick<PdfTextRun, "charIndex" | "charCount" | "fontSize">>;

function numberedCaptionKey(text: string): string | null {
	const table = text.trim().match(/^tab(?:le)?\.?\s*(\d+)\s*[:.|]\s+\S/iu);
	return table ? `table-${table[1]}` : figureCaptionKey(text);
}

type Line = {
	runs: CaptionTextRun[];
	text: string;
	x: number;
	right: number;
	top: number;
	bottom: number;
	height: number;
};

type CaptionSegment = {
	lines: Line[];
	rect: PdfLayoutRegion["rect"];
	bbox: PdfLayoutRegion["bbox"];
	title: string;
};

function makeLine(runs: CaptionTextRun[]): Line {
	const top = Math.min(...runs.map((r) => r.rect.origin.y));
	const bottom = Math.max(
		...runs.map((r) => r.rect.origin.y + r.rect.size.height),
	);
	let text = "";
	for (const [i, run] of runs.entries()) {
		const previous = runs[i - 1];
		if (
			previous &&
			run.rect.origin.x - previous.rect.origin.x - previous.rect.size.width >
				1 &&
			!/\s$/.test(text) &&
			!/^\s/.test(run.text)
		)
			text += " ";
		text += run.text;
	}
	const mainRun = runs.reduce((a, b) =>
		a.rect.size.width >= b.rect.size.width ? a : b,
	);
	return {
		runs,
		text: text.replace(/\s+/g, " ").trim(),
		x: Math.min(...runs.map((r) => r.rect.origin.x)),
		right: Math.max(...runs.map((r) => r.rect.origin.x + r.rect.size.width)),
		top,
		bottom,
		height: mainRun.rect.size.height,
	};
}

/** Baselines alone mix columns; split each baseline at its physical gutter. */
function captionLines(runs: CaptionTextRun[]): Line[] {
	const visible = runs.filter(
		(r) => r.text?.trim() && r.rect.size.width > 0 && r.rect.size.height > 0,
	);
	const mainRuns = visible.filter((r) => r.text.trim().length > 4);
	return groupReadingLines(visible, (r) => {
		// Superscripts and tall single glyphs belong to the adjacent text baseline;
		// use the neighbor only for grouping, never for the resulting geometry.
		const anchor =
			r.text.trim().length <= 2
				? mainRuns.find(
						(other) =>
							Math.abs(other.rect.origin.y - r.rect.origin.y) <=
								other.rect.size.height * 0.6 &&
							Math.min(
								Math.abs(
									other.rect.origin.x + other.rect.size.width - r.rect.origin.x,
								),
								Math.abs(
									r.rect.origin.x + r.rect.size.width - other.rect.origin.x,
								),
							) <= 2,
					)
				: undefined;
		return {
			x: r.rect.origin.x,
			y: anchor?.rect.origin.y ?? r.rect.origin.y,
			width: r.rect.size.width,
			height: anchor?.rect.size.height ?? r.rect.size.height,
			size: anchor?.fontSize ?? r.fontSize,
		};
	})
		.flatMap((line) => {
			const groups: CaptionTextRun[][] = [];
			for (const run of line.items) {
				const current = groups.at(-1);
				const previous = current?.at(-1);
				if (
					!current ||
					!previous ||
					run.rect.origin.x -
						previous.rect.origin.x -
						previous.rect.size.width >
						Math.max(
							8,
							Math.min(run.rect.size.height, previous.rect.size.height) * 0.75,
						)
				)
					groups.push([run]);
				else current.push(run);
			}
			return groups.map(makeLine);
		})
		.sort((a, b) => a.top - b.top || a.x - b.x);
}

function sameSize(a: Line, b: Line): boolean {
	return Math.abs(a.height - b.height) <= Math.max(1.5, a.height * 0.25);
}

function paragraph(
	start: Line,
	lines: Line[],
	maxHeight: number,
	stopAt?: (line: Line) => boolean,
): Line[] {
	const selected = [start];
	if (/see\s+next\s+page\s+for\s+caption/i.test(start.text)) return selected;
	for (const line of lines) {
		const previous = selected.at(-1) ?? start;
		if (
			line.top <= previous.top ||
			Math.abs(line.x - start.x) > Math.max(3, start.height * 0.6)
		)
			continue;
		if (stopAt?.(line)) break;
		if (
			line.top - start.top > maxHeight ||
			line.top - previous.bottom > Math.max(2, start.height * 0.75) ||
			!sameSize(start, line) ||
			numberedCaptionKey(line.text) ||
			/^(?:table|algorithm)\s+\d/i.test(line.text)
		)
			break;
		selected.push(line);
		if (selected.length >= 64) break;
	}
	return selected;
}

function continuousCharacters(last: Line, next: Line): boolean {
	if (
		!last.runs.every(
			(r) => Number.isFinite(r.charIndex) && Number.isFinite(r.charCount),
		) ||
		!next.runs.every((r) => Number.isFinite(r.charIndex))
	)
		return false;
	const end = Math.max(
		...last.runs.map(
			(r) => (r.charIndex ?? Number.NaN) + (r.charCount ?? Number.NaN),
		),
	);
	const start = Math.min(...next.runs.map((r) => r.charIndex ?? Number.NaN));
	return start >= end && start - end <= 2;
}

function pointInBbox(
	x: number,
	y: number,
	bbox: PdfLayoutRegion["bbox"],
): boolean {
	return (
		x >= bbox.x && x <= bbox.x + bbox.w && y >= bbox.y && y <= bbox.y + bbox.h
	);
}

function rectArea(rect: { w: number; h: number }): number {
	return Math.max(0, rect.w) * Math.max(0, rect.h);
}

function bboxCoveredRatio(
	outer: PdfLayoutRegion["bbox"],
	inner: PdfLayoutRegion["bbox"],
): number {
	const overlapW = Math.max(
		0,
		Math.min(outer.x + outer.w, inner.x + inner.w) - Math.max(outer.x, inner.x),
	);
	const overlapH = Math.max(
		0,
		Math.min(outer.y + outer.h, inner.y + inner.h) - Math.max(outer.y, inner.y),
	);
	const area = rectArea(inner);
	return area > 0 ? (overlapW * overlapH) / area : 0;
}

function lineCenterInBbox(
	line: Line,
	bbox: PdfLayoutRegion["bbox"],
	pageSize: { width: number; height: number },
): boolean {
	return pointInBbox(
		(line.x + line.right) / 2 / pageSize.width,
		(line.top + line.bottom) / 2 / pageSize.height,
		bbox,
	);
}

function segmentFromLines(
	lines: Line[],
	pageSize: { width: number; height: number },
): CaptionSegment {
	const ordered = [...lines].sort((a, b) => a.top - b.top || a.x - b.x);
	const x = Math.min(...ordered.map((line) => line.x));
	const y = Math.min(...ordered.map((line) => line.top));
	const right = Math.max(...ordered.map((line) => line.right));
	const bottom = Math.max(...ordered.map((line) => line.bottom));
	const w = right - x;
	const h = bottom - y;
	return {
		lines: ordered,
		rect: { x, y, w, h },
		bbox: {
			x: x / pageSize.width,
			y: y / pageSize.height,
			w: w / pageSize.width,
			h: h / pageSize.height,
		},
		title: ordered.map((line) => line.text).join(" "),
	};
}

/** 把同一图注内的行按左边界聚成栏；只有栏间存在清晰 gutter 才分栏。 */
function splitLineColumns(lines: Line[]): Line[][] {
	const ordered = [...lines].sort((a, b) => a.top - b.top || a.x - b.x);
	if (ordered.length === 0) return [];
	const groups: { anchor: number; lines: Line[] }[] = [];
	for (const line of ordered) {
		const tolerance = Math.max(3, line.height * 0.6);
		const group = groups.find(
			(item) => Math.abs(item.anchor - line.x) <= tolerance,
		);
		if (group) group.lines.push(line);
		else groups.push({ anchor: line.x, lines: [line] });
	}
	groups.sort((a, b) => a.anchor - b.anchor);
	const columns: Line[][] = [];
	for (const group of groups) {
		const previous = columns.at(-1);
		if (!previous) {
			columns.push([...group.lines]);
			continue;
		}
		const previousRight = Math.max(...previous.map((line) => line.right));
		const currentLeft = Math.min(...group.lines.map((line) => line.x));
		const minHeight = Math.min(
			...previous.map((line) => line.height),
			...group.lines.map((line) => line.height),
		);
		if (currentLeft - previousRight < Math.max(5, minHeight * 0.5))
			previous.push(...group.lines);
		else columns.push([...group.lines]);
	}
	if (columns.length === 1) return [ordered];
	for (let i = 1; i < columns.length; i++) {
		const previous = columns[i - 1];
		const current = columns[i];
		const minHeight = Math.min(
			...previous.map((line) => line.height),
			...current.map((line) => line.height),
		);
		const verticalOverlap =
			Math.min(
				Math.max(...previous.map((line) => line.bottom)),
				Math.max(...current.map((line) => line.bottom)),
			) -
			Math.max(
				Math.min(...previous.map((line) => line.top)),
				Math.min(...current.map((line) => line.top)),
			);
		if (verticalOverlap < minHeight * 0.5) return [ordered];
	}
	return columns.map((column) =>
		column.sort((a, b) => a.top - b.top || a.x - b.x),
	);
}

/** 完全嵌套在宽图注框内的独立正文区域优先归正文，不再计入图注文本。 */
function nestedCaptionBlockers(
	caption: PdfLayoutRegion,
	pageRegions: readonly PdfLayoutRegion[],
): PdfLayoutRegion[] {
	const captionArea = rectArea(caption.bbox);
	if (captionArea <= 0) return [];
	return pageRegions.filter((region) => {
		if (region.id === caption.id) return false;
		if (region.kind !== "text" && region.kind !== "abstract") return false;
		const area = rectArea(region.bbox);
		return (
			area > 0 &&
			area < captionArea * 0.85 &&
			bboxCoveredRatio(caption.bbox, region.bbox) >= 0.9
		);
	});
}

function runsInsideCaption(
	caption: PdfLayoutRegion,
	runs: CaptionTextRun[],
	pageRegions: readonly PdfLayoutRegion[],
	pageSize: { width: number; height: number },
): CaptionTextRun[] {
	const blockers = nestedCaptionBlockers(caption, pageRegions);
	return runs.filter((run) => {
		if (
			!run.text?.trim() ||
			run.rect.size.width <= 0 ||
			run.rect.size.height <= 0
		)
			return false;
		const cx = (run.rect.origin.x + run.rect.size.width / 2) / pageSize.width;
		const cy = (run.rect.origin.y + run.rect.size.height / 2) / pageSize.height;
		if (!pointInBbox(cx, cy, caption.bbox)) return false;
		return !blockers.some((blocker) => pointInBbox(cx, cy, blocker.bbox));
	});
}

function lineInForeignBodyRegion(
	line: Line,
	pageRegions: readonly PdfLayoutRegion[],
	ignoreId: string | undefined,
	pageSize: { width: number; height: number },
	anchor?: Line,
): boolean {
	return pageRegions.some(
		(region) =>
			region.id !== ignoreId &&
			(region.kind === "text" || region.kind === "abstract") &&
			!(anchor && lineCenterInBbox(anchor, region.bbox, pageSize)) &&
			lineCenterInBbox(line, region.bbox, pageSize),
	);
}

function segmentCoveredByExisting(
	segment: CaptionSegment,
	pageRegions: readonly PdfLayoutRegion[],
	pageSize: { width: number; height: number },
	ignoreId: string | undefined,
): boolean {
	return pageRegions.some((region) => {
		if (region.id === ignoreId) return false;
		if (
			region.kind !== "figure_title" &&
			region.kind !== "text" &&
			region.kind !== "abstract" &&
			region.kind !== "header"
		)
			return false;
		const covered = segment.lines.filter((line) =>
			lineCenterInBbox(line, region.bbox, pageSize),
		).length;
		return covered >= Math.ceil(segment.lines.length * 0.6);
	});
}

function nextColumnRegionId(
	baseId: string,
	columnIndex: number,
	usedIds: Set<string>,
): string {
	const suffix = columnIndex + 1;
	let id = `${baseId}-col${suffix}`;
	let attempt = 2;
	while (usedIds.has(id)) id = `${baseId}-col${suffix}-${attempt++}`;
	usedIds.add(id);
	return id;
}

function buildCaptionRegion(
	segment: CaptionSegment,
	id: string,
	pageIndex: number,
	readingOrder: number,
	score: number,
	captionRole: PdfLayoutRegion["captionRole"],
): PdfLayoutRegion {
	return {
		id,
		pageIndex,
		kind: "figure_title",
		label: "figure_title",
		score,
		readingOrder,
		rect: segment.rect,
		bbox: segment.bbox,
		title: segment.title,
		text: segment.title,
		captionRole,
	};
}

/** Recover only numbered caption starts; all geometry comes from actual text runs. */
export function recoverCaptionsFromRuns(
	regions: readonly PdfLayoutRegion[],
	pageIndex: number,
	runs: CaptionTextRun[],
	pageSize: { width: number; height: number },
): PdfLayoutRegion[] {
	const output = [...regions];
	if (!(pageSize.width > 0 && pageSize.height > 0)) return output;
	const lines = captionLines(runs);
	const onPage = regions.filter((r) => r.pageIndex === pageIndex);
	const usedIds = new Set(regions.map((r) => r.id));
	const seen = new Set<string>();
	for (const start of lines) {
		const key = numberedCaptionKey(start.text);
		if (!key || seen.has(key)) continue;
		seen.add(key);
		const existing = onPage.find(
			(r) =>
				r.kind === "figure_title" &&
				numberedCaptionKey(r.title ?? r.text ?? "") === key,
		);
		const cx = (start.x + start.right) / 2 / pageSize.width;
		const cy = (start.top + start.bottom) / 2 / pageSize.height;
		if (
			!existing &&
			onPage.some(
				(r) =>
					r.kind === "figure_title" &&
					cx >= r.bbox.x &&
					cx <= r.bbox.x + r.bbox.w &&
					cy >= r.bbox.y &&
					cy <= r.bbox.y + r.bbox.h,
			)
		)
			continue;

		let segments: CaptionSegment[] = [];
		let existingIsMultiColumn = false;
		if (existing) {
			const blockers = nestedCaptionBlockers(existing, onPage);
			const existingLines = captionLines(
				runsInsideCaption(existing, runs, onPage, pageSize),
			).filter(
				(line) =>
					!blockers.some((blocker) =>
						lineCenterInBbox(line, blocker.bbox, pageSize),
					),
			);
			const columns = splitLineColumns(existingLines);
			if (columns.length > 1) {
				existingIsMultiColumn = true;
				segments = columns.map((column) => segmentFromLines(column, pageSize));
			}
		}

		if (segments.length === 0) {
			const stopAt = (line: Line) =>
				lineInForeignBodyRegion(line, onPage, existing?.id, pageSize, start);
			const selected = paragraph(start, lines, pageSize.height * 0.65, stopAt);
			let continuation: Line[] | null = null;
			// A column jump needs both matching geometry and exact PDF character order.
			// Without that evidence, keep the complete first-column paragraph alone.
			if (selected.length >= 3) {
				const last = selected.at(-1) ?? start;
				const right = Math.max(...selected.map((line) => line.right));
				const candidates = lines.filter(
					(line) =>
						line.x > right + 5 &&
						!stopAt(line) &&
						Math.abs(line.top - start.top) <= start.height * 0.6 &&
						sameSize(start, line) &&
						!numberedCaptionKey(line.text) &&
						continuousCharacters(last, line),
				);
				if (candidates.length === 1) {
					const continued = paragraph(
						candidates[0],
						lines,
						last.bottom - candidates[0].top + start.height,
						stopAt,
					);
					if (continued.length > 0) continuation = continued;
				}
			}
			segments = [segmentFromLines(selected, pageSize)];
			if (continuation) segments.push(segmentFromLines(continuation, pageSize));
		}

		const baseId = existing?.id ?? `pdf-caption-${pageIndex}-${key}`;
		const baseOrder = existing?.readingOrder ?? output.length;
		const baseScore = existing?.score ?? 0.9;
		const mainRole: PdfLayoutRegion["captionRole"] = key.startsWith("table-")
			? "table_main"
			: "figure_main";
		const kept: { segment: CaptionSegment; columnIndex: number }[] = [
			{ segment: segments[0], columnIndex: 0 },
		];
		for (let i = 1; i < segments.length; i++) {
			if (
				segmentCoveredByExisting(
					segments[i],
					output.filter((r) => r.pageIndex === pageIndex),
					pageSize,
					existing?.id,
				)
			)
				continue;
			kept.push({ segment: segments[i], columnIndex: i });
		}
		const recovered = kept.map(({ segment, columnIndex }) =>
			buildCaptionRegion(
				segment,
				columnIndex === 0
					? baseId
					: nextColumnRegionId(baseId, columnIndex, usedIds),
				pageIndex,
				baseOrder + columnIndex / 1000,
				baseScore,
				columnIndex === 0 ? mainRole : "other",
			),
		);

		if (existing) {
			const index = output.indexOf(existing);
			const spansContinuation =
				segments.length > 1 &&
				bboxCoveredRatio(existing.bbox, segments[1].bbox) > 0.1;
			if (existingIsMultiColumn || spansContinuation) {
				if (index >= 0) output.splice(index, 1, ...recovered);
			} else if (recovered.length > 1) {
				output.push(...recovered.slice(1));
			} else {
				const first = recovered[0];
				const existingTitle = existing.title ?? existing.text ?? "";
				const firstTitle = first.title ?? "";
				const ex = existing.rect.x + existing.rect.w / 2;
				const ey = existing.rect.y + existing.rect.h / 2;
				if (
					firstTitle.length > existingTitle.length &&
					ex >= first.rect.x &&
					ex <= first.rect.x + first.rect.w &&
					ey >= first.rect.y &&
					ey <= first.rect.y + first.rect.h
				)
					if (index >= 0) output[index] = first;
			}
		} else output.push(...recovered);
	}
	return output;
}
