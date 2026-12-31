import { readBlobAsDataUrl } from "@/lib/agent/prompt-image";
import { mapLimit } from "@/lib/core/utils";
import { listPapers } from "@/lib/paper/catalog/queries";
import { findLocalPdfPath, localFileToArrayBuffer } from "@/lib/paper/media";
import { venueInfo } from "@/lib/paper/venue-info";
import { withBackgroundPdfDocument } from "@/lib/pdf/background-engine";
import { readLayoutIndex } from "@/lib/pdf/layout/io";
import type { LayoutIndexItem } from "@/lib/pdf/layout/layout-index";
import { renderPdfRegionBlob } from "@/lib/pdf/region-crop";
import { readVaultBytes } from "@/lib/vault/fs";
import { joinVaultPath } from "@/lib/vault/path";
import { safeProjectRel } from "@/lib/writing/history";
import { overview } from "./manuscript";

export type Reference = {
	key: string;
	paper: string;
	title: string;
	venue: string;
	figure: LayoutIndexItem;
	score: number;
};

function terms(text: string) {
	return new Set(
		text
			.toLowerCase()
			.match(/[a-z][a-z0-9-]{3,}|[\u4e00-\u9fff]{2,6}/g)
			?.filter(
				(word) =>
					!/^(this|that|with|from|into|model|which|method|figure|have|these|their|section|using|each|where|they|than|also|based|textbf|begin)$/.test(
						word,
					),
			),
	);
}

/** Rank small caption indexes first. PDF bytes are only loaded for visible choices. */
export async function findReferences(
	vault: string,
	method: string,
	selected: string[],
	signal: AbortSignal,
) {
	const topic = terms(method);
	const overlap = (text: string) =>
		Math.min(6, Array.from(terms(text)).filter((t) => topic.has(t)).length);
	const papers = (await listPapers(vault))
		.filter((row) => safeProjectRel(row.path) === row.path)
		.map((paper) => {
			const venue = venueInfo(paper);
			const published = venue.status === "published";
			const rank = published ? (venue.metrics.includes("CCF-A") ? 6 : 3) : 0;
			return {
				paper,
				venue: published ? (venue.name ?? "") : "",
				score: overlap(paper.title) + rank,
				selected: selected.some((id) => id.startsWith(`${paper.path}#`)),
			};
		})
		.sort(
			(a, b) => Number(b.selected) - Number(a.selected) || b.score - a.score,
		);
	const read = (rows: typeof papers) =>
		mapLimit(rows, 4, async ({ paper, venue, score }) => {
			signal.throwIfAborted();
			const index = await readLayoutIndex(joinVaultPath(vault, paper.path));
			return (index?.items ?? [])
				.filter(
					(f) =>
						f.section === "figure" &&
						!/^(table|algorithm)\s/i.test(f.title ?? ""),
				)
				.map((figure) => {
					const caption = figure.title ?? "";
					return {
						key: `${paper.path}#${figure.stableKey}`,
						paper: paper.path,
						title: paper.title,
						venue,
						figure,
						score:
							score +
							(overview.test(caption.slice(0, 140)) ? 10 : 0) +
							overlap(caption) +
							(figure.kind === "image" ? 3 : 0) +
							(figure.bbox.w > 0.55 ? 2 : 0) -
							(figure.page > 8 ? 3 : 0) -
							(/baseline|ablation|comparison|distribution|benchmark/i.test(
								caption.slice(0, 90),
							)
								? 6
								: 0),
					};
				});
		});
	// Load saved choices and the most promising papers first. A large library
	// must not delay working on the manuscript or revisiting an old version.
	const initial = await read(papers.slice(0, 48));
	return {
		initial: rank(initial.flat()),
		remaining:
			papers.length > 48
				? async () =>
						rank([...initial, ...(await read(papers.slice(48)))].flat())
				: undefined,
	};
}

function rank(rows: Reference[]) {
	const sorted = rows.sort((a, b) => b.score - a.score);
	const seen = new Set<string>();
	const top: Reference[] = [],
		rest: Reference[] = [];
	for (const row of sorted) {
		(seen.has(row.paper) ? rest : top).push(row);
		seen.add(row.paper);
	}
	return [...top, ...rest];
}

export async function referencePreview(
	vault: string,
	ref: Reference,
	signal: AbortSignal,
) {
	signal.throwIfAborted();
	const paper = joinVaultPath(vault, ref.paper);
	const { image, pageIndex, bbox } = ref.figure;
	if (image && /^images\/figures\/[\w.-]+\.png$/i.test(image)) {
		const bytes = await readVaultBytes(joinVaultPath(paper, image)).catch(
			() => null,
		);
		if (bytes?.length && bytes.length < 10 * 1024 * 1024)
			return readBlobAsDataUrl(new Blob([bytes], { type: "image/png" }));
	}
	const path = await findLocalPdfPath(paper);
	if (!path) return null;
	signal.throwIfAborted();
	const content = await localFileToArrayBuffer(path);
	if (!content) return null;
	const blob = await withBackgroundPdfDocument(
		{ id: `method-${crypto.randomUUID()}`, content },
		signal,
		(engine, document) =>
			renderPdfRegionBlob({
				engine,
				document,
				pageIndex,
				region: bbox,
				maxEdgePx: 1280,
				scaleFactor: 3,
			}),
	);
	return readBlobAsDataUrl(blob);
}

/** A low-resolution style thumbnail keeps layout and color, and discourages
 * copying another paper's labels. The local zoom view retains the full crop. */
export async function styleReference(url: string) {
	const image = new Image();
	image.src = url;
	await image.decode();
	const factor = Math.min(
		1,
		360 / Math.max(image.naturalWidth, image.naturalHeight),
	);
	const canvas = document.createElement("canvas");
	canvas.width = Math.max(1, Math.round(image.naturalWidth * factor));
	canvas.height = Math.max(1, Math.round(image.naturalHeight * factor));
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("Canvas unavailable");
	ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
	return canvas.toDataURL("image/png");
}
