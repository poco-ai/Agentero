import type { PdfDocumentObject, PdfEngine } from "@embedpdf/models";
import { BookOpen, ScanLine } from "lucide-react";
import {
	type CSSProperties,
	memo,
	type RefObject,
	useCallback,
	useEffect,
	useImperativeHandle,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useSettings } from "@/hooks/use-app-stores";
import {
	readerBlockSentences,
	readerPaints,
} from "@/lib/pdf/highlight/reader-anchors";
import type { PdfHighlight } from "@/lib/pdf/highlight/types";
import { readerPageBlocks } from "@/lib/pdf/layout/bilingual-reader";
import { rawLayoutRegionsByPage } from "@/lib/pdf/layout/hit-test";
import { layoutKindI18nKey } from "@/lib/pdf/layout/labels";
import type {
	LayoutTranslateItem,
	PdfLayoutRegion,
} from "@/lib/pdf/layout/types";
import type { PageTextRect } from "@/lib/pdf/link-text";
import { PDF_PAPER_TINT, type PdfPaperTone } from "@/lib/pdf/page-theme";
import type { PdfNavigationTarget } from "@/lib/pdf/pending-pdf-page";
import { readerColors } from "@/lib/pdf/reader-colors";
import { ReaderCrop, ReaderText } from "./reader-content";
import { type ReaderActions, ReaderEditor } from "./reader-editor";
import {
	type ReaderSelectionOptions,
	useReaderSelection,
} from "./reader-selection";
import "./reader.css";

export type ReaderHandle = {
	showHighlight: (id: string, edit: boolean) => void;
	navigate: (target: PdfNavigationTarget) => void;
	find: (step: number) => void;
};

type PageProps = {
	marks?: PdfHighlight[];
	engine: PdfEngine;
	document: PdfDocumentObject;
	pageIndex: number;
	raw?: readonly PdfLayoutRegion[];
	merged?: readonly PdfLayoutRegion[];
	items?: readonly LayoutTranslateItem[];
	runs?: readonly PageTextRect[];
	loadPageText: (pageIndex: number) => Promise<void>;
	query: string;
	onOriginal: (target: PdfNavigationTarget) => void;
};

const entirePage = { x: 0, y: 0, w: 1, h: 1 };
const ReaderPage = memo(function ReaderPage({
	marks,
	engine,
	document,
	pageIndex,
	raw,
	merged,
	items,
	runs,
	loadPageText,
	query,
	onOriginal,
}: PageProps) {
	const { t } = useTranslation("viewer");
	const ref = useRef<HTMLElement>(null);
	const [visible, setVisible] = useState(false);
	const [failed, setFailed] = useState(false);
	const [pageFailed, setPageFailed] = useState(false);
	const failCrop = useCallback(() => setFailed(true), []);
	const failPage = useCallback(() => setPageFailed(true), []);
	useEffect(() => {
		const node = ref.current;
		if (!node) return;
		const observer = new IntersectionObserver(
			([entry]) => setVisible(entry.isIntersecting),
			{ root: node.closest("[data-reader]"), rootMargin: "800px 0px" },
		);
		observer.observe(node);
		return () => observer.disconnect();
	}, []);
	// Reuse the viewer's worker and its per-page cache even when several
	// short sections share a viewport. Do not queue an entire book.
	const [checked, setChecked] = useState(false);
	useEffect(() => {
		if (!visible || runs || !raw?.length) return;
		let active = true;
		void loadPageText(pageIndex).then(() => {
			if (active) setChecked(true);
		});
		return () => {
			active = false;
		};
	}, [visible, runs, raw, pageIndex, loadPageText]);
	const source = { engine, document, pageIndex, visible };
	const size = document.pages[pageIndex].size;
	const blocks = useMemo(
		() =>
			readerPageBlocks(raw ?? [], merged ?? [], items ?? [], runs ?? [], size),
		[raw, merged, items, runs, size],
	);
	const itemById = useMemo(
		() => new Map((items ?? []).map((item) => [item.id, item])),
		[items],
	);
	const page = pageIndex + 1;
	const fallback = failed || !blocks || (checked && !runs);
	const label = t("pdf.reader.page", { page });
	return (
		<section ref={ref} data-reader-page={page} aria-label={label}>
			<div className="reader-divider">
				{page === 1 && (
					<span>
						<BookOpen size={15} aria-hidden />
						{t("pdf.reader.title")}
					</span>
				)}
				<button
					type="button"
					onClick={() => onOriginal({ page })}
					title={t("pdf.reader.locate")}
				>
					{label}
					<ScanLine size={14} aria-hidden />
				</button>
			</div>
			{fallback ? (
				<div className="reader-fallback">
					<button type="button" onClick={() => onOriginal({ page })}>
						{pageFailed ? t("pdf.reader.locate") : t("pdf.reader.fallback")}
					</button>
					{!pageFailed && (
						<ReaderCrop
							source={source}
							box={entirePage}
							alt={label}
							onError={failPage}
						/>
					)}
				</div>
			) : (
				blocks.map((block) => {
					const title = block.label === "doc_title";
					const Tag = title ? "h1" : block.kind === "header" ? "h2" : "p";
					const { text, paragraph, translation, bbox } = block;
					const shared = { source, paragraph, query, onError: failCrop };
					const item = itemById.get(block.id);
					const sentences = text
						? readerBlockSentences(block, item)
						: undefined;
					return (
						<div
							key={block.id}
							className="reader-block"
							data-block={block.id}
							data-kind={block.kind}
							data-label={block.label}
							data-x={bbox.x}
							data-y={bbox.y}
							data-w={bbox.w}
							data-h={bbox.h}
						>
							<button
								className="reader-locate"
								type="button"
								title={t("pdf.reader.locate")}
								aria-label={t("pdf.reader.locate")}
								onClick={() =>
									onOriginal({
										page,
										region: { id: block.id, kind: block.kind, pageIndex, bbox },
									})
								}
							>
								<ScanLine size={16} aria-hidden />
							</button>
							{text ? (
								<>
									<Tag dir="auto" data-reader-side="source">
										<ReaderText
											{...shared}
											text={text}
											sentences={sentences?.source}
											paints={readerPaints(block, item, marks ?? [], "source")}
										/>
									</Tag>
									{translation && (
										<p
											dir="auto"
											data-reader-side="translation"
											className="reader-translation"
										>
											<ReaderText
												{...shared}
												text={translation}
												sentences={sentences?.translation}
												paints={readerPaints(
													block,
													item,
													marks ?? [],
													"translation",
												)}
											/>
										</p>
									)}
								</>
							) : (
								<ReaderCrop
									source={source}
									box={bbox}
									alt={t(layoutKindI18nKey(block.kind))}
									onError={failCrop}
									style={{ width: `${Math.min(100, bbox.w * 160)}%` }}
								/>
							)}
						</div>
					);
				})
			)}
		</section>
	);
});

type ReaderProps = Pick<
	PageProps,
	"engine" | "document" | "query" | "onOriginal" | "loadPageText"
> & {
	ref: RefObject<ReaderHandle | null>;
	actions: ReaderActions;
	selection: ReaderSelectionOptions;
	position: RefObject<PdfNavigationTarget | null>;
	initialPage: number;
	onPage: (page: number) => void;
	raw: PdfLayoutRegion[] | null;
	merged: PdfLayoutRegion[] | null;
	items: ReadonlyMap<number, readonly LayoutTranslateItem[]>;
	runs: ReadonlyMap<number, readonly PageTextRect[]>;
	tone: PdfPaperTone;
	scale: number;
	onMatches: (matches: { index: number; total: number }) => void;
	onDismissPanel: () => void;
};

function blockTarget(
	page: number,
	block?: HTMLElement | null,
): PdfNavigationTarget {
	if (!block) return { page };
	const { block: id, x, y, w, h } = block.dataset;
	return {
		page,
		region: {
			pageIndex: page - 1,
			id: id ?? "",
			bbox: { x: Number(x), y: Number(y), w: Number(w), h: Number(h) },
		},
	};
}

const topInset = 60;

/**
 * Measure the active platform's serif/sans inline box height (in em) so CSS
 * sentence hover padding fills each line-height cleanly across macOS, Windows,
 * Linux, and mobile fonts without gaps or double-painted overlap seams.
 */
function syncReaderFontBoxMetrics(root: HTMLElement): void {
	const measure = (className: string | undefined, sample: string): number => {
		const container = window.document.createElement("div");
		if (className) container.className = className;
		container.setAttribute("aria-hidden", "true");
		container.style.cssText =
			"position:fixed;top:-9999px;left:-9999px;visibility:hidden;pointer-events:none;margin:0;padding:0;font-size:100px;line-height:1;white-space:nowrap;";
		const span = window.document.createElement("span");
		span.style.padding = "0";
		span.textContent = sample;
		container.appendChild(span);
		root.appendChild(container);
		try {
			const height = span.getBoundingClientRect().height;
			return height > 0 ? height / 100 : 0;
		} finally {
			container.remove();
		}
	};
	const serif = measure(undefined, "Ag");
	const sans = measure("reader-translation", "Ag汉");
	if (serif > 0.5 && serif < 2.5) {
		root.style.setProperty("--reader-serif-box", serif.toFixed(3));
	}
	if (sans > 0.5 && sans < 2.5) {
		root.style.setProperty("--reader-sans-box", sans.toFixed(3));
	}
}
export function BilingualReader({
	actions,
	selection,
	ref,
	position,
	initialPage,
	onPage,
	engine,
	document,
	raw,
	merged,
	items,
	runs,
	loadPageText,
	tone,
	scale,
	query,
	onMatches,
	onOriginal,
	onDismissPanel,
}: ReaderProps) {
	const { t } = useTranslation("viewer");
	const custom = useSettings((s) => s.translate.pdfTranslationBackground);
	const colors = readerColors(tone, custom);
	const rawPages = useMemo(() => rawLayoutRegionsByPage(raw ?? []), [raw]);
	const mergedPages = useMemo(
		() => rawLayoutRegionsByPage(merged ?? []),
		[merged],
	);
	const root = useRef<HTMLElement>(null);
	useLayoutEffect(() => {
		if (root.current) syncReaderFontBoxMetrics(root.current);
	}, []);
	useReaderSelection(root, selection);
	const [editing, setEditing] = useState<string | null>(null);
	const selected = editing
		? actions.marks.find((m) => m.id === editing)
		: undefined;
	const marksByPage = useMemo(() => {
		const groups = new Map<number, PdfHighlight[]>();
		for (const mark of actions.marks) {
			const list = groups.get(mark.page) ?? [];
			list.push(mark);
			groups.set(mark.page, list);
		}
		return groups;
	}, [actions.marks]);
	const start = useRef(initialPage);
	const anchor = useRef<{ node: HTMLElement; top: number } | null>(null);
	const track = useCallback(() => {
		const viewport = root.current;
		if (!viewport?.clientHeight) return;
		const pages = viewport.children;
		const top = viewport.getBoundingClientRect().top;
		let low = 0,
			high = pages.length - 1;
		while (low < high) {
			const mid = Math.ceil((low + high) / 2);
			if (pages[mid].getBoundingClientRect().top - top <= topInset + 8)
				low = mid;
			else high = mid - 1;
		}
		const section = pages[low] as HTMLElement;
		if (!section) return;
		const page = low + 1;
		const block = Array.from(
			section.querySelectorAll<HTMLElement>("[data-block]"),
		).find((node) => node.getBoundingClientRect().bottom - top > topInset);
		const node = block ?? section;
		anchor.current = { node, top: node.getBoundingClientRect().top - top };
		position.current = blockTarget(page, block);
		onPage(page);
	}, [onPage, position]);

	const navigate = useCallback(
		({ page, region }: PdfNavigationTarget) => {
			const viewport = root.current;
			const section = viewport?.children[page - 1];
			if (!viewport || !section) return;
			const blocks = Array.from(
				section.querySelectorAll<HTMLElement>("[data-block]"),
			);
			const target =
				region &&
				(blocks.find((b) => b.dataset.block === region.id) ??
					blocks.find(
						(b) =>
							Number(b.dataset.y) <= region.bbox.y + 0.01 &&
							Number(b.dataset.y) + Number(b.dataset.h) >= region.bbox.y &&
							Number(b.dataset.x) + Number(b.dataset.w) >= region.bbox.x &&
							Number(b.dataset.x) <= region.bbox.x + region.bbox.w,
					));
			viewport.scrollTop +=
				(target ?? section).getBoundingClientRect().top -
				viewport.getBoundingClientRect().top -
				topInset;
			track();
		},
		[track],
	);

	// WebKit lacks scroll anchoring. Restore the same paragraph offset when
	// delayed translations, text validation or a width change move it.
	useLayoutEffect(() => {
		const viewport = root.current;
		if (!viewport) return;
		navigate({ page: start.current });
		const observer = new ResizeObserver(() => {
			const previous = anchor.current;
			if (!previous || !viewport.clientHeight) return;
			if (previous.node.isConnected) {
				viewport.scrollTop +=
					previous.node.getBoundingClientRect().top -
					viewport.getBoundingClientRect().top -
					previous.top;
			} else if (position.current) navigate(position.current);
			track();
		});
		for (const page of viewport.children) observer.observe(page);
		return () => observer.disconnect();
	}, [navigate, track, position]);

	const find = useCallback(
		(step: number) => {
			const marks = root.current?.querySelectorAll("mark");
			const all = Array.from(marks ?? []);
			const previous = all.findIndex((mark) =>
				mark.hasAttribute("data-active"),
			);
			const index = all.length
				? (Math.max(0, previous) + step + all.length) % all.length
				: -1;
			all[previous]?.removeAttribute("data-active");
			all[index]?.setAttribute("data-active", "");
			if (step || previous === -1)
				all[index]?.scrollIntoView({ block: "center" });
			onMatches({ index, total: all.length });
		},
		[onMatches],
	);
	useImperativeHandle(
		ref,
		() => ({
			navigate,
			find,
			showHighlight(id, edit) {
				const mark = actions.marks.find((m) => m.id === id);
				if (!mark) return;
				const node = root.current?.querySelector<HTMLElement>(
					`[data-reader-mark="${CSS.escape(id)}"]`,
				);
				if (node) {
					node.scrollIntoView({ block: "center" });
					if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches)
						node.animate(
							[
								{ outline: "2px solid currentColor" },
								{ outline: "2px solid transparent" },
							],
							{ duration: 1100 },
						);
				} else {
					const bbox = mark.rects[0];
					navigate({
						page: mark.page,
						region: bbox
							? {
									id: mark.readerAnchors?.[0]?.block ?? "",
									pageIndex: mark.page - 1,
									bbox,
								}
							: undefined,
					});
				}
				if (edit) setEditing(id);
			},
		}),
		[navigate, find, actions.marks],
	);
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-index rendered matches after the text changes.
	useEffect(() => {
		if (query) find(0);
	}, [query, items, runs, raw, find]);
	return (
		<>
			{" "}
			<article
				ref={root}
				data-reader=""
				data-tone={tone}
				data-dark-translation={colors.dark || undefined}
				aria-label={t("pdf.reader.title")}
				className="bilingual-reader"
				onScroll={track}
				onPointerDown={() => {
					onDismissPanel();
					setEditing(null);
				}}
				onPointerUp={(event) => {
					if (!window.getSelection()?.isCollapsed) return;
					const id =
						event.target instanceof Element
							? event.target.closest<HTMLElement>("[data-reader-mark]")?.dataset
									.readerMark
							: undefined;
					if (id) setEditing(id);
				}}
				style={
					{
						background:
							PDF_PAPER_TINT[tone] ?? (tone === "dark" ? "#242426" : "white"),
						"--translation-paper": colors.background,
						"--translation-ink": colors.color,
						"--reader-scale": scale,
					} as CSSProperties
				}
			>
				{document.pages.map((page) => (
					<ReaderPage
						key={page.index}
						marks={marksByPage.get(page.index + 1)}
						pageIndex={page.index}
						engine={engine}
						document={document}
						raw={rawPages.get(page.index)}
						merged={mergedPages.get(page.index)}
						runs={runs.get(page.index)}
						loadPageText={loadPageText}
						items={items.get(page.index)}
						query={query.trim().toLowerCase()}
						onOriginal={onOriginal}
					/>
				))}
			</article>
			{(actions.draft || selected) && (
				<ReaderEditor
					key={actions.draft ? "draft" : editing}
					actions={actions}
					mark={actions.draft ? undefined : selected}
					onClose={() => {
						setEditing(null);
						if (actions.draft) actions.closeDraft();
					}}
				/>
			)}
		</>
	);
}
