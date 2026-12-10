import type { PluginRegistry } from "@embedpdf/core";
import {
	type AnnotationCapability,
	AnnotationPlugin,
	type AnnotationPluginConfig,
	AnnotationPluginPackage,
} from "@embedpdf/plugin-annotation";

export interface PdfAnnotationCapability extends AnnotationCapability {
	/** Whether the engine has finished reading the document's own annotations. */
	hasLoadedAnnotations(documentId: string): boolean;
}

/**
 * Extend the upstream plugin through its public capability interface.
 *
 * The engine's read is reported once, as a `loaded` event. It is a
 * low-priority engine job and does not wait for a viewer to subscribe, so a
 * document without native annotations looks the same read as unread. Listening
 * from construction on and remembering the outcome closes that gap.
 */
export class PdfAnnotationPlugin extends AnnotationPlugin {
	private readonly loaded = new Set<string>();

	constructor(
		id: string,
		registry: PluginRegistry,
		config: AnnotationPluginConfig,
	) {
		super(id, registry, config);
		this.provides().onAnnotationEvent((event) => {
			if (event.type === "loaded") this.loaded.add(event.documentId);
		});
	}

	provides(): Readonly<PdfAnnotationCapability> {
		return super.provides() as PdfAnnotationCapability;
	}

	protected buildCapability(): PdfAnnotationCapability {
		const capability = super.buildCapability();
		return {
			...capability,
			hasLoadedAnnotations: (documentId) => this.loaded.has(documentId),
		};
	}

	protected onDocumentLoadingStarted(documentId: string): void {
		this.loaded.delete(documentId);
		super.onDocumentLoadingStarted(documentId);
	}

	protected onDocumentClosed(documentId: string): void {
		this.loaded.delete(documentId);
		super.onDocumentClosed(documentId);
	}
}

export const PdfAnnotationPluginPackage = {
	...AnnotationPluginPackage,
	create: (registry: PluginRegistry, config: AnnotationPluginConfig) =>
		new PdfAnnotationPlugin(AnnotationPlugin.id, registry, config),
};
