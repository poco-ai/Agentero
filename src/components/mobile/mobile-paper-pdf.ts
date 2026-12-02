import {
	deleteCachedRemotePdf,
	getCachedRemotePdf,
	hasCachedBridgePdf,
	putCachedRemotePdf,
} from "@/lib/bridge/file-cache";
import {
	type PdfTransferProgress,
	prepareBridgePaperPdf,
} from "@/lib/bridge/pdf";

export type MobilePdfLoading =
	| { phase: "cache" | "remote" | "render" }
	| ({ phase: "bridge" } & PdfTransferProgress);

export type MobilePdfCandidate = {
	bytes: ArrayBuffer;
	source: "remote" | "bridge";
	cacheAfterOpen?: () => Promise<void>;
	discardCached?: () => Promise<void>;
};

export async function loadMobilePaperPdf({
	remoteUrl,
	paperPath,
	signal,
	onLoading,
	refreshRemote,
}: {
	remoteUrl: string | null;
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
		return { ...candidate, bytes };
	};
	type BridgePdf = Awaited<ReturnType<typeof prepareBridgePaperPdf>>;
	let bridge: BridgePdf | undefined;
	const fromBridgeCache = (blob: Blob, pdf: BridgePdf) =>
		toCandidate(blob, { source: "bridge", discardCached: pdf.discard });

	signal.throwIfAborted();
	if (remoteUrl) {
		try {
			if (!refreshRemote) {
				const cached = await getCachedRemotePdf(remoteUrl);
				signal.throwIfAborted();
				if (cached) {
					return await toCandidate(cached, {
						source: "remote",
						discardCached: () => deleteCachedRemotePdf(remoteUrl),
					});
				}

				// Cold remote reads need no desktop RPC. When a local Bridge entry
				// exists, check its version before starting the publisher request.
				if (paperPath && (await hasCachedBridgePdf(paperPath))) {
					try {
						bridge = await prepareBridgePaperPdf(paperPath, signal);
						if (bridge.cached)
							return await fromBridgeCache(bridge.cached, bridge);
					} catch {
						// If the desktop cannot confirm the cached version, try the URL.
					}
				}
			}

			signal.throwIfAborted();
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
				cacheAfterOpen: () => putCachedRemotePdf(remoteUrl, blob),
			});
		} catch (error) {
			signal.throwIfAborted();
			if (!paperPath) throw error;
			// Some publishers deny cross-origin GETs. Read the desktop copy instead.
		}
	}
	if (!paperPath) return null;

	onLoading({ phase: "cache" });
	const pdf = bridge ?? (await prepareBridgePaperPdf(paperPath, signal));
	if (pdf.cached) return fromBridgeCache(pdf.cached, pdf);
	const blob = await pdf.download((progress) =>
		onLoading({ phase: "bridge", ...progress }),
	);
	return toCandidate(blob, {
		source: "bridge",
		cacheAfterOpen: () => pdf.cache(blob),
	});
}
