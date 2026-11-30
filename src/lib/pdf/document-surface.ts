import { useSyncExternalStore } from "react";
import { stripEmbedPdfRevision } from "@/lib/pdf/document-id";
import { normalizePathKey } from "@/lib/vault/path";
import { findTranslationSourceId } from "@/lib/workspace/tabs/translation-split";
import type { DocTab } from "@/lib/workspace/tabs/types";

/**
 * The set of open PDF documents a viewer belongs to, plus how that surface
 * opens and closes the comparison pane for a paper. The main workspace and the
 * right rail each register one; the viewer never reads a store directly.
 */
export type PdfDocumentSurface = {
	/** Stable id for diagnostics and for un-registering. */
	id: string;
	/** Every open document on this surface. */
	tabs: () => readonly DocTab[];
	/** Subscribe to tab additions, removals, and pane changes. */
	subscribe: (listener: () => void) => () => void;
	translationSourceId?: (viewId: string) => string | null;
	translationPaneOpen?: (viewId: string) => boolean;
	/** Open the translation pane for `paperTabId` beside that panel. */
	openTranslation: (paperTabId: string, paperAbsPath: string) => void;
	/** Close the translation pane paired with `paperTabId`. */
	closeTranslation: (paperTabId: string) => void;
};

const surfaces = new Map<string, PdfDocumentSurface>();
const subscriptions = new Map<string, () => void>();
const listeners = new Set<() => void>();

function emit(): void {
	for (const listener of listeners) listener();
}

/** Register a surface. Returns the un-register function. */
export function registerPdfDocumentSurface(
	surface: PdfDocumentSurface,
): () => void {
	subscriptions.get(surface.id)?.();
	surfaces.set(surface.id, surface);
	subscriptions.set(surface.id, surface.subscribe(emit));
	emit();
	return () => {
		if (surfaces.get(surface.id) !== surface) return;
		subscriptions.get(surface.id)?.();
		subscriptions.delete(surface.id);
		surfaces.delete(surface.id);
		emit();
	};
}

export function subscribePdfDocumentSurfaces(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/** The surface that owns `docId`, or null for an inline embed / orphan. */
export function pdfSurfaceForDocument(
	docId: string,
): PdfDocumentSurface | null {
	const baseId = stripEmbedPdfRevision(docId);
	for (const surface of surfaces.values()) {
		if (surface.tabs().some((tab) => tab.id === baseId)) return surface;
	}
	return null;
}

/** Source document id for a translation pane id, across every surface. */
export function pdfTranslationSourceId(docId: string): string | null {
	const surface = pdfSurfaceForDocument(docId);
	if (surface?.translationSourceId) {
		return surface.translationSourceId(stripEmbedPdfRevision(docId));
	}
	return findTranslationSourceId(surface?.tabs() ?? [], docId);
}

/**
 * Whether the comparison pane for `paperKey` (an absolute paper path or a
 * vault-relative paper path) is open on the surface that owns `docId`.
 */
export function pdfTranslationPaneOpen(
	docId: string,
	paperKey: string | null,
): boolean {
	if (!paperKey) return false;
	const surface = pdfSurfaceForDocument(docId);
	if (!surface) return false;
	if (surface.translationPaneOpen)
		return surface.translationPaneOpen(stripEmbedPdfRevision(docId));
	const key = normalizePathKey(paperKey);
	return surface
		.tabs()
		.some(
			(tab) => tab.pane === "translation" && normalizePathKey(tab.path) === key,
		);
}

export function usePdfTranslationSourceId(docId: string): string | null {
	return useSyncExternalStore(
		subscribePdfDocumentSurfaces,
		() => pdfTranslationSourceId(docId),
		() => pdfTranslationSourceId(docId),
	);
}

/** React binding: re-render when any surface's tab set changes. */
export function usePdfDocumentSurface(
	docId: string,
): PdfDocumentSurface | null {
	return useSyncExternalStore(
		subscribePdfDocumentSurfaces,
		() => pdfSurfaceForDocument(docId),
		() => pdfSurfaceForDocument(docId),
	);
}

/** React binding for {@link pdfTranslationPaneOpen}. */
export function usePdfTranslationPaneOpen(
	docId: string,
	paperKey: string | null,
): boolean {
	return useSyncExternalStore(
		subscribePdfDocumentSurfaces,
		() => pdfTranslationPaneOpen(docId, paperKey),
		() => pdfTranslationPaneOpen(docId, paperKey),
	);
}
