import { create, type Font, type FontCollection, type Subset } from "fontkit";
import type { PDFDocument } from "pdf-lib";

type PdfLibFontkit = Parameters<PDFDocument["registerFontkit"]>[0];

export type { Font };

type SubsetStreamEvent = "data" | "end" | "error";

type SubsetStreamListener = (payload?: unknown) => void;

type SubsetStreamLike = {
	on: (
		event: SubsetStreamEvent,
		listener: SubsetStreamListener,
	) => SubsetStreamLike;
};

const adaptedFonts = new WeakSet<Font>();

function isCollection(parsed: Font | FontCollection): parsed is FontCollection {
	return "fonts" in parsed;
}

/**
 * Parse a binary font buffer into a single `Font` instance, unwrapping
 * collections to their first face when no PostScript name is specified.
 */
export function createFont(bytes: Uint8Array, postscriptName?: string): Font {
	if (postscriptName) {
		const font = create(bytes, postscriptName);
		if (!font) {
			throw new Error(`Font "${postscriptName}" not found in collection`);
		}
		return font;
	}
	const parsed = create(bytes);
	if (isCollection(parsed)) {
		const first = parsed.fonts[0];
		if (!first) {
			throw new Error("Font collection contains no fonts");
		}
		return first;
	}
	return parsed;
}

function createEncodeStream(subset: Subset): SubsetStreamLike {
	const listeners: Record<SubsetStreamEvent, SubsetStreamListener[]> = {
		data: [],
		end: [],
		error: [],
	};
	let scheduled = false;

	const emit = (event: SubsetStreamEvent, payload?: unknown) => {
		for (const listener of listeners[event]) {
			listener(payload);
		}
	};

	const stream: SubsetStreamLike = {
		on(event, listener) {
			listeners[event].push(listener);
			if (!scheduled) {
				scheduled = true;
				queueMicrotask(() => {
					try {
						const encoded = subset.encode();
						emit("data", encoded);
						emit("end");
					} catch (error) {
						emit("error", error);
					}
				});
			}
			return stream;
		},
	};

	return stream;
}

/**
 * Adapt a `fontkit@3` `Font` instance so `pdf-lib@1.17.1` can call
 * `subset.encodeStream()` (removed in fontkit v2+) and read `font.cff`.
 */
export function adaptFontForPdfLib(font: Font): Font {
	if (adaptedFonts.has(font)) return font;
	adaptedFonts.add(font);

	if (!("cff" in font)) {
		Object.defineProperty(font, "cff", {
			get() {
				return (font as unknown as Record<string, unknown>)["CFF "];
			},
			configurable: true,
		});
	}

	const createSubset = font.createSubset.bind(font);
	Object.defineProperty(font, "createSubset", {
		value: () => {
			const subset = createSubset();
			if (!("encodeStream" in subset)) {
				Object.defineProperty(subset, "encodeStream", {
					value: () => createEncodeStream(subset),
					configurable: true,
				});
			}
			return subset;
		},
		configurable: true,
	});

	return font;
}

/** `Fontkit` implementation compatible with `PDFDocument.registerFontkit`. */
export const pdfLibFontkit: PdfLibFontkit = {
	create(buffer, postscriptName) {
		return adaptFontForPdfLib(
			createFont(buffer, postscriptName),
		) as unknown as ReturnType<PdfLibFontkit["create"]>;
	},
};
