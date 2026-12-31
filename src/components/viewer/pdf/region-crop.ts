import type { PromptImage } from "@/lib/agent/api";
import { renderPdfRegionBlob } from "@/lib/pdf/region-crop";

async function blobToPromptImage(blob: Blob): Promise<PromptImage> {
	const buffer = new Uint8Array(await blob.arrayBuffer());
	let binary = "";
	const chunkSize = 0x8000;
	for (let offset = 0; offset < buffer.length; offset += chunkSize) {
		binary += String.fromCharCode(
			...buffer.subarray(offset, offset + chunkSize),
		);
	}
	return {
		data: btoa(binary),
		mimeType: blob.type || "image/png",
	};
}

export async function renderPdfRegionPromptImage(
	options: Parameters<typeof renderPdfRegionBlob>[0],
): Promise<PromptImage> {
	return blobToPromptImage(await renderPdfRegionBlob(options));
}
