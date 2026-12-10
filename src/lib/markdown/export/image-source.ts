import { createKeyedCache } from "@/lib/core/keyed-cache";
import { isRemoteOrInlineImageUrl } from "@/lib/markdown/image";
import { readVaultBytes } from "@/lib/vault/fs";
import { imageMimeFromPath } from "@/lib/workspace/viewer";

// Cache bytes as self-contained image sources for the lifetime of one export.
// A new export reads the vault again, including after a missing or corrupt file
// has been repaired at the same path.
export function createExportImageLoader(signal: AbortSignal) {
	const cache = createKeyedCache<string>({ limit: Infinity });
	return (source: string): Promise<string> => {
		if (/^data:/i.test(source)) return Promise.resolve(source);
		return cache.load(source, async () => {
			let blob: Blob;
			if (isRemoteOrInlineImageUrl(source)) {
				const response = await fetch(source, { signal });
				if (!response.ok) throw new Error(response.statusText);
				blob = await response.blob();
			} else {
				const bytes = await readVaultBytes(source);
				blob = new Blob([bytes], { type: imageMimeFromPath(source) });
			}
			signal.throwIfAborted();
			return new Promise<string>((resolve, reject) => {
				const reader = new FileReader();
				const abort = () => reader.abort();
				signal.addEventListener("abort", abort, { once: true });
				reader.onloadend = () => {
					signal.removeEventListener("abort", abort);
					if (typeof reader.result === "string") resolve(reader.result);
					else reject(reader.error ?? signal.reason);
				};
				reader.readAsDataURL(blob);
			});
		});
	};
}
