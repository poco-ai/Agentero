import {
	getCachedRemotePdf,
	putCachedRemotePdf,
} from "@/lib/bridge/file-cache";
import { loadBridgePaperPdf, type PdfTransferProgress } from "@/lib/bridge/pdf";

export type MobilePdfLoading =
	| { phase: "cache" | "remote" | "render" }
	| ({ phase: "bridge" } & PdfTransferProgress);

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
}): Promise<ArrayBuffer | null> {
	signal.throwIfAborted();
	if (remoteUrl) {
		try {
			const cached = refreshRemote ? null : await getCachedRemotePdf(remoteUrl);
			signal.throwIfAborted();
			if (cached) {
				const bytes = await cached.arrayBuffer();
				signal.throwIfAborted();
				return bytes;
			}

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
			// A successful HTTP status can still be a login page, not a PDF.
			const header = await blob.slice(0, 1024).text();
			if (!header.includes("%PDF-")) throw new Error("Invalid PDF response");
			const bytes = await blob.arrayBuffer();
			signal.throwIfAborted();
			void putCachedRemotePdf(remoteUrl, blob);
			return bytes;
		} catch (error) {
			signal.throwIfAborted();
			if (!paperPath) throw error;
			// Some publishers deny cross-origin GETs. Read the desktop copy instead.
		}
	}
	if (!paperPath) return null;

	onLoading({ phase: "cache" });
	const blob = await loadBridgePaperPdf(paperPath, {
		signal,
		onProgress: (progress) => onLoading({ phase: "bridge", ...progress }),
	});
	signal.throwIfAborted();
	const bytes = await blob.arrayBuffer();
	signal.throwIfAborted();
	return bytes;
}
