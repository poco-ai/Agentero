/**
 * Ask a mounted PDF viewer to find a piece of text and jump to the first
 * match. Side panels (references, claims) know a sentence but not where it
 * sits on the page, so they publish a request instead of reaching into the
 * viewer's search plugin.
 */
export type PdfFindRequest = {
	readonly token: symbol;
	readonly query: string;
	/** Vault-relative paper folder the query belongs to; null = any viewer. */
	readonly paperPath: string | null;
};

type Subscriber = {
	readonly listener: (request: PdfFindRequest) => void;
	/** The viewer's own paper folder; null when it cannot tell. */
	readonly paperPath: string | null;
};

const subscribers = new Set<Subscriber>();

/** How long a request waits for the paper it names to open. */
const PENDING_TTL_MS = 10_000;
let pending: { request: PdfFindRequest; expiresAt: number } | null = null;

function normalizePaperPath(path: string | null | undefined): string | null {
	const trimmed = (path ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
	return trimmed || null;
}

/** A viewer answers a request for its own paper; unknown on either side matches. */
function addresses(request: PdfFindRequest, subscriber: Subscriber): boolean {
	return (
		request.paperPath === null ||
		subscriber.paperPath === null ||
		request.paperPath === subscriber.paperPath
	);
}

/**
 * Returns false when no viewer can answer right now. A request that names a
 * paper is queued for it: the paper may still be opening, and an unrelated
 * viewer must not swallow the query.
 */
export function requestPdfFind(
	query: string,
	paperPath?: string | null,
): boolean {
	const trimmed = query.trim();
	if (!trimmed) return false;
	const request: PdfFindRequest = {
		token: Symbol("pdf-find"),
		query: trimmed,
		paperPath: normalizePaperPath(paperPath),
	};
	const targets = [...subscribers].filter((subscriber) =>
		addresses(request, subscriber),
	);
	if (targets.length === 0) {
		// Only a request that names a paper is worth queueing: an unscoped one
		// would land on whichever viewer happens to mount next.
		if (request.paperPath) {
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
	paperPath?: string | null,
): () => void {
	const subscriber: Subscriber = {
		listener,
		paperPath: normalizePaperPath(paperPath),
	};
	subscribers.add(subscriber);
	const queued = pending;
	// A queued request belongs to one paper: only that paper's viewer takes it.
	if (queued && queued.request.paperPath === subscriber.paperPath) {
		pending = null;
		if (queued.expiresAt > Date.now()) listener(queued.request);
	}
	return () => {
		subscribers.delete(subscriber);
	};
}
