import i18n from "@/i18n";

type DecodedImage = { src: string; state: "decoding" | "ready" | "failed" };

const pendingContent = '[data-wiki-embed="loading"], [data-export-pending]';

/** Wait for all required images to decode and the layout to remain settled.
 * Polling also covers lazy React embeds that replace their loading element.
 * The deadline is independent of image, font and animation-frame events.
 */
export async function waitForExportReady(
	root: HTMLElement,
	opts: { timeoutMs?: number; settleMs?: number } = {},
): Promise<void> {
	const timeoutMs = opts.timeoutMs ?? 20_000;
	const settleMs = opts.settleMs ?? 120;
	const deadline = performance.now() + timeoutMs;
	const images = new WeakMap<HTMLImageElement, DecodedImage>();
	let quietSince: number | null = null;

	while (performance.now() < deadline) {
		const failed = root.querySelector<HTMLElement>("[data-export-image-error]");
		if (failed) {
			throw new Error(
				i18n.t("editor:export.imageReadFailed", {
					image: failed.dataset.exportImageError,
				}),
			);
		}

		let pending =
			!!root.querySelector(pendingContent) ||
			document.fonts?.status === "loading";
		for (const img of root.querySelectorAll("img")) {
			if (img.closest('[data-export-ignore="true"], [data-export-pending]'))
				continue;
			if (!img.complete) {
				pending = true;
				continue;
			}
			const src = img.currentSrc || img.src;
			let image = images.get(img);
			if (!image || image.src !== src) {
				const next: DecodedImage = { src, state: "decoding" };
				images.set(img, next);
				void img.decode().then(
					() => {
						next.state = "ready";
					},
					() => {
						next.state = "failed";
					},
				);
				image = next;
			}
			if (!img.naturalWidth || !img.naturalHeight || image.state === "failed") {
				throw new Error(
					i18n.t("editor:export.imageDecodeFailed", {
						image:
							img.dataset.exportImage ||
							img.alt ||
							i18n.t("editor:export.inlineImage"),
					}),
				);
			}
			if (image.state !== "ready") pending = true;
		}

		if (pending) quietSince = null;
		else {
			quietSince ??= performance.now();
			if (performance.now() - quietSince >= settleMs) return;
		}
		await new Promise<void>((resolve) =>
			window.setTimeout(resolve, Math.min(40, deadline - performance.now())),
		);
	}
	throw new Error(i18n.t("editor:export.readyTimeout"));
}
