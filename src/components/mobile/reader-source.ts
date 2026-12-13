import { basenameOf } from "@/lib/core/path";
import { canonicalPaperPdfPath } from "@/lib/paper";
import type { MobilePdfCandidate } from "./mobile-paper-pdf";

export type ReaderPdf = Pick<
	MobilePdfCandidate,
	"source" | "pdfPath" | "sha256"
> & {
	remoteUrl?: string | null;
};

export type MobileReaderSource = {
	title: string;
	path: string;
	page: number;
	reference: string;
	text: string;
	sha256?: string;
	truncated: boolean;
};

export function pageReference(
	paperPath: string,
	source: ReaderPdf,
	page: number,
	label: string,
) {
	let target = "";
	if (source.remoteUrl) {
		try {
			const url = new URL(source.remoteUrl);
			if (url.protocol === "https:" || url.protocol === "http:") {
				url.hash = "";
				target = url.href;
			}
		} catch {
			/* Don't turn malformed or unsupported URLs into links. */
		}
	} else {
		const pdf = source.pdfPath ?? canonicalPaperPdfPath(paperPath);
		if (pdf) target = `./${encodeURIComponent(basenameOf(pdf))}`;
	}
	if (!target) return label;
	return `[${label}](${target.replaceAll("(", "%28").replaceAll(")", "%29")}#page=${page})`;
}

export function noteExcerpt(reference: string, text: string, sha256?: string) {
	const label = sha256 ? `${reference} · SHA-256 \`${sha256}\`` : reference;
	const quote = text
		.trim()
		.split(/\r?\n/)
		.map((line) => `> ${line}`)
		.join("\n");
	return [label, quote].join("\n\n");
}

// Only collapse links emitted by the reader. Keep each original Markdown range
// intact when editing the text between two references.
export function noteExcerpts(content: string) {
	const pattern =
		/^\[(?:p\. \d+|第 \d+ 页)\]\(((?:\.\/|https?:\/\/)[^\r\n)]*#page=(\d+))\)(?: · SHA-256 `([a-f\d]{64})`)?\r?\n\r?\n(> [^\r\n]*(?:\r?\n> [^\r\n]*)*)/gim;
	return Array.from(content.matchAll(pattern), (match) => ({
		start: match.index,
		end: match.index + match[0].length,
		target: match[1],
		page: Number(match[2]),
		sha256: match[3],
		text: match[4].replace(/^> /gm, ""),
	}));
}
