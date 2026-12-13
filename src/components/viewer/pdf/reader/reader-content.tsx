import type { PdfDocumentObject, PdfEngine } from "@embedpdf/models";
import { type CSSProperties, type ReactNode, useEffect, useState } from "react";
import { renderPdfRegionBlob } from "@/components/viewer/pdf/region-crop";
import type { PdfAskNormalizedRect } from "@/lib/pdf/ask/types";
import {
	HIGHLIGHT_HEX,
	highlightFill,
	normalizeHighlightColor,
} from "@/lib/pdf/highlight/palette";
import type { ReaderPaint } from "@/lib/pdf/highlight/reader-anchors";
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
	useEffect(() => {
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
				if (active) onError();
			},
		);
		return () => {
			active = false;
			if (blobUrl) URL.revokeObjectURL(blobUrl);
			setUrl(undefined);
		};
	}, [engine, document, pageIndex, visible, x, y, w, h, inline, onError]);
	const { width, height } = document.pages[pageIndex].size;
	const className = inline ? "reader-inline" : "reader-figure";
	const dimensions = {
		aspectRatio: String((w * width) / (h * height)),
		...style,
	};
	return url ? (
		<img
			className={className}
			src={url}
			alt={alt}
			style={dimensions}
			onError={onError}
		/>
	) : (
		<span aria-hidden className={className} style={dimensions} />
	);
}

// Split paint spans inside search results so find-next counts each match once.
function marked(
	text: string,
	query: string,
	offset: number,
	paints: ReaderPaint[],
) {
	function paint(from: number, to: number) {
		const ranges = paints.filter(
			(p) => p.start < offset + to && p.end > offset + from,
		);
		if (!ranges.length) return text.slice(from, to);
		const boundaries = [
			...new Set([
				from,
				to,
				...ranges.flatMap((p) => [
					Math.max(from, p.start - offset),
					Math.min(to, p.end - offset),
				]),
			]),
		].sort((a, b) => a - b);
		return boundaries.slice(1).map((end, i) => {
			const start = boundaries[i];
			let result: ReactNode = text.slice(start, end);
			for (const { mark, start: a, end: b } of ranges) {
				if (a > offset + start || b <= offset + start) continue;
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
		matches.push(
			paint(index, start),
			<mark key={start}>{paint(start, start + query.length)}</mark>,
		);
		index = start + query.length;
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
}: {
	source: ReaderSource;
	paragraph?: Paragraph;
	text: string;
	onError: () => void;
	query: string;
	paints: ReaderPaint[];
}) {
	const parts: ReactNode[] = [];
	let start = 0;
	let offset = 0;
	let style: CSSProperties | undefined;
	const append = (end: number) => {
		if (end > start)
			parts.push(
				<span key={start} style={style}>
					{marked(text.slice(start, end), query, offset, paints)}
				</span>,
			);
	};
	for (const token of text.matchAll(/⟪(F|S|\/S)(\d+)⟫/gu)) {
		append(token.index);
		offset += token.index - start;
		const [, kind, id] = token;
		start = token.index + token[0].length;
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
		parts.push(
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
	append(text.length);
	return parts;
}
