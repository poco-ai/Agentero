import type { BrowserAnnotationCapture } from "@/generated/bindings";
import type { PromptImage } from "@/lib/agent/api";

export type BrowserRect = {
	x: number;
	y: number;
	width: number;
	height: number;
};
export type BrowserViewport = { width: number; height: number };
export type BrowserCapture = Omit<
	BrowserAnnotationCapture,
	"rect" | "viewport"
> & { rect: BrowserRect; viewport: BrowserViewport };

export function normalizeBrowserCapture(
	capture: BrowserAnnotationCapture,
): BrowserCapture {
	const finite = (value: number | null): number => {
		if (value === null || !Number.isFinite(value))
			throw new Error("Invalid browser screenshot geometry");
		return value;
	};
	const rect = {
		x: finite(capture.rect.x),
		y: finite(capture.rect.y),
		width: finite(capture.rect.width),
		height: finite(capture.rect.height),
	};
	const viewport = {
		width: finite(capture.viewport.width),
		height: finite(capture.viewport.height),
	};
	if (
		viewport.width <= 0 ||
		viewport.height <= 0 ||
		rect.width <= 0 ||
		rect.height <= 0 ||
		rect.x < 0 ||
		rect.y < 0 ||
		rect.x + rect.width > viewport.width + 1 ||
		rect.y + rect.height > viewport.height + 1
	)
		throw new Error("Invalid browser screenshot geometry");
	return { ...capture, rect, viewport };
}

export function browserRegionFromPoints(
	start: { x: number; y: number },
	end: { x: number; y: number },
	viewport: BrowserViewport,
): BrowserRect {
	const x = Math.max(0, Math.min(start.x, end.x, viewport.width));
	const y = Math.max(0, Math.min(start.y, end.y, viewport.height));
	return {
		x,
		y,
		width: Math.max(0, Math.min(viewport.width, Math.max(start.x, end.x)) - x),
		height: Math.max(
			0,
			Math.min(viewport.height, Math.max(start.y, end.y)) - y,
		),
	};
}

export async function cropBrowserAnnotation(
	image: PromptImage,
	viewport: BrowserViewport,
	rect: BrowserRect,
): Promise<PromptImage> {
	const source = new Image();
	await new Promise<void>((resolve, reject) => {
		source.onload = () => resolve();
		source.onerror = () =>
			reject(new Error("Could not decode browser screenshot"));
		source.src = `data:${image.mimeType};base64,${image.data}`;
	});
	const scaleX = source.naturalWidth / viewport.width;
	const scaleY = source.naturalHeight / viewport.height;
	const width = Math.max(1, rect.width * scaleX);
	const height = Math.max(1, rect.height * scaleY);
	const scale = Math.min(1, 1600 / Math.max(width, height));
	const canvas = document.createElement("canvas");
	canvas.width = Math.max(1, Math.round(width * scale));
	canvas.height = Math.max(1, Math.round(height * scale));
	const context = canvas.getContext("2d");
	if (!context) throw new Error("Could not prepare browser screenshot");
	context.drawImage(
		source,
		rect.x * scaleX,
		rect.y * scaleY,
		width,
		height,
		0,
		0,
		canvas.width,
		canvas.height,
	);
	return {
		mimeType: "image/png",
		data: canvas.toDataURL("image/png").split(",")[1] ?? "",
	};
}
