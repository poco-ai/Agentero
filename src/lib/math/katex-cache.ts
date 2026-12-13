import katex from "katex";
import "./katex-setup";

const CACHE_LIMIT = 1000;

const cache = new Map<string, string>();

function retain(key: string, html: string): void {
	cache.delete(key);
	cache.set(key, html);
	while (cache.size > CACHE_LIMIT) {
		const oldest = cache.keys().next().value;
		if (typeof oldest !== "string") break;
		cache.delete(oldest);
	}
}

const originalRenderToString = katex.renderToString.bind(katex);

/** Render TeX to HTML, reusing a bounded module-level cache by input + options. */
export function getKatexHtml(tex: string, options: katex.KatexOptions): string {
	// Callback policies and mutable macro dictionaries must run on every call.
	// Include all scalar options without guessing KaTeX defaults (in particular,
	// omitting output produces both HTML and MathML).
	if (
		options.macros ||
		typeof options.trust === "function" ||
		typeof options.strict === "function"
	) {
		return originalRenderToString(tex, options);
	}
	const key = JSON.stringify([tex, options]);
	const cached = cache.get(key);
	if (cached !== undefined) {
		retain(key, cached);
		return cached;
	}
	const html = originalRenderToString(tex, options);
	retain(key, html);
	return html;
}

/** Render TeX into an existing DOM element using the shared HTML cache. */
export function renderKatexToElement(
	tex: string,
	options: katex.KatexOptions,
	element: HTMLElement,
): void {
	element.innerHTML = getKatexHtml(tex, options);
}

/**
 * Make the cache transparent to third-party KaTeX consumers (e.g. rehype-katex
 * used by Streamdown for Agent messages). The output is identical, so this only
 * removes duplicate work across the app.
 */
katex.renderToString = (tex, options) => getKatexHtml(tex, options ?? {});
