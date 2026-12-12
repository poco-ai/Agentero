import type { PdfDocumentObject, PdfEngine } from "@embedpdf/models";
import { type CSSProperties, type ReactNode, useEffect, useState } from "react";
import { renderPdfRegionBlob } from "@/components/viewer/pdf/region-crop";
import type { PdfAskNormalizedRect } from "@/lib/pdf/ask/types";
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

function marked(text: string, query: string) {
	if (!query) return text;
	const matches: ReactNode[] = [];
	const lower = text.toLowerCase();
	let index = 0;
	for (
		let start = lower.indexOf(query);
		start >= 0;
		start = lower.indexOf(query, index)
	) {
		matches.push(
			text.slice(index, start),
			<mark key={start}>{text.slice(start, start + query.length)}</mark>,
		);
		index = start + query.length;
	}
	return [...matches, text.slice(index)];
}

export function ReaderText({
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
}) {
	const parts: ReactNode[] = [];
	let start = 0;
	let style: CSSProperties | undefined;
	const append = (end: number) => {
		if (end > start)
			parts.push(
				<span key={start} style={style}>
					{marked(text.slice(start, end), query)}
				</span>,
			);
	};
	for (const token of text.matchAll(/⟪(F|S|\/S)(\d+)⟫/gu)) {
		append(token.index);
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
