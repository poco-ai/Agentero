/**
 * Ask a mounted PDF viewer to find a piece of text and jump to the first
 * match. Side panels (references, claims) know a sentence but not where it
 * sits on the page, so they publish a request instead of reaching into the
 * viewer's search plugin.
 */
export type PdfFindRequest = {
	readonly token: symbol;
	readonly query: string;
	/** Paper folder the query belongs to; null = any viewer. */
	readonly paperPath: string | null;
	/** Exact PDF file the query belongs to; takes precedence over the paper. */
	readonly filePath: string | null;
};

/** Which document a request or a viewer is about. */
export type PdfFindScope = {
	/** Vault-relative paper folder. */
	paperPath?: string | null;
	/** Path of the PDF file itself, as the viewer knows it. */
	filePath?: string | null;
};

type Subscriber = {
	readonly listener: (request: PdfFindRequest) => void;
	readonly paperPath: string | null;
	readonly filePath: string | null;
};

const subscribers = new Set<Subscriber>();

/** How long a request waits for the document it names to open. */
const PENDING_TTL_MS = 10_000;
let pending: { request: PdfFindRequest; expiresAt: number } | null = null;

function normalize(path: string | null | undefined): string | null {
	const trimmed = (path ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
	return trimmed || null;
}

/** A viewer answers a request for its own document; unknown on either side matches. */
function addresses(request: PdfFindRequest, subscriber: Subscriber): boolean {
	if (request.filePath) return subscriber.filePath === request.filePath;
	if (request.paperPath) {
		return (
			subscriber.paperPath === null ||
			subscriber.paperPath === request.paperPath
		);
	}
	return true;
}

/** A queued request belongs to one document: only that document's viewer takes it. */
function addressesStrictly(
	request: PdfFindRequest,
	subscriber: Subscriber,
): boolean {
	if (request.filePath) return subscriber.filePath === request.filePath;
	if (request.paperPath) return subscriber.paperPath === request.paperPath;
	return true;
}

/**
 * Returns false when no viewer can answer right now. A request that names a
 * document is queued for it: the document may still be opening, and an
 * unrelated viewer must not swallow the query.
 */
export function requestPdfFind(query: string, scope?: PdfFindScope): boolean {
	const trimmed = query.trim();
	if (!trimmed) return false;
	const request: PdfFindRequest = {
		token: Symbol("pdf-find"),
		query: trimmed,
		paperPath: normalize(scope?.paperPath),
		filePath: normalize(scope?.filePath),
	};
	const targets = [...subscribers].filter((subscriber) =>
		addresses(request, subscriber),
	);
	if (targets.length === 0) {
		// Only a request that names a document is worth queueing: an unscoped
		// one would land on whichever viewer happens to mount next.
		if (request.filePath || request.paperPath) {
			pending = { request, expiresAt: Date.now() + PENDING_TTL_MS };
		}
		return false;
	}
	pending = null;
	for (const target of targets) target.listener(request);
	return true;
}

export function subscribePdfFind(
	listener: (request: PdfFindRequest) => void,
	scope?: PdfFindScope,
): () => void {
	const subscriber: Subscriber = {
		listener,
		paperPath: normalize(scope?.paperPath),
		filePath: normalize(scope?.filePath),
	};
	subscribers.add(subscriber);
	const queued = pending;
	if (queued && addressesStrictly(queued.request, subscriber)) {
		pending = null;
		if (queued.expiresAt > Date.now()) listener(queued.request);
	}
	return () => {
		subscribers.delete(subscriber);
	};
}
