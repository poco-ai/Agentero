/**
 * Ask the mounted PDF viewer to find a piece of text and jump to the first
 * match. Side panels (references, claims) know a sentence but not where it
 * sits on the page, so they publish a request instead of reaching into the
 * viewer's search plugin.
 */
export type PdfFindRequest = {
	readonly token: symbol;
	readonly query: string;
};

const listeners = new Set<(request: PdfFindRequest) => void>();

/** Returns false when no PDF viewer is mounted to answer the request. */
export function requestPdfFind(query: string): boolean {
	const trimmed = query.trim();
	if (!trimmed || listeners.size === 0) return false;
	const request: PdfFindRequest = { token: Symbol("pdf-find"), query: trimmed };
	for (const listener of [...listeners]) listener(request);
	return true;
}

export function subscribePdfFind(
	listener: (request: PdfFindRequest) => void,
): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}
