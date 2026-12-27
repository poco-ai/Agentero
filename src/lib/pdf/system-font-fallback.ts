import type { FontFallbackConfig } from "@embedpdf/engines/pdfium";
import { FontCharset } from "@embedpdf/models";
import { commands } from "@/generated/bindings";
import { errorText } from "@/lib/core/error";
import { callCommand } from "@/lib/platform/ipc";
import { logger } from "@/lib/platform/logger";
import { isMobileApp, isTauri } from "@/lib/platform/tauri";

type SystemFont = { url: string; weight: number };
type SystemFontFallback = {
	fonts: {
		[FontCharset.GB2312]: SystemFont;
		[FontCharset.CHINESEBIG5]: SystemFont;
		[FontCharset.SHIFTJIS]: SystemFont;
		[FontCharset.HANGEUL]: SystemFont;
	};
};
let fontFallbackPromise: Promise<SystemFontFallback | null> | null = null;

function decodeBase64(base64: string): Uint8Array<ArrayBuffer> {
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

/**
 * EmbedPDF 3 accepts a single SFNT face, while many Windows and Linux CJK
 * fonts come as collections. Copy the face with the most glyphs
 * and its referenced tables. Collection offsets are absolute, and the head
 * checksum must be recomputed for the new standalone file.
 */
function standaloneFontFace(
	bytes: Uint8Array<ArrayBuffer>,
): Uint8Array<ArrayBuffer> {
	const input = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (input.getUint32(0) !== 0x74746366) return bytes; // ttcf
	// A collection can begin with a small specialist face (e.g. Songti).
	// Prefer broad coverage, keeping the original order for style variants.
	const faces = input.getUint32(8);
	let face = 0;
	let maxGlyphs = 0;
	for (let index = 0; index < faces; index++) {
		const candidate = input.getUint32(12 + index * 4);
		const records = input.getUint16(candidate + 4);
		for (let i = 0; i < records; i++) {
			const table = candidate + 12 + i * 16;
			if (input.getUint32(table) !== 0x6d617870) continue; // maxp
			const glyphs = input.getUint16(input.getUint32(table + 8) + 4);
			if (glyphs > maxGlyphs) {
				face = candidate;
				maxGlyphs = glyphs;
			}
			break;
		}
	}
	if (!maxGlyphs) throw new Error("No glyphs in system font collection");
	const count = input.getUint16(face + 4);
	const header = 12 + count * 16;
	const tables = [];
	let length = header;
	for (let i = 0; i < count; i++) {
		const record = 12 + i * 16;
		const start = input.getUint32(face + record + 8);
		const size = input.getUint32(face + record + 12);
		const offset = length;
		length += Math.ceil(size / 4) * 4;
		if (start + size > bytes.length || length > bytes.length)
			throw new Error("Invalid system font table");
		tables.push({ record, start, size, offset });
	}
	const result = new Uint8Array(length);
	result.set(bytes.subarray(face, face + header));
	const output = new DataView(result.buffer);
	let adjustment = 0;
	for (const { record, start, size, offset } of tables) {
		output.setUint32(record + 8, offset);
		result.set(bytes.subarray(start, start + size), offset);
		if (output.getUint32(record) === 0x68656164 && size >= 12)
			adjustment = offset + 8; // head
	}
	if (!adjustment) throw new Error("Missing system font header");
	output.setUint32(adjustment, 0);
	let checksum = 0;
	for (let i = 0; i < length; i += 4)
		checksum = (checksum + output.getUint32(i)) >>> 0;
	output.setUint32(adjustment, 0xb1b0afba - checksum);
	return result;
}

/**
 * Load one local CJK font for PDFium's missing-font callback.
 *
 * PDFium runs in a WASM context (and usually a Web Worker), so CSS system
 * fonts are not visible to it. The Host locates a displayable system CJK font;
 * this exposes its bytes as a local blob URL that both direct and worker
 * PDFium engines can fetch without a network request.
 */
export function loadSystemCjkFontFallback(): Promise<SystemFontFallback | null> {
	if (!isTauri() || isMobileApp()) return Promise.resolve(null);
	if (fontFallbackPromise) return fontFallbackPromise;

	fontFallbackPromise = callCommand(() => commands.exportSystemCjkFont(), {
		fallback: "export_system_cjk_font failed",
	})
		.then((payload) => {
			if (!payload?.bytesBase64) return null;
			const bytes = standaloneFontFace(decodeBase64(payload.bytesBase64));

			const mimeType =
				new DataView(bytes.buffer).getUint32(0) === 0x4f54544f
					? "font/otf"
					: "font/ttf";
			// One URL per webview. Both generations of the reader (plus background
			// analysis) can still need it after an individual tab closes. Let the
			// browser release it with the document, including after a bfcache restore.
			const url = URL.createObjectURL(new Blob([bytes], { type: mimeType }));
			logger.info("pdf: system CJK font fallback ready", {
				path: payload.path,
				bytes: bytes.byteLength,
			});
			// PDFium asks by the charset of the missing font, not by glyph.
			const font: SystemFont = { url, weight: 400 };
			return {
				fonts: {
					[FontCharset.GB2312]: font,
					[FontCharset.CHINESEBIG5]: font,
					[FontCharset.SHIFTJIS]: font,
					[FontCharset.HANGEUL]: font,
				},
			} satisfies FontFallbackConfig;
		})
		.catch((error: unknown) => {
			logger.warn("pdf: system CJK font fallback unavailable", {
				error: errorText(error),
			});
			return null;
		});

	return fontFallbackPromise;
}
