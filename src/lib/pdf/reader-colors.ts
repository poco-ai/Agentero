import type { PdfPaperTone } from "./page-theme";

const translationColors: Record<PdfPaperTone, string> = {
	white: "#F1F5FB",
	sepia: "#F1EBCF",
	green: "#D6E5C4",
	dark: "#303642",
};

export function readerColors(tone: PdfPaperTone, custom: string | null) {
	const background = custom ?? translationColors[tone];
	// WCAG relative luminance. Use softer ink where possible and fall back
	// to black or white near the 4.5:1 contrast boundary.
	const [r, g, b] = [1, 3, 5].map((offset) => {
		const c = Number.parseInt(background.slice(offset, offset + 2), 16) / 255;
		return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
	});
	const light = 0.2126 * r + 0.7152 * g + 0.0722 * b;
	const color =
		light > 0.36
			? "#1D3047"
			: light < 0.12
				? "#F1F4F9"
				: light > 0.179
					? "#000000"
					: "#FFFFFF";
	return { background, color, dark: light <= 0.179 };
}
