import { type ComponentProps, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useMarkdownDoc } from "@/components/editor/context/markdown-doc-context";
import {
	type MarkdownExportMode,
	useMarkdownExportMode,
} from "@/components/editor/markdown-export-mode-context";
import { useWikiNav } from "@/hooks/wiki-nav-context";
import {
	isRemoteOrInlineImageUrl,
	resolveMarkdownImageCandidates,
} from "@/lib/markdown/image";

type MarkdownImageProps = Omit<ComponentProps<"img">, "src"> & {
	src: string;
	alt: string;
	absolutePath?: string;
};

export function MarkdownImage({ absolutePath, ...props }: MarkdownImageProps) {
	const exportMode = useMarkdownExportMode();
	return exportMode ? (
		<ExportImage
			{...props}
			absolutePath={absolutePath}
			loadImage={exportMode.loadImage}
		/>
	) : (
		<img {...props} alt={props.alt} />
	);
}

/** Resolve the same candidates as the editor, but render bytes owned by this export. */
function ExportImage({
	src,
	absolutePath,
	alt,
	loadImage,
	...props
}: MarkdownImageProps & {
	loadImage: MarkdownExportMode["loadImage"];
}) {
	const { filePath } = useMarkdownDoc();
	const vaultPath = useWikiNav()?.vaultPath;
	const { t } = useTranslation("editor");
	const [result, setResult] = useState<string | null>(null);

	useEffect(() => {
		let active = true;
		setResult(null);
		let candidates = [absolutePath ?? src];
		if (!absolutePath && !isRemoteOrInlineImageUrl(src)) {
			candidates = filePath
				? resolveMarkdownImageCandidates(filePath, src, vaultPath)
				: [];
		}
		void (async () => {
			for (const candidate of candidates) {
				try {
					const source = await loadImage(candidate);
					if (active) setResult(source);
					return;
				} catch {
					if (!active) return;
				}
			}
			if (active) setResult("");
		})();
		return () => {
			active = false;
		};
	}, [src, absolutePath, filePath, vaultPath, loadImage]);

	const label = /^(data|blob):/i.test(src)
		? alt || t("export.inlineImage")
		: src;
	// WebKit paints the cloned image inside an SVG foreignObject. Async
	// decoding there can produce an empty raster even after the original decoded.
	return (
		<img
			{...props}
			alt={alt}
			src={result || undefined}
			loading="eager"
			decoding="sync"
			data-export-image={label}
			data-export-pending={result === null ? "true" : undefined}
			data-export-image-error={result === "" ? label : undefined}
		/>
	);
}
