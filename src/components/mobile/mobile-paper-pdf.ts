import {
	cachePrefix,
	deleteCachedRemotePdf,
	getCachedRemotePdf,
	hasCachedBridgePdf,
	putCachedRemotePdf,
} from "@/lib/bridge/file-cache";
import {
	type PdfTransferProgress,
	prepareBridgePaperPdf,
} from "@/lib/bridge/pdf";
import { pdfSha256 } from "@/lib/pdf/reflow/cache-utils";
import { readPin } from "./offline-library";

export type MobilePdfLoading =
	| { phase: "cache" | "remote" | "render" }
	| ({ phase: "bridge" } & PdfTransferProgress);

export type MobilePdfCandidate = {
	bytes: ArrayBuffer;
	pinnedAt?: number;
	sha256?: string;
	pdfPath?: string;
	source: "remote" | "bridge";
	cacheAfterOpen?: () => Promise<void>;
	discardCached?: () => Promise<void>;
};

export async function loadMobilePaperPdf({
	remoteUrl,
	scope,
	paperId,
	connected = true,
	paperPath,
	signal,
	onLoading,
	refreshRemote,
}: {
	remoteUrl: string | null;
	scope: string;
	paperId: string;
	connected?: boolean;
	paperPath: string;
	signal: AbortSignal;
	onLoading: (loading: MobilePdfLoading) => void;
	refreshRemote: boolean;
}): Promise<MobilePdfCandidate | null> {
	const toCandidate = async (
		blob: Blob,
		candidate: Omit<MobilePdfCandidate, "bytes">,
	): Promise<MobilePdfCandidate> => {
		const bytes = await blob.arrayBuffer();
		signal.throwIfAborted();
		const sha256 =
			candidate.sha256 ?? (await pdfSha256(bytes).catch(() => undefined));
		signal.throwIfAborted();
		return { ...candidate, bytes, sha256 };
	};
	type BridgePdf = Awaited<ReturnType<typeof prepareBridgePaperPdf>>;
	let bridge: BridgePdf | undefined;
	const fromBridgeCache = (blob: Blob, pdf: BridgePdf) =>
		toCandidate(blob, {
			source: "bridge",
			sha256: pdf.file.sha256,
			pdfPath: pdf.file.path,
			discardCached: pdf.discard,
		});

	signal.throwIfAborted();
	if (scope && !refreshRemote) {
		const pinned = await readPin(scope, paperId).catch(() => null);
		signal.throwIfAborted();
		if (pinned) {
			const { source, sha256, pdfPath, pinnedAt } = pinned.pin;
			return toCandidate(pinned.blob, { source, sha256, pdfPath, pinnedAt });
		}
	}
	if (remoteUrl) {
		const key = cachePrefix(scope) + remoteUrl;
		try {
			if (!refreshRemote) {
				const cached = await getCachedRemotePdf(key);
				signal.throwIfAborted();
				if (cached) {
					return await toCandidate(cached, {
						source: "remote",
						discardCached: () => deleteCachedRemotePdf(key),
					});
				}

				// Cold remote reads need no desktop RPC. When a local Bridge entry
				// exists, check its version before starting the publisher request.
				if (
					connected &&
					paperPath &&
					(await hasCachedBridgePdf(cachePrefix(scope) + paperPath))
				) {
					try {
						bridge = await prepareBridgePaperPdf(paperPath, signal, scope);
						if (bridge.cached)
							return await fromBridgeCache(bridge.cached, bridge);
					} catch {
						// If the desktop cannot confirm the cached version, try the URL.
					}
				}
			}

			signal.throwIfAborted();
			if (!connected) return null;
			onLoading({ phase: "remote" });
			const response = await fetch(remoteUrl, {
				signal,
				redirect: "follow",
				...(refreshRemote && { cache: "reload" }),
			});
			signal.throwIfAborted();
			if (!response.ok)
				throw new Error(`PDF download failed (${response.status})`);
			const blob = await response.blob();
			signal.throwIfAborted();
			// Reject login pages early. PDFium decides whether the document opens.
			const header = await blob.slice(0, 1024).text();
			if (!header.includes("%PDF-")) throw new Error("Invalid PDF response");
			return await toCandidate(blob, {
				source: "remote",
				cacheAfterOpen: () => putCachedRemotePdf(key, blob),
			});
		} catch (error) {
			signal.throwIfAborted();
			if (!paperPath) throw error;
			// Some publishers deny cross-origin GETs. Read the desktop copy instead.
		}
	}
	if (!paperPath || !connected) return null;

	onLoading({ phase: "cache" });
	const pdf = bridge ?? (await prepareBridgePaperPdf(paperPath, signal, scope));
	if (pdf.cached) return fromBridgeCache(pdf.cached, pdf);
	const blob = await pdf.download((progress) =>
		onLoading({ phase: "bridge", ...progress }),
	);
	return toCandidate(blob, {
		source: "bridge",
		sha256: pdf.file.sha256,
		pdfPath: pdf.file.path,
		cacheAfterOpen: () => pdf.cache(blob),
	});
}
