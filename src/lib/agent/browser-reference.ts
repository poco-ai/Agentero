import type { BrowserVisualDraft } from "@/lib/agent/api-types";

export function boundedBrowserText(text: string, maxChars: number): string {
	const value = text
		.replace(/\r\n?|[\u2028\u2029]/g, "\n")
		.replace(/\p{Cc}/gu, (char) => (char === "\n" ? char : ""))
		.trim()
		.slice(0, maxChars);
	const last = value.charCodeAt(value.length - 1);
	return last >= 0xd800 && last <= 0xdbff ? value.slice(0, -1) : value;
}

export function browserSourceLabel(
	source: Pick<BrowserVisualDraft["source"], "title" | "url">,
): string {
	return source.title.trim() ? `${source.title} · ${source.url}` : source.url;
}
