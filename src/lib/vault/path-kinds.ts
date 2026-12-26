/**
 * Extension predicates with no Tauri / i18n imports so render-only modules can
 * classify a path without pulling in the filesystem client.
 */

export function isMarkdownPath(path: string): boolean {
	return /\.(md|mdx|markdown)$/i.test(path);
}

export function isTextOpenable(path: string): boolean {
	return (
		isMarkdownPath(path) ||
		/\.(txt|json|bib|tex|html?|css|ts|tsx|js|jsx|rs|toml|yaml|yml|excalidraw)$/i.test(
			path,
		)
	);
}

export function isPdfPath(path: string): boolean {
	return /\.pdf$/i.test(path);
}

export function isHtmlPath(path: string): boolean {
	return /\.html?$/i.test(path);
}

/** Common image extensions previewable in the center pane. */
export function isImagePath(path: string): boolean {
	return /\.(png|jpe?g|gif|webp|bmp|svg|avif|ico)$/i.test(path);
}

/** MIME type for local image → blob: preview. */
export function imageMimeFromPath(path: string): string {
	const m = path.match(/\.([a-z0-9]+)$/i);
	const ext = (m?.[1] ?? "").toLowerCase();
	switch (ext) {
		case "png":
			return "image/png";
		case "jpg":
		case "jpeg":
			return "image/jpeg";
		case "gif":
			return "image/gif";
		case "webp":
			return "image/webp";
		case "bmp":
			return "image/bmp";
		case "svg":
			return "image/svg+xml";
		case "avif":
			return "image/avif";
		case "ico":
			return "image/x-icon";
		default:
			return "application/octet-stream";
	}
}

/** Paths indexed as Wiki link or embed targets. */
export function isWikiTargetPath(path: string): boolean {
	return isMarkdownPath(path) || isPdfPath(path) || isImagePath(path);
}

/** Whether a path carries a recognized Vault document or media file extension. */
export function isKnownVaultFilePath(path: string): boolean {
	return (
		isTextOpenable(path) ||
		isPdfPath(path) ||
		isImagePath(path) ||
		isHtmlPath(path)
	);
}
