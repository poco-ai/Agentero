import {
	MatchFlag,
	type PdfEngine,
	type PdfPageGeometry,
	type PdfTask,
	PdfTaskHelper,
	type SearchResult,
	type Size,
	TaskStage,
} from "@embedpdf/models";
import { commands, type OcrSlice } from "@/generated/bindings";
import { callCommand } from "@/lib/platform/ipc";
import { isTauri } from "@/lib/platform/tauri";

function box([l, t, r, b]: number[], size: Size) {
	return {
		x: (l * size.width) / 65535,
		y: (t * size.height) / 65535,
		width: ((r - l) * size.width) / 65535,
		height: ((b - t) * size.height) / 65535,
	};
}

function geometry(page: OcrSlice, size: Size): PdfPageGeometry {
	const runs: PdfPageGeometry["runs"] = [];
	// Paragraphs may wrap visually without a newline in MinerU's string.
	// Keep source offsets while splitting the geometry into physical rows.
	let run: PdfPageGeometry["runs"][number] | undefined;
	let index = 0;
	for (const ch of page.text) {
		const bounds = page.boxes[index];
		const charStart = index++;
		if (ch === "\n") {
			run = undefined;
			continue;
		}
		if (bounds[0] >= bounds[2] || bounds[1] >= bounds[3]) {
			if (run)
				run.glyphs.push({
					x: run.rect.x + run.rect.width,
					y: run.rect.y,
					width: 0,
					height: run.rect.height,
					flags: 2,
				});
			continue;
		}
		const g = box(bounds, size);
		if (
			!run ||
			(g.x < run.rect.x + run.rect.width &&
				(g.y >= run.rect.y + run.rect.height || g.y + g.height <= run.rect.y))
		) {
			run = { charStart, rect: { ...g }, glyphs: [], fontSize: g.height };
			runs.push(run);
		}
		const rect = run.rect;
		const right = Math.max(rect.x + rect.width, g.x + g.width);
		const bottom = Math.max(rect.y + rect.height, g.y + g.height);
		rect.x = Math.min(rect.x, g.x);
		rect.y = Math.min(rect.y, g.y);
		rect.width = right - rect.x;
		rect.height = bottom - rect.y;
		run.fontSize = rect.height;
		run.glyphs.push({ ...g, flags: ch === " " ? 1 : 0 });
	}
	return { runs };
}

// Keep the native task's cancellation semantics. Cache misses and unavailable
// IPC never turn a successful native read into a failed one.
function extend<R, P>(
	native: PdfTask<R, P>,
	add: (result: R) => Promise<R>,
): PdfTask<R, P> {
	const task = PdfTaskHelper.create<R, P>();
	task.wait(
		() => {},
		(e) => {
			if (e.type === "abort" && native.state.stage === TaskStage.Pending)
				native.abort(e.reason);
		},
	);
	native.onProgress((p) => task.progress(p));
	native.wait(
		(value) => {
			if (task.state.stage !== TaskStage.Pending) return;
			void add(value)
				.catch(() => value)
				.then((result) => {
					if (task.state.stage === TaskStage.Pending) task.resolve(result);
				});
		},
		(e) => {
			if (task.state.stage === TaskStage.Pending) task.fail(e);
		},
	);
	return task;
}

/** A per-view adapter; never patch the shared worker or the translated document. */
export function withOcrIndex(
	engine: PdfEngine,
	docId: string,
	vault: string,
	path: string,
): PdfEngine {
	if (!isTauri()) return engine;
	const texts = new Map<number, string>();
	const indexed = new Set<number>();
	const read = (
		page: number | null,
		query: string | null = null,
		flags: MatchFlag[] = [],
	) =>
		callCommand(() =>
			commands.pdfOcrRead(
				vault,
				path,
				page,
				query,
				flags.includes(MatchFlag.MatchCase),
				flags.includes(MatchFlag.MatchWholeWord),
			),
		);
	const overrides: Pick<
		PdfEngine,
		"getPageGeometry" | "getTextSlices" | "searchAllPages"
	> = {
		getPageGeometry(doc, page) {
			const task = engine.getPageGeometry(doc, page);
			if (doc.id !== docId) return task;
			return extend(task, async (native) => {
				if (native.runs.length) return native;
				const [scan] = (await read(page.index)).slices;
				if (!scan) return native;
				indexed.add(page.index);
				texts.set(page.index, scan.text);
				if (texts.size > 6) texts.delete(texts.keys().next().value as number);
				return geometry(scan, page.size);
			});
		},
		getTextSlices(doc, slices) {
			if (doc.id !== docId || !slices.some((s) => indexed.has(s.pageIndex)))
				return engine.getTextSlices(doc, slices);
			const original = slices.filter((s) => !indexed.has(s.pageIndex));
			const task: PdfTask<string[]> = original.length
				? engine.getTextSlices(doc, original)
				: PdfTaskHelper.resolve<string[]>([]);
			return extend(task, async (native) => {
				let cursor = 0;
				const out: string[] = [];
				for (const s of slices) {
					if (!indexed.has(s.pageIndex)) {
						out.push(native[cursor++] ?? "");
						continue;
					}
					const text =
						texts.get(s.pageIndex) ??
						(await read(s.pageIndex)).slices[0]?.text ??
						"";
					out.push(
						Array.from(text)
							.slice(s.charIndex, s.charIndex + s.charCount)
							.join(""),
					);
				}
				return out;
			});
		},
		searchAllPages(doc, keyword, options) {
			const search = () => engine.searchAllPages(doc, keyword, options);
			if (doc.id !== docId || !keyword.trim()) return search();
			// Only mixed documents need PDFium to walk all the pages as well.
			const task: ReturnType<PdfEngine["searchAllPages"]> =
				PdfTaskHelper.create();
			void read(null, keyword, options?.flags)
				.catch(() => null)
				.then((index) => {
					if (task.state.stage !== TaskStage.Pending) return;
					const hits = index?.slices ?? [];
					const nativeTask: ReturnType<PdfEngine["searchAllPages"]> =
						index?.scansOnly
							? PdfTaskHelper.resolve({
									results: [] as SearchResult[],
									total: 0,
								})
							: search();
					task.wait(
						() => {},
						(e) => {
							if (
								e.type === "abort" &&
								nativeTask.state.stage === TaskStage.Pending
							)
								nativeTask.abort(e.reason);
						},
					);
					if (!hits.length) nativeTask.onProgress((p) => task.progress(p));
					nativeTask.wait(
						(native) => {
							if (task.state.stage !== TaskStage.Pending) return;
							if (!hits.length) {
								task.resolve(native);
								return;
							}
							const results = native.results.slice();
							const nativePages = new Set(results.map((r) => r.pageIndex));
							for (const hit of hits) {
								const page = doc.pages[hit.pageIndex];
								if (!page || nativePages.has(hit.pageIndex)) continue;
								const rects = hit.boxes.map((edges) => {
									const { x, y, width, height } = box(edges, page.size);
									return { origin: { x, y }, size: { width, height } };
								});
								results.push({
									pageIndex: hit.pageIndex,
									charIndex: hit.start,
									charCount: Array.from(hit.text).length,
									rects,
									context: {
										before: "",
										match: hit.text,
										after: "",
										truncatedLeft: false,
										truncatedRight: false,
									},
								} satisfies SearchResult);
							}
							results.sort(
								(a, b) =>
									a.pageIndex - b.pageIndex || a.charIndex - b.charIndex,
							);
							task.resolve({ results, total: results.length });
						},
						(e) => {
							if (task.state.stage === TaskStage.Pending) task.fail(e);
						},
					);
				});
			return task;
		},
	};
	return new Proxy(engine, {
		get(target, key) {
			if (Object.hasOwn(overrides, key))
				return overrides[key as keyof typeof overrides];
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
