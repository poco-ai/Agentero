import type { PdfDocumentObject, PdfEngine } from "@embedpdf/models";
import { type CSSProperties, type ReactNode, useEffect, useState } from "react";
import { renderPdfRegionBlob } from "@/components/viewer/pdf/region-crop";
import { getKatexHtml } from "@/lib/math/katex-cache";
import { proseMathMatches } from "@/lib/paper/title-math";
import type { PdfAskNormalizedRect } from "@/lib/pdf/ask/types";
import {
	HIGHLIGHT_HEX,
	highlightFill,
	normalizeHighlightColor,
} from "@/lib/pdf/highlight/palette";
import type {
	ReaderPaint,
	ReaderSentenceSpan,
} from "@/lib/pdf/highlight/reader-anchors";
import type { Paragraph } from "@/lib/pdf/reflow/types";

export type ReaderSource = {
	engine: PdfEngine;
	document: PdfDocumentObject;
	pageIndex: number;
	visible: boolean;
};

export function ReaderCrop({
	source,
	box,
	alt,
	style,
	onError,
	inline = false,
}: {
	source: ReaderSource;
	box: PdfAskNormalizedRect;
	alt: string;
	style?: CSSProperties;
	onError: () => void;
	inline?: boolean;
}) {
	const { engine, document, pageIndex, visible } = source;
	const { x, y, w, h } = box;
	const [url, setUrl] = useState<string>();
	const [cropFailed, setCropFailed] = useState(false);
	useEffect(() => {
		setCropFailed(false);
		if (!visible) return;
		let active = true;
		let blobUrl: string | undefined;
		void renderPdfRegionBlob({
			engine,
			document,
			pageIndex,
			region: { x, y, w, h },
			scaleFactor: inline ? 4 : 2,
		}).then(
			(blob) => {
				if (!active) return;
				blobUrl = URL.createObjectURL(blob);
				setUrl(blobUrl);
			},
			() => {
				if (!active) return;
				if (inline) setCropFailed(true);
				else onError();
			},
		);
		return () => {
			active = false;
			if (blobUrl) URL.revokeObjectURL(blobUrl);
			setUrl(undefined);
		};
	}, [engine, document, pageIndex, visible, x, y, w, h, inline, onError]);
	if (inline && cropFailed) {
		return <span className="font-mono text-[0.92em]">{alt}</span>;
	}
	const { width, height } = document.pages[pageIndex].size;
	const className = inline ? "reader-inline" : "reader-figure";
	const dimensions = {
		aspectRatio:
			h > 0 && height > 0 ? String((w * width) / (h * height)) : undefined,
		...style,
	};
	return url ? (
		<img
			className={className}
			src={url}
			alt={alt}
			style={dimensions}
			onError={inline ? () => setCropFailed(true) : onError}
		/>
	) : (
		<span aria-hidden className={className} style={dimensions} />
	);
}

// OCR paragraphs have TeX but no source rectangles to crop. Keep delimiters in
// the reader's coordinate space even though each formula paints as one unit.
function readerMath(text: string) {
	const spans: { start: number; end: number; html: string }[] = [];
	for (const { index: start, body, consumed } of proseMathMatches(text)) {
		try {
			const html = getKatexHtml(body, {
				displayMode:
					text.startsWith("$$", start) || text.startsWith("\\[", start),
				output: "html",
				trust: false,
				throwOnError: true,
				strict: "ignore",
			});
			spans.push({ start, end: start + consumed, html });
		} catch {
			// Leave malformed OCR in the plain text, including its delimiters.
		}
	}
	return spans;
}

// Split paint spans inside search results so find-next counts each match once.
function marked(
	text: string,
	query: string,
	offset: number,
	paints: ReaderPaint[],
) {
	const math = readerMath(text);
	const inside = (pos: number) =>
		math.find((m) => m.start < pos && pos < m.end);
	function paint(from: number, to: number) {
		const formulas = math.filter((m) => m.start >= from && m.end <= to);
		const ranges = paints.filter(
			(p) => p.start < offset + to && p.end > offset + from,
		);
		if (!ranges.length && !formulas.length) return text.slice(from, to);
		const boundaries = [
			...new Set([
				from,
				to,
				...formulas.flatMap((m) => [m.start, m.end]),
				...ranges.flatMap((p) => [
					Math.max(from, p.start - offset),
					Math.min(to, p.end - offset),
				]),
			]),
		]
			.filter((at) => !inside(at))
			.sort((a, b) => a - b);
		return boundaries.slice(1).map((end, i) => {
			const start = boundaries[i];
			const formula = formulas.find((m) => m.start === start);
			const raw = text.slice(start, end);
			let result: ReactNode = formula ? (
				<span
					data-reader-math={raw}
					role="math"
					aria-label={raw}
					// biome-ignore lint/security/noDangerouslySetInnerHtml: only KaTeX output with trust disabled
					dangerouslySetInnerHTML={{ __html: formula.html }}
				/>
			) : (
				raw
			);
			for (const { mark, start: a, end: b } of ranges) {
				if (a >= offset + end || b <= offset + start) continue;
				const color = normalizeHighlightColor(mark.color);
				result = (
					<span
						key={mark.id}
						data-reader-mark={mark.id}
						title={mark.comment}
						className="cursor-pointer rounded-sm"
						style={
							mark.kind === "underline"
								? {
										textDecoration: "underline",
										textDecorationColor: HIGHLIGHT_HEX[color],
										textDecorationThickness: "2px",
										textUnderlineOffset: "3px",
									}
								: { backgroundColor: highlightFill(color) }
						}
					>
						{result}
					</span>
				);
			}
			return <span key={start}>{result}</span>;
		});
	}
	if (!query) return paint(0, text.length);
	const matches: ReactNode[] = [];
	const lower = text.toLowerCase();
	let index = 0;
	for (
		let start = lower.indexOf(query);
		start >= 0;
		start = lower.indexOf(query, index)
	) {
		const from = inside(start)?.start ?? start;
		const end = start + query.length;
		const to = inside(end)?.end ?? end;
		matches.push(
			paint(index, from),
			<mark key={start}>{paint(from, to)}</mark>,
		);
		index = to;
	}
	return [...matches, paint(index, text.length)];
}
export function ReaderText({
	paints,
	source,
	paragraph,
	text,
	onError,
	query,
	sentences = [],
}: {
	source: ReaderSource;
	paragraph?: Paragraph;
	text: string;
	onError: () => void;
	query: string;
	paints: ReaderPaint[];
	sentences?: readonly ReaderSentenceSpan[];
}) {
	let offset = 0;
	let style: CSSProperties | undefined;
	const tokenPattern = /⟪(F|S|\/S)(\d+)⟫/gu;
	const renderSlice = (segStart: number, segEnd: number): ReactNode[] => {
		const nodes: ReactNode[] = [];
		let pos = segStart;
		const pushText = (end: number) => {
			if (end <= pos) return;
			nodes.push(
				<span key={pos} style={style}>
					{marked(text.slice(pos, end), query, offset, paints)}
				</span>,
			);
			offset += end - pos;
			pos = end;
		};
		tokenPattern.lastIndex = segStart;
		for (
			let token = tokenPattern.exec(text);
			token && token.index < segEnd;
			token = tokenPattern.exec(text)
		) {
			const tokenEnd = token.index + token[0].length;
			if (tokenEnd > segEnd) break;
			pushText(token.index);
			pos = tokenEnd;
			const [, kind, id] = token;
			if (kind !== "F") {
				const s = kind === "S" ? paragraph?.styles[id] : undefined;
				style = s
					? {
							fontWeight: s.bold ? 650 : undefined,
							fontStyle: s.italic ? "italic" : undefined,
						}
					: undefined;
				continue;
			}
			const formula = paragraph?.formulas.find((f) => f.id === id);
			if (!formula || !paragraph) continue;
			const { box, baselineOffset } = formula;
			const { width, height } = source.document.pages[source.pageIndex].size;
			const em = Math.max(1, paragraph.style.size);
			nodes.push(
				<ReaderCrop
					key={token.index}
					source={source}
					inline
					alt={formula.text}
					box={{
						x: box.x / width,
						y: box.y / height,
						w: box.w / width,
						h: box.h / height,
					}}
					style={{
						width: `${box.w / em}em`,
						verticalAlign: `${-baselineOffset / em}em`,
					}}
					onError={onError}
				/>,
			);
		}
		pushText(segEnd);
		return nodes;
	};
	const parts: ReactNode[] = [];
	let cursor = 0;
	for (const sentence of sentences) {
		if (sentence.start < cursor || sentence.end <= sentence.start) continue;
		if (sentence.start > cursor) {
			parts.push(...renderSlice(cursor, sentence.start));
		}
		parts.push(
			<span
				key={`s-${sentence.index}-${sentence.start}`}
				data-reader-sentence={sentence.index}
				data-reader-pair={sentence.paired ? sentence.index : undefined}
			>
				{renderSlice(sentence.start, sentence.end)}
			</span>,
		);
		cursor = sentence.end;
	}
	if (cursor < text.length) {
		parts.push(...renderSlice(cursor, text.length));
	}
	return parts;
}
