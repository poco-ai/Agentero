import { type ComponentType, createElement } from "react";
import { createRoot } from "react-dom/client";
import { WikiNavContext } from "@/hooks/wiki-nav-context";
import type {
	MarkdownExportSurfaceMount,
	MarkdownExportSurfaceProps,
} from "@/lib/markdown/export/types";

/**
 * Build a DOM-only mount callback for {@link runMarkdownExport} around a React
 * export surface component. Keeping `react` / `react-dom/client` here keeps
 * `src/lib/markdown/export/` pure TypeScript.
 */
export function createMarkdownExportSurfaceMount(
	Surface: ComponentType<MarkdownExportSurfaceProps>,
): MarkdownExportSurfaceMount {
	return ({ host, request, loadImage, onMounted }) => {
		const root = createRoot(host);
		// Separate React root: re-provide WikiNav so embeds can resolve vault paths.
		const wikiNavValue = {
			onWikiNavigate: () => {},
			vaultPath: request.vaultPath,
			mdFiles: request.mdFiles,
		};
		root.render(
			createElement(
				WikiNavContext.Provider,
				{ value: wikiNavValue },
				createElement(Surface, {
					loadImage,
					markdown: request.markdown,
					filePath: request.filePath,
					expandEmbeds: request.options.expandEmbeds,
					paperHeader: request.options.includePaperHeader
						? request.paperHeader
						: null,
					onMounted,
				}),
			),
		);
		return () => {
			try {
				root.unmount();
			} catch {
				// ignore unmount races
			}
		};
	};
}
